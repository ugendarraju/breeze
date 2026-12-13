package tamperguard

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
)

// DefaultServiceSDDL is the DACL CreateService gives a service, which is what
// the agent MSI (agent/installer/breeze.wxs ServiceInstall) and
// `breeze-agent service install` leave on BreezeAgent and BreezeWatchdog. It
// is the fallback the unlock restores when no pre-lock copy was saved.
const DefaultServiceSDDL = "D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)"

// ProtectedServiceSDDL is the DACL tamper protection applies.
//
//   - SY gets every service right on its own ACE. The SYSTEM token also holds
//     BUILTIN\Administrators, and in the default DACL SYSTEM's change-config,
//     delete and WRITE_DAC come through the BA ACE; taking them off BA without
//     widening SY would break the MSI (sc failure, service delete) and the
//     self-uninstall helper, all of which run as SYSTEM.
//   - BA keeps query config/status, enumerate dependents, start, interrogate
//     and read control: no stop, pause, change config, delete, WRITE_DAC or
//     WRITE_OWNER.
//   - IU, AU and SU can only query and read. An administrator at the console is
//     also in those groups and allowed rights add up, so none of them may carry
//     a right BA lacks.
//   - No deny ACEs: a deny on BA would also hit SYSTEM.
const ProtectedServiceSDDL = "D:(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;SY)(A;;CCLCSWRPLORC;;;BA)(A;;CCLCSWLORC;;;IU)(A;;CCLCSWLORC;;;AU)(A;;CCLCSWLORC;;;SU)"

// sddlRights maps the SDDL two-letter access codes to their mask bits.
var sddlRights = map[string]uint32{
	"GA": 0x10000000, "GR": 0x80000000, "GW": 0x40000000, "GX": 0x20000000,
	"RC": 0x00020000, "SD": 0x00010000, "WD": 0x00040000, "WO": 0x00080000,
	"RP": 0x00000010, "WP": 0x00000020, "CC": 0x00000001, "DC": 0x00000002,
	"LC": 0x00000004, "SW": 0x00000008, "LO": 0x00000080, "DT": 0x00000040,
	"CR": 0x00000100,
	"FA": 0x001F01FF, "FR": 0x00120089, "FW": 0x00120116, "FX": 0x001200A0,
	"KA": 0x000F003F, "KR": 0x00020019, "KW": 0x00020006, "KX": 0x00020019,
}

// daclEntries parses the D: part of an SDDL string into a sorted list of
// "type|flags|mask|sid" keys, so two DACLs that mean the same thing compare
// equal whatever order or spelling Windows reads them back in.
func daclEntries(sddl string) ([]string, error) {
	i := strings.Index(sddl, "D:")
	if i < 0 {
		return nil, fmt.Errorf("no DACL in %q", sddl)
	}
	rest := sddl[i+2:]
	if j := strings.Index(rest, "S:"); j >= 0 {
		rest = rest[:j] // an SACL section follows the DACL ACEs
	}
	var out []string
	for {
		open := strings.Index(rest, "(")
		if open < 0 {
			break
		}
		closeIdx := strings.Index(rest[open:], ")")
		if closeIdx < 0 {
			return nil, fmt.Errorf("unterminated ACE in %q", sddl)
		}
		ace := rest[open+1 : open+closeIdx]
		rest = rest[open+closeIdx+1:]
		f := strings.Split(ace, ";")
		if len(f) < 6 {
			return nil, fmt.Errorf("malformed ACE %q", ace)
		}
		mask, err := parseRights(f[2])
		if err != nil {
			return nil, err
		}
		out = append(out, fmt.Sprintf("%s|%s|%08x|%s",
			strings.ToUpper(f[0]), strings.ToUpper(f[1]), mask, strings.ToUpper(f[5])))
	}
	sort.Strings(out)
	return out, nil
}

func parseRights(s string) (uint32, error) {
	s = strings.TrimSpace(s)
	if strings.HasPrefix(strings.ToLower(s), "0x") {
		v, err := strconv.ParseUint(s[2:], 16, 32)
		if err != nil {
			return 0, fmt.Errorf("bad access mask %q: %w", s, err)
		}
		return uint32(v), nil
	}
	if len(s)%2 != 0 {
		return 0, fmt.Errorf("bad access rights %q", s)
	}
	var mask uint32
	for k := 0; k < len(s); k += 2 {
		bit, ok := sddlRights[strings.ToUpper(s[k:k+2])]
		if !ok {
			return 0, fmt.Errorf("unknown access right %q in %q", s[k:k+2], s)
		}
		mask |= bit
	}
	return mask, nil
}

// SameDACL reports whether two SDDL strings carry the same DACL entries. An
// unparsable side is never equal.
func SameDACL(a, b string) bool {
	ea, err := daclEntries(a)
	if err != nil {
		return false
	}
	eb, err := daclEntries(b)
	if err != nil {
		return false
	}
	if len(ea) != len(eb) {
		return false
	}
	for i := range ea {
		if ea[i] != eb[i] {
			return false
		}
	}
	return true
}
