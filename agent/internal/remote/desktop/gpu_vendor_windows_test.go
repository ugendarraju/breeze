//go:build windows

package desktop

import (
	"syscall"
	"testing"
	"unsafe"
)

// fork: the COM plumbing of the capture-adapter lookup. A wrong vtable index
// or struct layout crashes rather than returning an error, so these run the
// real calls on the test machine.

func TestDXGIAdapterDesc1Layout(t *testing.T) {
	var d dxgiAdapterDesc1
	if off := unsafe.Offsetof(d.VendorID); off != 256 {
		t.Errorf("VendorId offset = %d, want 256", off)
	}
	if unsafe.Sizeof(uintptr(0)) == 8 {
		if off := unsafe.Offsetof(d.AdapterLuidLow); off != 296 {
			t.Errorf("AdapterLuid offset = %d, want 296", off)
		}
		if size := unsafe.Sizeof(d); size != 312 {
			t.Errorf("sizeof(DXGI_ADAPTER_DESC1) = %d, want 312", size)
		}
	}
}

func TestEnumDXGIAdaptersLive(t *testing.T) {
	descs, err := enumDXGIAdapters(0)
	if err != nil {
		t.Fatalf("enumDXGIAdapters: %v", err)
	}
	if len(descs) == 0 {
		t.Fatalf("no DXGI adapters (even the Basic Render Driver should be listed)")
	}
	for i, d := range descs {
		t.Logf("adapter %d: %q vendor=0x%04X device=0x%04X flags=0x%X luid=%08X:%08X",
			i, syscall.UTF16ToString(d.Description[:]), d.VendorID, d.DeviceID, d.Flags,
			uint32(d.AdapterLuidHigh), d.AdapterLuidLow)
		if d.VendorID == 0 {
			t.Errorf("adapter %d has VendorId 0", i)
		}
	}
	vendor, err := captureAdapterVendorID()
	if err != nil {
		t.Fatalf("captureAdapterVendorID: %v", err)
	}
	if want := captureVendorFromDesc(descs[0].VendorID, descs[0].Flags); vendor != want {
		t.Fatalf("captureAdapterVendorID = 0x%04X, want adapter 0's 0x%04X", vendor, want)
	}
}

// Logs the vendor attribute of every hardware H264 MFT and the one the
// selection would activate. On a machine with a GPU encoder at least one MFT
// should report "VEN_xxxx", which confirms the attribute GUID.
func TestHardwareMFTVendorsLive(t *testing.T) {
	hr, _, _ := procCoInitializeEx.Call(0, coinitMultithreaded)
	if int32(hr) < 0 && uint32(hr) != 0x80010106 {
		t.Skipf("CoInitializeEx: 0x%08X", uint32(hr))
	}
	procMFStartup.Call(mfVersion, mfStartupFull)

	inputType := mftRegisterTypeInfo{mfMediaTypeVideo, mfVideoFormatNV12}
	outputType := mftRegisterTypeInfo{mfMediaTypeVideo, mfVideoFormatH264}
	var ppActivate *uintptr
	var count uint32
	hr, _, _ = procMFTEnumEx.Call(
		uintptr(unsafe.Pointer(&mftCategoryVideoEncoder)),
		uintptr(mftEnumFlagHardware|mftEnumFlagSortAndFilter),
		uintptr(unsafe.Pointer(&inputType)),
		uintptr(unsafe.Pointer(&outputType)),
		uintptr(unsafe.Pointer(&ppActivate)),
		uintptr(unsafe.Pointer(&count)),
	)
	if int32(hr) < 0 || count == 0 {
		t.Skip("no hardware H264 MFT on this machine")
	}
	activates := unsafe.Slice(ppActivate, count)
	defer func() {
		for _, a := range activates {
			comRelease(a)
		}
		procCoTaskMemFree.Call(uintptr(unsafe.Pointer(ppActivate)))
	}()
	anyVendor := false
	for i, a := range activates {
		v := mftActivateVendor(a)
		if _, ok := parseMFTVendorID(v); ok {
			anyVendor = true
		}
		t.Logf("hardware MFT %d: vendor attribute %q", i, v)
	}
	t.Logf("selection picks index %d", pickHardwareMFTForCaptureAdapter(activates))
	if !anyVendor {
		// Legitimate (selection then falls back to index 0), but worth seeing.
		t.Log("no hardware MFT reported a VEN_xxxx vendor attribute")
	}
}
