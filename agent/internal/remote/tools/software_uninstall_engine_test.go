package tools

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// stubNSISDetection replaces the NSIS file check with a lookup in nsis (nil:
// nothing is NSIS) for the duration of the test.
func stubNSISDetection(t *testing.T, nsis map[string]bool) {
	t.Helper()
	orig := uninstallerIsNSIS
	t.Cleanup(func() { uninstallerIsNSIS = orig })
	uninstallerIsNSIS = func(path string) bool { return nsis[path] }
}

// nsisImage builds a fake PE whose NSIS firstheader sits at offset with the
// given flags, padded to size bytes.
func nsisImage(offset, size int, flags uint32) []byte {
	b := bytes.Repeat([]byte{0xCC}, size)
	copy(b, "MZ")
	binary.LittleEndian.PutUint32(b[offset:], flags)
	binary.LittleEndian.PutUint32(b[offset+4:], 0xDEADBEEF)
	copy(b[offset+8:], "NullsoftInst")
	return b
}

func TestFileIsNSISUninstaller(t *testing.T) {
	plain := bytes.Repeat([]byte{0xCC}, 300*1024)
	copy(plain, "MZ")
	unaligned := nsisImage(64*1024+8, 200*1024, nsisFlagUninstall)
	// A string mention elsewhere in the file (as in a tool that detects NSIS)
	// is not a header.
	mention := append(append([]byte("MZ"), bytes.Repeat([]byte{0}, 1000)...), []byte("NullsoftInst")...)

	tests := []struct {
		name string
		data []byte
		want bool
	}{
		{"NSIS uninstaller header at a 512-byte boundary", nsisImage(64*1024, 200*1024, nsisFlagUninstall), true},
		{"NSIS uninstaller with silent flag", nsisImage(190464, 278352, nsisFlagUninstall|2), true},
		{"header in the last, partial block", nsisImage(4096, 4096+nsisFirstHeaderLength, nsisFlagUninstall), true},
		{"NSIS installer (no uninstall flag)", nsisImage(64*1024, 200*1024, 0), false},
		{"unknown flag bits", nsisImage(64*1024, 200*1024, nsisFlagUninstall|0x100), false},
		{"signature not at a 512-byte boundary", unaligned, false},
		{"no signature", plain, false},
		{"bare mention of the magic", mention, false},
		{"header beyond the scan limit", nsisImage(nsisHeaderScanLimit, nsisHeaderScanLimit+1024, nsisFlagUninstall), false},
		{"empty file", nil, false},
	}
	dir := t.TempDir()
	for i, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			path := filepath.Join(dir, "Uninstall "+string(rune('a'+i))+".exe")
			if err := os.WriteFile(path, tt.data, 0o600); err != nil {
				t.Fatal(err)
			}
			if got := fileIsNSISUninstaller(path); got != tt.want {
				t.Fatalf("fileIsNSISUninstaller = %v, want %v", got, tt.want)
			}
		})
	}
	if fileIsNSISUninstaller(filepath.Join(dir, "missing.exe")) {
		t.Fatal("a missing file must not be NSIS")
	}
}

