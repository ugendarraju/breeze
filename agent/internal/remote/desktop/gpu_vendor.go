package desktop

import (
	"fmt"
	"strconv"
	"strings"
)

// fork: capture-adapter vendor checks for hybrid-GPU laptops.
//
// DXGI capture creates its D3D11 device on the default adapter (adapter 0),
// which on a hybrid laptop is the integrated GPU that drives the panel. A
// vendor encoder (NVENC, AMF) or a hardware MFT of the other GPU cannot take
// textures from that device; it fails at the first encode, after encoder
// selection is over, and the session drops to CPU capture + software
// encoding. These helpers let the selection refuse such an encoder up front so
// it moves on to one that matches the capture adapter.

// PCI vendor IDs as reported in DXGI_ADAPTER_DESC1.VendorId and in an MFT's
// MFT_ENUM_HARDWARE_VENDOR_ID_Attribute ("VEN_xxxx").
const (
	pciVendorNVIDIA uint32 = 0x10DE
	pciVendorAMD    uint32 = 0x1002
	pciVendorIntel  uint32 = 0x8086
)

// dxgiAdapterFlagSoftware is DXGI_ADAPTER_FLAG_SOFTWARE (Basic Render Driver).
const dxgiAdapterFlagSoftware = 0x2

// captureVendorFromDesc maps the capture adapter's DXGI vendor and flags to the
// vendor used for encoder filtering. A software adapter (WARP, e.g. in some
// RDP or driverless sessions) has no hardware encoder of its own, so it counts
// as unknown (0) and filtering keeps the old behaviour.
func captureVendorFromDesc(vendor, flags uint32) uint32 {
	if flags&dxgiAdapterFlagSoftware != 0 {
		return 0
	}
	return vendor
}

// checkCaptureAdapterVendor decides whether an encoder that only works on a
// GPU of vendor want may be used, given the capture adapter's vendor (or the
// error from looking it up). It refuses only on a known mismatch: when the
// adapter cannot be determined the old behaviour (try the encoder) is kept.
func checkCaptureAdapterVendor(encoder string, want, adapterVendor uint32, lookupErr error) error {
	if lookupErr != nil || adapterVendor == 0 {
		return nil
	}
	if adapterVendor != want {
		return fmt.Errorf("%s: capture adapter vendor 0x%04X is not 0x%04X (hybrid GPU: the encoder's GPU does not own the captured display)",
			encoder, adapterVendor, want)
	}
	return nil
}

// parseMFTVendorID parses an MFT_ENUM_HARDWARE_VENDOR_ID_Attribute value such
// as "VEN_8086" (case-insensitive; trailing text after the four hex digits is
// ignored) into a PCI vendor ID.
func parseMFTVendorID(s string) (uint32, bool) {
	s = strings.TrimSpace(s)
	if len(s) < 8 || !strings.EqualFold(s[:4], "VEN_") {
		return 0, false
	}
	v, err := strconv.ParseUint(s[4:8], 16, 16)
	if err != nil {
		return 0, false
	}
	return uint32(v), true
}

// pickMFTActivate chooses which of the enumerated hardware MFTs (in the
// SORTANDFILTER order MFTEnumEx returned) to activate. vendors holds each
// MFT's vendor attribute ("" when it has none); adapterVendor is the capture
// adapter's PCI vendor (0 when unknown).
//
//   - Adapter unknown, or no MFT reports a vendor: index 0 (old behaviour).
//   - Otherwise the first MFT whose vendor matches the adapter.
//   - MFTs report vendors, none matches, and the adapter is a vendor that
//     ships H.264 MFTs (Intel, AMD, NVIDIA): -1, the hybrid-GPU case. Every
//     MFT is another GPU's, so it must not take the capture device's
//     textures; the caller still activates index 0 but on the CPU-buffer
//     input path (a hardware encoder through system memory beats OpenH264).
//   - Otherwise (an adapter vendor with no MFTs of its own, e.g. a server's
//     Matrox/ASPEED chip or a VM display next to a real GPU): index 0, as
//     before.
func pickMFTActivate(vendors []string, adapterVendor uint32) int {
	if len(vendors) == 0 {
		return -1
	}
	if adapterVendor == 0 {
		return 0
	}
	anyKnown := false
	for i, s := range vendors {
		v, ok := parseMFTVendorID(s)
		if !ok {
			continue
		}
		anyKnown = true
		if v == adapterVendor {
			return i
		}
	}
	if !anyKnown || !vendorShipsMFT(adapterVendor) {
		return 0
	}
	return -1
}

// vendorShipsMFT reports whether a PCI vendor ships hardware H.264 MFTs.
func vendorShipsMFT(v uint32) bool {
	return v == pciVendorIntel || v == pciVendorAMD || v == pciVendorNVIDIA
}

// softwareSwapFPS is the frame rate a session runs at after its encoder is
// swapped to software. The hardware path uncaps to maxFrameRate; a software
// encoder at 60 fps and a capped bitrate starves every frame and skips, so the
// rate drops to defaultFrameRate. It never raises a lower rate (a viewer's
// set_fps or an adaptive step down).
func softwareSwapFPS(current int) int {
	if current <= 0 || current > defaultFrameRate {
		return defaultFrameRate
	}
	return current
}
