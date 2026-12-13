//go:build windows

package tamperguard

import (
	"testing"

	"golang.org/x/sys/windows"
)

// Windows reads a DACL back in its own canonical form. If that form did not
// compare equal to what was written, every drift tick would see "altered"
// and report forever.
func TestSDDLRoundTripThroughWindowsStaysEqual(t *testing.T) {
	for _, s := range []string{ProtectedServiceSDDL, DefaultServiceSDDL} {
		sd, err := windows.SecurityDescriptorFromString(s)
		if err != nil {
			t.Fatal(err)
		}
		back := sd.String()
		if !SameDACL(s, back) {
			t.Fatalf("round trip changed meaning:\n wrote %s\n read  %s", s, back)
		}
	}
}
