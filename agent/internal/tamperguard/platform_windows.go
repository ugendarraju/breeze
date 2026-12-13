//go:build windows

package tamperguard

import (
	"errors"
	"fmt"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"golang.org/x/sys/windows/svc/mgr"
)

const platformSupported = true

const uninstallRoot = `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\`

var (
	modUser32            = windows.NewLazySystemDLL("user32.dll")
	procGetSystemMetrics = modUser32.NewProc("GetSystemMetrics")
)

const smShuttingDown = 0x2000

// WindowsPlatform is the production Platform. ProductCodesFn is injected by
// the agent (selfuninstall's MSI lookup) so this package stays a leaf that
// the updater, watchdog and remote tools can import without a cycle.
type WindowsPlatform struct {
	ProductCodesFn func() ([]string, error)
}

// NewPlatform returns the production platform with no product lookup (the
// watchdog's use: it only needs the session queries).
func NewPlatform() Platform { return &WindowsPlatform{} }

func (p *WindowsPlatform) ReadDACL(service string) (string, error) {
	sd, err := windows.GetNamedSecurityInfo(service, windows.SE_SERVICE, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			return "", fmt.Errorf("%w: %s", ErrServiceNotFound, service)
		}
		return "", fmt.Errorf("read %s security: %w", service, err)
	}
	return sd.String(), nil
}

func (p *WindowsPlatform) WriteDACL(service, sddl string) error {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return fmt.Errorf("parse SDDL: %w", err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return fmt.Errorf("extract DACL: %w", err)
	}
	if err := windows.SetNamedSecurityInfo(service, windows.SE_SERVICE, windows.DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
		return fmt.Errorf("write %s security: %w", service, err)
	}
	return nil
}

func (p *WindowsPlatform) StartType(service string) (uint32, error) {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Services\`+service, registry.QUERY_VALUE)
	if err != nil {
		return 0, err
	}
	defer k.Close()
	v, _, err := k.GetIntegerValue("Start")
	return uint32(v), err
}

func (p *WindowsPlatform) SetAutoStart(service string) error {
	m, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	s, err := m.OpenService(service)
	if err != nil {
		return err
	}
	defer s.Close()
	cfg, err := s.Config()
	if err != nil {
		return err
	}
	cfg.StartType = mgr.StartAutomatic
	return s.UpdateConfig(cfg)
}

func (p *WindowsPlatform) ProductCodes() ([]string, error) {
	if p.ProductCodesFn == nil {
		return nil, nil
	}
	return p.ProductCodesFn()
}

// openUninstallKey opens the product's Uninstall key in the 64-bit view, then
// the 32-bit one.
func openUninstallKey(productCode string, access uint32) (registry.Key, error) {
	var lastErr error
	for _, view := range []uint32{registry.WOW64_64KEY, registry.WOW64_32KEY} {
		k, err := registry.OpenKey(registry.LOCAL_MACHINE, uninstallRoot+productCode, access|view)
		if err == nil {
			return k, nil
		}
		lastErr = err
	}
	return 0, lastErr
}

func (p *WindowsPlatform) UninstallFlags(productCode string) (bool, bool, bool, error) {
	k, err := openUninstallKey(productCode, registry.QUERY_VALUE)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) {
			return false, false, false, nil
		}
		return false, false, false, err
	}
	defer k.Close()
	get := func(name string) bool {
		v, _, err := k.GetIntegerValue(name)
		return err == nil && v == 1
	}
	return get("NoRemove"), get("NoModify"), true, nil
}

func (p *WindowsPlatform) SetUninstallFlags(productCode string, on bool) error {
	k, err := openUninstallKey(productCode, registry.QUERY_VALUE|registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	for _, name := range []string{"NoRemove", "NoModify"} {
		if on {
			if err := k.SetDWordValue(name, 1); err != nil {
				return err
			}
		} else if err := k.DeleteValue(name); err != nil && !errors.Is(err, registry.ErrNotExist) {
			return err
		}
	}
	return nil
}

func (p *WindowsPlatform) InstallerRunning() bool {
	name, _ := windows.UTF16PtrFromString(`Global\_MSIExecute`)
	h, err := windows.OpenMutex(windows.SYNCHRONIZE, false, name)
	if err != nil {
		return false
	}
	_ = windows.CloseHandle(h)
	return true
}

func (p *WindowsPlatform) ShuttingDown() bool {
	if procGetSystemMetrics.Find() != nil {
		return false
	}
	r, _, _ := procGetSystemMetrics.Call(smShuttingDown)
	return r != 0
}

func (p *WindowsPlatform) ConsoleUser() string {
	sessionID := windows.WTSGetActiveConsoleSessionId()
	if sessionID == 0xFFFFFFFF {
		return ""
	}
	var token windows.Token
	if err := windows.WTSQueryUserToken(sessionID, &token); err != nil {
		return ""
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil {
		return ""
	}
	account, domain, _, err := user.User.Sid.LookupAccount("")
	if err != nil {
		return ""
	}
	if domain != "" {
		return strings.TrimSpace(domain + `\` + account)
	}
	return account
}
