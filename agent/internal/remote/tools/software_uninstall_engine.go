package tools

import (
	"encoding/binary"
	"io"
	"os"
	"regexp"
	"strings"
)

// Engine-derived silent uninstall (fork).
//
// Some programs register only an interactive UninstallString. winget then runs
// it as is (its uninstall flow uses QuietUninstallString when present, else
// UninstallString), and on the service's hidden desktop the uninstaller waits
// forever on a dialog nobody can see. Linphone's NSIS Uninstall.exe did exactly
// that: it copied itself to %TEMP%\~nsuN.tmp\Un.exe, started the copy and
// returned 0 at once, and the copy sat on "linphone.exe is running".
//
// DECISION: Silent switches are taken from the detected installer engine
// (NSIS/Inno), not guessed; unknown engines still get no switches. An engine is
// only "detected" from evidence the engine itself leaves behind:
//
//   - NSIS: the uninstaller's own firstheader (flags with FH_FLAGS_UNINSTALL,
//     0xDEADBEEF, "NullsoftInst") at a 512-byte boundary, which is exactly
//     where NSIS's loader looks for it (Source/exehead/fileform.c). The command
//     is `"<exe>" /S _?=<dir of exe>\`: per the NSIS manual (3.2.2) `_?=` sets
//     $INSTDIR and stops the copy-to-temp, so the uninstaller runs in place and
//     the launched process is the one doing the work. `_?=` must be the last
//     parameter and must not be quoted, even with spaces. `<dir>\` mirrors the
//     command NSIS builds for its own relaunch (`"$TEMP\Un.exe" $0
//     _?=$INSTDIR\`, Source/exehead/Main.c).
//   - Inno Setup: the "Inno Setup: App Path" value Inno writes into the entry,
//     plus an uninsNNN.exe uninstaller. Inno's first phase (the process we
//     start) waits until its relaunched second phase has finished removing
//     everything (RunFirstPhase / DeleteUninstallDataFiles in
//     Projects/Src/Setup.Uninstall.pas), so `/VERYSILENT /SUPPRESSMSGBOXES
//     /NORESTART` is waited on in full. Inno normally writes its own
//     QuietUninstallString; this covers entries where it is missing.
//
// Only an UninstallString that is a bare executable qualifies: arguments it
// already carries could not be combined safely with `_?=`, which must be last.

const (
	uninstallerEngineNSIS = "NSIS"
	uninstallerEngineInno = "Inno Setup"

	innoSilentUninstallArgs = "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART"
	nsisSilentUninstallArgs = "/S"

	// nsisHeaderScanLimit bounds how much of an uninstaller is read looking for
	// the NSIS firstheader. It sits right after the ~34-200 KB exe stub.
	nsisHeaderScanLimit = 4 << 20

	nsisHeaderAlign       = 512
	nsisFlagsMask         = 15 // FH_FLAGS_MASK
	nsisFlagUninstall     = 1  // FH_FLAGS_UNINSTALL
	nsisFirstHeaderSig    = 0xDEADBEEF
	nsisFirstHeaderMagic  = "NullsoftInst"
	nsisFirstHeaderLength = 20 // flags + siginfo + nsinst[3]
)

// uninstallerIsNSIS is a seam so planner tests do not depend on what is
// installed on the machine running them.
var uninstallerIsNSIS = fileIsNSISUninstaller

var innoUninstallerName = regexp.MustCompile(`(?i)^unins\d{3}\.exe$`)

// engineSilentPlan derives a silent uninstall for an entry that declares no
// QuietUninstallString, when its uninstaller's engine is known. ok is false for
// every other entry, which then keeps today's refusal.
func engineSilentPlan(e windowsUninstallEntry) (plan registryUninstallPlan, ok bool) {
	exe, rest, err := splitUninstallCommandLine(e.UninstallString)
	if err != nil || rest != "" {
		return registryUninstallPlan{}, false
	}
	base := exe[strings.LastIndexByte(exe, '\\')+1:]
	if strings.TrimSpace(e.InnoAppPath) != "" && innoUninstallerName.MatchString(base) {
		return registryUninstallPlan{Entry: e, Kind: registryUninstallKindQuiet, Engine: uninstallerEngineInno, Exe: exe, Args: innoSilentUninstallArgs}, true
	}
	if uninstallerIsNSIS(exe) {
		return registryUninstallPlan{Entry: e, Kind: registryUninstallKindQuiet, Engine: uninstallerEngineNSIS, Exe: exe, Args: nsisSilentUninstallArgs}, true
	}
	return registryUninstallPlan{}, false
}

// nsisInPlaceSuffix is the `_?=<dir>\` tail for an NSIS uninstaller at exe. It
// is built from the path actually launched, and split on backslashes by hand
// because this file is compiled (and tested) on every platform.
func nsisInPlaceSuffix(exe string) string {
	return " _?=" + exe[:strings.LastIndexByte(exe, '\\')+1]
}

// fileIsNSISUninstaller reports whether path is an NSIS uninstaller. Any read
// problem means "not known", never "NSIS".
func fileIsNSISUninstaller(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	return readerIsNSISUninstaller(io.LimitReader(f, nsisHeaderScanLimit))
}

// readerIsNSISUninstaller scans r in 512-byte blocks, as NSIS's own loader
// does, for a firstheader that marks an uninstaller.
func readerIsNSISUninstaller(r io.Reader) bool {
	block := make([]byte, nsisHeaderAlign)
	for {
		n, err := io.ReadFull(r, block)
		if n >= nsisFirstHeaderLength && isNSISUninstallerHeader(block[:n]) {
			return true
		}
		if err != nil {
			return false
		}
	}
}

func isNSISUninstallerHeader(b []byte) bool {
	flags := binary.LittleEndian.Uint32(b[0:4])
	return flags&^nsisFlagsMask == 0 &&
		flags&nsisFlagUninstall != 0 &&
		binary.LittleEndian.Uint32(b[4:8]) == nsisFirstHeaderSig &&
		string(b[8:20]) == nsisFirstHeaderMagic
}
