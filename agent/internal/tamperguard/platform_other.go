//go:build !windows

package tamperguard

import "errors"

// Tamper protection v1 is Windows-only: the service lock, the Uninstall entry
// and the stop reports are all Windows concepts. Elsewhere every call is a
// no-op.
const platformSupported = false

var errUnsupported = errors.New("tamper protection is Windows-only")

type otherPlatform struct{}

// NewPlatform returns a platform that does nothing.
func NewPlatform() Platform { return otherPlatform{} }

func (otherPlatform) ReadDACL(string) (string, error)  { return "", errUnsupported }
func (otherPlatform) WriteDACL(string, string) error   { return errUnsupported }
func (otherPlatform) StartType(string) (uint32, error) { return 0, errUnsupported }
func (otherPlatform) SetAutoStart(string) error        { return errUnsupported }
func (otherPlatform) ProductCodes() ([]string, error)  { return nil, nil }
func (otherPlatform) UninstallFlags(string) (bool, bool, bool, error) {
	return false, false, false, nil
}
func (otherPlatform) SetUninstallFlags(string, bool) error { return errUnsupported }
func (otherPlatform) InstallerRunning() bool               { return false }
func (otherPlatform) ShuttingDown() bool                   { return false }
func (otherPlatform) ConsoleUser() string                  { return "" }