func TestPlanRegistryUninstall_EngineDerived(t *testing.T) {
	const linphone = `C:\Program Files\Linphone\Uninstall.exe`
	stubNSISDetection(t, map[string]bool{
		linphone:                          true,
		`C:\Program Files\Foo\uninst.exe`: true,
		// Detected as NSIS, so only the path check can refuse it.
		`C:\Users\bob\AppData\Local\Baz\Uninstall.exe`: true,
	})

	tests := []struct {
		name       string
		entry      windowsUninstallEntry
		wantEngine string
		wantLine   string
		wantErr    string
	}{
		{
			name:       "NSIS uninstaller (path with spaces) runs in place with /S and an unquoted _?= last",
			entry:      windowsUninstallEntry{KeyName: "Linphone", UninstallString: `"` + linphone + `"`},
			wantEngine: uninstallerEngineNSIS,
			wantLine:   `"C:\Program Files\Linphone\Uninstall.exe" /S _?=C:\Program Files\Linphone\`,
		},
		{
			name:       "unquoted NSIS UninstallString",
			entry:      windowsUninstallEntry{KeyName: "Linphone", UninstallString: linphone},
			wantEngine: uninstallerEngineNSIS,
			wantLine:   `"C:\Program Files\Linphone\Uninstall.exe" /S _?=C:\Program Files\Linphone\`,
		},
		{
			name: "Inno Setup entry without QuietUninstallString",
			entry: windowsUninstallEntry{
				KeyName: "Foo_is1", InnoAppPath: `C:\Program Files (x86)\Foo`,
				UninstallString: `"C:\Program Files (x86)\Foo\unins000.exe"`,
			},
			wantEngine: uninstallerEngineInno,
			wantLine:   `"C:\Program Files (x86)\Foo\unins000.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART`,
		},
		{
			name:    "Inno App Path but not an uninsNNN.exe uninstaller",
			entry:   windowsUninstallEntry{KeyName: "Foo_is1", InnoAppPath: `C:\Foo`, UninstallString: `"C:\Foo\remove.exe"`},
			wantErr: "refusing to guess silent switches",
		},
		{
			name:    "uninsNNN.exe without Inno's App Path value",
			entry:   windowsUninstallEntry{KeyName: "Foo", UninstallString: `"C:\Foo\unins000.exe"`},
			wantErr: "refusing to guess silent switches",
		},
		{
			name:    "NSIS uninstaller whose UninstallString already carries arguments",
			entry:   windowsUninstallEntry{KeyName: "Foo", UninstallString: `"C:\Program Files\Foo\uninst.exe" /allusers`},
			wantErr: "refusing to guess silent switches",
		},
		{
			name:    "unknown engine keeps the refusal",
			entry:   windowsUninstallEntry{KeyName: "Bar", UninstallString: `"C:\Program Files\Bar\Uninstall.exe"`},
			wantErr: "QuietUninstallString",
		},
		{
			name:    "NSIS uninstaller in a user-writable location is refused",
			entry:   windowsUninstallEntry{KeyName: "Baz", UninstallString: `"C:\Users\bob\AppData\Local\Baz\Uninstall.exe"`},
			wantErr: "refusing to guess silent switches",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			plan, err := planRegistryUninstall(tt.entry)
			if tt.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
					t.Fatalf("expected error containing %q, got plan %+v err %v", tt.wantErr, plan, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if plan.Kind != registryUninstallKindQuiet || plan.Engine != tt.wantEngine {
				t.Fatalf("plan = %+v, want quiet kind with engine %q", plan, tt.wantEngine)
			}
			if _, line := registryUninstallCmdLine(plan, `C:\Windows\System32\msiexec.exe`); line != tt.wantLine {
				t.Fatalf("cmdline = %q, want %q", line, tt.wantLine)
			}
		})
	}
}

// A declared QuietUninstallString always wins over a derived one.
func TestPlanRegistryUninstall_DeclaredQuietStringWinsOverEngine(t *testing.T) {
	stubNSISDetection(t, map[string]bool{`C:\Program Files\Foo\Uninstall.exe`: true})
	plan, err := planRegistryUninstall(windowsUninstallEntry{
		KeyName:              "Foo",
		UninstallString:      `"C:\Program Files\Foo\Uninstall.exe"`,
		QuietUninstallString: `"C:\Program Files\Foo\Uninstall.exe" /S /quiet`,
	})
	if err != nil || plan.Engine != "" || plan.Args != "/S /quiet" {
		t.Fatalf("expected the declared QuietUninstallString verbatim, got %+v err %v", plan, err)
	}
}

// The Linphone case: no QuietUninstallString, NSIS uninstaller. The derived
// command runs first and winget (which would run the interactive
// Uninstall.exe) never does.
func TestUninstallWindowsOrdered_NSISWithoutQuietStringRunsRegistryFirst(t *testing.T) {
	const exe = `C:\Program Files\Linphone\Uninstall.exe`
	winget := &fakeUninstallEnv{available: map[string]bool{"winget": true}}
	winget.install(t, false, nil)
	reg := &fakeRegistryUninstallEnv{
		entries: []windowsUninstallEntry{{
			KeyName: "Linphone", KeyPath: `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Linphone`,
			DisplayName: "Linphone", DisplayVersion: "6.2.4", UninstallString: `"` + exe + `"`,
		}},
		gone: map[string]bool{"Linphone": true},
		nsis: map[string]bool{exe: true},
	}
	reg.install(t)

	if err := uninstallSoftwareWindows("Linphone", "6.2.4"); err != nil {
		t.Fatalf("expected success, got %v", err)
	}
	if len(reg.started) != 1 || reg.started[0].Engine != uninstallerEngineNSIS {
		t.Fatalf("expected one derived NSIS uninstall, got %+v", reg.started)
	}
	if len(winget.ran) != 0 {
		t.Fatalf("winget must not run, ran %v", winget.ran)
	}
}
