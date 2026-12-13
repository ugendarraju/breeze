package tamperguard

import "testing"

func TestSameDACLIgnoresOrderAndSpelling(t *testing.T) {
	reordered := "D:(A;;CCLCSWLORC;;;SU)(A;;LCCCSWRPRCLO;;;BA)(A;;CCLCSWLORC;;;AU)(A;;0xf01ff;;;SY)(A;;CCLCSWLORC;;;IU)"
	if !SameDACL(ProtectedServiceSDDL, reordered) {
		t.Fatal("same entries in another order/spelling must compare equal")
	}
	if SameDACL(ProtectedServiceSDDL, DefaultServiceSDDL) {
		t.Fatal("protected and default must differ")
	}
	if SameDACL(ProtectedServiceSDDL, "garbage") {
		t.Fatal("unparsable SDDL is never equal")
	}
	withSACL := "O:SYG:SY" + ProtectedServiceSDDL + "S:(AU;FA;CCDCLCSWRPWPDTLOSDRCWDWO;;;WD)"
	if !SameDACL(ProtectedServiceSDDL, withSACL) {
		t.Fatal("owner, group and SACL must not affect the DACL comparison")
	}
}

// The protected DACL must grant administrators no stop, pause, config,
// delete, WRITE_DAC or WRITE_OWNER through any group an admin belongs to.
func TestProtectedSDDLGrantsAdminsNoControl(t *testing.T) {
	entries, err := daclEntries(ProtectedServiceSDDL)
	if err != nil {
		t.Fatal(err)
	}
	const forbidden = 0x20 | 0x40 | 0x2 | 0x10000 | 0x40000 | 0x80000 // WP DT DC SD WD WO
	for _, e := range entries {
		var typ, flags, sid string
		var mask uint32
		if _, err := sscanEntry(e, &typ, &flags, &mask, &sid); err != nil {
			t.Fatal(err)
		}
		if typ != "A" {
			t.Fatalf("only allow ACEs expected, got %s", e)
		}
		if sid != "SY" && mask&forbidden != 0 {
			t.Fatalf("%s grants a control right to a non-SYSTEM group", e)
		}
		if sid == "SY" && mask != 0xF01FF {
			t.Fatalf("SYSTEM must keep full control, got %08x", mask)
		}
	}
}
