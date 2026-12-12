package tools

import "fmt"

// Windows uninstall ordering (fork).
//
// winget runs a package's UninstallString, which for many programs is the
// interactive uninstaller: 7-Zip's Uninstall.exe sat on the service's invisible
// desktop for ten minutes, twice, while its HKLM entry declared
// QuietUninstallString "...\Uninstall.exe" /S all along. So when the
// machine-wide Uninstall entries hold a known silent command for EVERY matched
// entry (an MSI product code or a QuietUninstallString, the #7037 rules, or
// one derived from a detected NSIS/Inno uninstaller), that runs first and
// winget is the fallback. When nothing matches (MSIX/Store packages, software
// without an HKLM entry) or any entry cannot be planned, winget runs first as
// before and the registry is the fallback. No silent switch is ever guessed.
//
// Verification only ever downgrades a result (#3592): a registry run that
// failed is not turned into success because the inventory no longer lists the
// name.
func uninstallWindowsOrdered(name, version string, wingetAttempts []uninstallAttempt) error {
	plans, planErr := planRegistryUninstallFor(name, version)
	if planErr == nil {
		regErr := runRegistryPlans(plans)
		if regErr == nil {
			return verifyRegistryRemoval(name)
		}
		stillPresent, verifyErr := uninstallVerifyStillPresent(name)
		if verifyErr == nil && !stillPresent {
			return fmt.Errorf("registered uninstaller: %w", regErr)
		}
		if wingetErr := runUninstallAttempts(name, wingetAttempts); wingetErr != nil {
			return fmt.Errorf("registered uninstaller: %v; winget fallback: %w", regErr, wingetErr)
		}
		return nil
	}

	// winget could not run, could not see the package, or did not remove it.
	// Fall back to what the program registers under the machine-wide Uninstall
	// key (#7037). wmic used to be the fallback, but it is removed from
	// Windows 11 24H2+ and only ever covered MSI products, which the registry
	// path handles directly by product code. The registry was already planned
	// above and could not be used, so its reason is reported as is.
	wingetErr := runUninstallAttempts(name, wingetAttempts)
	if wingetErr == nil {
		return nil
	}
	return fmt.Errorf("%w; registry fallback: %v", wingetErr, planErr)
}

// verifyRegistryRemoval cross-checks a registry removal against the same
// inventory the next report is built from. The matched Uninstall keys are
// verifiably gone, so a collector error is not evidence against the removal.
func verifyRegistryRemoval(name string) error {
	stillPresent, verifyErr := uninstallVerifyStillPresent(name)
	if verifyErr == nil && stillPresent {
		return fmt.Errorf("removed the machine-wide Uninstall entries for %q, but it is still present in this device's software inventory", name)
	}
	return nil
}

// uninstallViaRegistryEntries removes every machine-wide Uninstall entry named
// `name` using what the entry itself registers. Every matched entry is planned
// before any is run, so an unplannable duplicate cannot leave the program
// half-removed.
func uninstallViaRegistryEntries(name, version string) error {
	plans, err := planRegistryUninstallFor(name, version)
	if err != nil {
		return err
	}
	return runRegistryPlans(plans)
}

// planRegistryUninstallFor lists, matches and plans every machine-wide
// Uninstall entry named `name` without running anything. It fails when nothing
// matches, too much matches, or any matched entry cannot be planned.
func planRegistryUninstallFor(name, version string) ([]registryUninstallPlan, error) {
	entries, err := listWindowsUninstallEntries()
	if err != nil {
		return nil, fmt.Errorf("could not read the machine-wide Uninstall registry keys: %w", err)
	}
	matches := matchWindowsUninstallEntries(entries, name, version)
	if len(matches) == 0 {
		unreadable := 0
		var firstErr error
		for _, e := range entries {
			if e.ReadErr != nil {
				if firstErr == nil {
					firstErr = e.ReadErr
				}
				unreadable++
			}
		}
		if unreadable > 0 {
			return nil, fmt.Errorf("no readable machine-wide Uninstall registry entry is named %q, but %d Uninstall subkey(s) could not be read (first error: %v)", name, unreadable, firstErr)
		}
		return nil, fmt.Errorf("no machine-wide Uninstall registry entry is named %q", name)
	}
	if len(matches) > maxRegistryUninstallEntries {
		return nil, fmt.Errorf("%d machine-wide Uninstall registry entries are named %q; refusing to remove more than %d unattended", len(matches), name, maxRegistryUninstallEntries)
	}

	plans := make([]registryUninstallPlan, 0, len(matches))
	for _, e := range matches {
		plan, err := planRegistryUninstall(e)
		if err != nil {
			return nil, err
		}
		plans = append(plans, plan)
	}
	return plans, nil
}

// runRegistryPlans runs planned uninstallers one after another, stopping at the
// first failure.
func runRegistryPlans(plans []registryUninstallPlan) error {
	for _, plan := range plans {
		proc, err := startRegistryUninstaller(plan)
		if err != nil {
			return fmt.Errorf("could not start the registered uninstaller for %s: %w", plan.Entry.label(), err)
		}
		if err := waitForRegistryUninstall(plan, proc); err != nil {
			return err
		}
	}
	return nil
}
