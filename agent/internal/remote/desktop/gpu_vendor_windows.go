//go:build windows

package desktop

import (
	"errors"
	"fmt"
	"log/slog"
	"syscall"
	"unsafe"
)

// fork: look up the PCI vendor of the adapter DXGI capture uses (hybrid-GPU
// laptops). The capturer (dxgi_windows.go initDXGI), the monitor enumeration
// and the WGC probe all call D3D11CreateDevice with pAdapter = NULL, which
// picks the first adapter IDXGIFactory1::EnumAdapters1 returns in this process
// (that order already honours the per-app GPU preference), so adapter 0 is the
// capture adapter.

var (
	gpuVendorDXGIDLL            = syscall.NewLazyDLL("dxgi.dll")
	procGPUVendorCreateFactory1 = gpuVendorDXGIDLL.NewProc("CreateDXGIFactory1")
	iidGPUVendorIDXGIFactory1   = comGUID{0x770aae78, 0xf26f, 0x4dba, [8]byte{0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87}}
	errGPUVendorNoAdapterFound  = errors.New("IDXGIFactory1::EnumAdapters1 found no adapter")
)

const (
	dxgiErrNotFound = 0x887A0002 // DXGI_ERROR_NOT_FOUND

	vtblDXGIFactory1EnumAdapters1 = 12 // IUnknown(3) + IDXGIObject(4) + IDXGIFactory(5)
	vtblDXGIAdapter1GetDesc1      = 10 // IUnknown(3) + IDXGIObject(4) + IDXGIAdapter(3)
)

// dxgiAdapterDesc1 matches DXGI_ADAPTER_DESC1 (312 bytes on amd64).
type dxgiAdapterDesc1 struct {
	Description           [128]uint16
	VendorID              uint32
	DeviceID              uint32
	SubSysID              uint32
	Revision              uint32
	DedicatedVideoMemory  uintptr
	DedicatedSystemMemory uintptr
	SharedSystemMemory    uintptr
	AdapterLuidLow        uint32
	AdapterLuidHigh       int32
	Flags                 uint32
}

// enumDXGIAdapters returns the DXGI_ADAPTER_DESC1 of every adapter, in
// EnumAdapters1 order. max limits how many are read (<= 0: all).
func enumDXGIAdapters(max int) ([]dxgiAdapterDesc1, error) {
	if err := procGPUVendorCreateFactory1.Find(); err != nil {
		return nil, err
	}
	var factory uintptr
	hr, _, _ := procGPUVendorCreateFactory1.Call(
		uintptr(unsafe.Pointer(&iidGPUVendorIDXGIFactory1)),
		uintptr(unsafe.Pointer(&factory)),
	)
	if int32(hr) < 0 || factory == 0 {
		return nil, fmt.Errorf("CreateDXGIFactory1 failed: 0x%08X", uint32(hr))
	}
	defer comRelease(factory)

	var descs []dxgiAdapterDesc1
	for i := 0; max <= 0 || i < max; i++ {
		var adapter uintptr
		ret, err := comCall(factory, vtblDXGIFactory1EnumAdapters1, uintptr(i), uintptr(unsafe.Pointer(&adapter)))
		if err != nil {
			if uint32(ret) == dxgiErrNotFound {
				break
			}
			return descs, fmt.Errorf("IDXGIFactory1::EnumAdapters1(%d): %w", i, err)
		}
		var desc dxgiAdapterDesc1
		_, err = comCall(adapter, vtblDXGIAdapter1GetDesc1, uintptr(unsafe.Pointer(&desc)))
		comRelease(adapter)
		if err != nil {
			return descs, fmt.Errorf("IDXGIAdapter1::GetDesc1(%d): %w", i, err)
		}
		descs = append(descs, desc)
	}
	return descs, nil
}

// captureAdapterVendorID returns the PCI vendor ID of the adapter DXGI
// capture uses (adapter 0). Not cached: the adapter order can change
// (docking, driver reset) between sessions.
func captureAdapterVendorID() (uint32, error) {
	descs, err := enumDXGIAdapters(1)
	if err != nil {
		return 0, err
	}
	if len(descs) == 0 {
		return 0, errGPUVendorNoAdapterFound
	}
	return captureVendorFromDesc(descs[0].VendorID, descs[0].Flags), nil
}

// requireCaptureAdapterVendor refuses a GPU-specific encoder when the capture
// adapter belongs to another vendor (see checkCaptureAdapterVendor). A failed
// lookup keeps the old behaviour.
func requireCaptureAdapterVendor(encoder string, want uint32) error {
	vendor, err := captureAdapterVendorID()
	if err != nil {
		slog.Debug("Capture adapter vendor unknown; not filtering hardware encoder",
			"encoder", encoder, "error", err.Error())
	}
	return checkCaptureAdapterVendor(encoder, want, vendor, err)
}
