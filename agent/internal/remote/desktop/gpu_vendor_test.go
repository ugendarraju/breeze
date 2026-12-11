package desktop

import (
	"errors"
	"testing"
	"time"
)

// fork: hybrid-GPU encoder selection and software-swap frame rate.

func TestCheckCaptureAdapterVendor(t *testing.T) {
	lookupErr := errors.New("no dxgi")
	cases := []struct {
		name    string
		want    uint32
		adapter uint32
		err     error
		refuse  bool
	}{
		{"nvenc on an NVIDIA adapter", pciVendorNVIDIA, pciVendorNVIDIA, nil, false},
		{"nvenc on the Intel adapter of a hybrid laptop", pciVendorNVIDIA, pciVendorIntel, nil, true},
		{"amf on an NVIDIA adapter", pciVendorAMD, pciVendorNVIDIA, nil, true},
		{"amf on an AMD adapter", pciVendorAMD, pciVendorAMD, nil, false},
		{"lookup failed keeps the old behaviour", pciVendorNVIDIA, 0, lookupErr, false},
		{"unknown vendor 0 keeps the old behaviour", pciVendorNVIDIA, 0, nil, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := checkCaptureAdapterVendor("enc", tc.want, tc.adapter, tc.err)
			if (err != nil) != tc.refuse {
				t.Fatalf("checkCaptureAdapterVendor() = %v, refuse want %v", err, tc.refuse)
			}
		})
	}
}

func TestCaptureVendorFromDesc(t *testing.T) {
	if got := captureVendorFromDesc(pciVendorIntel, 0); got != pciVendorIntel {
		t.Errorf("hardware adapter vendor = 0x%X, want 0x%X", got, pciVendorIntel)
	}
	if got := captureVendorFromDesc(0x1414, dxgiAdapterFlagSoftware); got != 0 {
		t.Errorf("software (WARP) adapter vendor = 0x%X, want 0 (unknown)", got)
	}
}

func TestParseMFTVendorID(t *testing.T) {
	cases := []struct {
		in   string
		want uint32
		ok   bool
	}{
		{"VEN_8086", pciVendorIntel, true},
		{"VEN_10DE", pciVendorNVIDIA, true},
		{"ven_10de", pciVendorNVIDIA, true},
		{"VEN_1002&DEV_73BF", pciVendorAMD, true},
		{" VEN_8086 ", pciVendorIntel, true},
		{"", 0, false},
		{"VEN_", 0, false},
		{"VEN_80", 0, false},
		{"VEN_ZZZZ", 0, false},
		{"8086", 0, false},
		{"DEV_8086", 0, false},
	}
	for _, tc := range cases {
		got, ok := parseMFTVendorID(tc.in)
		if got != tc.want || ok != tc.ok {
			t.Errorf("parseMFTVendorID(%q) = (0x%X, %v), want (0x%X, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}

func TestPickMFTActivate(t *testing.T) {
	cases := []struct {
		name    string
		vendors []string
		adapter uint32
		want    int
	}{
		{"hybrid laptop: NVIDIA MFT listed first, Intel captures", []string{"VEN_10DE", "VEN_8086"}, pciVendorIntel, 1},
		{"matching MFT already first", []string{"VEN_8086", "VEN_10DE"}, pciVendorIntel, 0},
		{"first of several matches keeps sort order", []string{"VEN_10DE", "VEN_8086", "VEN_8086"}, pciVendorIntel, 1},
		{"adapter unknown: first result", []string{"VEN_10DE", "VEN_8086"}, 0, 0},
		{"no MFT reports a vendor: first result", []string{"", ""}, pciVendorIntel, 0},
		{"only another GPU's MFT: mismatch (caller uses the CPU path)", []string{"VEN_10DE"}, pciVendorIntel, -1},
		{"Matrox server adapter, NVIDIA MFT: first result", []string{"VEN_10DE"}, 0x102B, 0},
		{"Hyper-V display adapter, Intel MFT: first result", []string{"VEN_8086"}, 0x1414, 0},
		{"unparseable vendors count as unknown", []string{"garbage"}, pciVendorIntel, 0},
		{"no MFTs", nil, pciVendorIntel, -1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := pickMFTActivate(tc.vendors, tc.adapter); got != tc.want {
				t.Fatalf("pickMFTActivate(%v, 0x%X) = %d, want %d", tc.vendors, tc.adapter, got, tc.want)
			}
		})
	}
}

func TestSoftwareSwapFPS(t *testing.T) {
	cases := []struct{ in, want int }{
		{maxFrameRate, defaultFrameRate},
		{45, defaultFrameRate},
		{defaultFrameRate, defaultFrameRate},
		{15, 15},
		{0, defaultFrameRate},
		{-1, defaultFrameRate},
	}
	for _, tc := range cases {
		if got := softwareSwapFPS(tc.in); got != tc.want {
			t.Errorf("softwareSwapFPS(%d) = %d, want %d", tc.in, got, tc.want)
		}
	}
}

// The software encoder created by the swap runs at defaultFrameRate, not the
// hardware-uncapped 60, and the adaptive controller cannot raise it back. A
// lower rate (viewer's set_fps) is kept.
func TestSwapToSoftwareEncoderResetsUncappedFPS(t *testing.T) {
	for _, tc := range []struct {
		name     string
		startFPS int
		maxFPS   int
		wantFPS  int
	}{
		{"hardware-uncapped 60", maxFrameRate, maxFrameRate, defaultFrameRate},
		{"viewer chose 15", 15, 15, 15},
		{"viewer ceiling 45 kept across swap and restore", 45, 45, defaultFrameRate},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sw := &sizedStubEncoder{name: "openh264"}
			var gotCfg EncoderConfig
			prev := newSoftwareSwapCandidate
			newSoftwareSwapCandidate = func(cfg EncoderConfig) (*VideoEncoder, error) {
				gotCfg = cfg
				return &VideoEncoder{cfg: cfg, backend: sw}, nil
			}
			t.Cleanup(func() { newSoftwareSwapCandidate = prev })

			s, _, hw, _ := newGeometryTestSession(t, 1920, 1080, "nvenc")
			hw.mu.Lock()
			hw.hardware = true
			hw.mu.Unlock()
			s.fps = tc.startFPS
			adaptive, err := NewAdaptiveBitrate(AdaptiveConfig{
				Encoder:        s.encoder.Load(),
				InitialBitrate: 2_500_000,
				MinBitrate:     500_000,
				MaxBitrate:     20_000_000,
				MinQuality:     QualityLow,
				MaxQuality:     QualityUltra,
				MaxFPS:         tc.maxFPS,
				Cooldown:       time.Nanosecond,
			})
			if err != nil {
				t.Fatal(err)
			}
			s.adaptive = adaptive

			s.swapToSoftwareEncoder()

			if s.encoder.Load().backend != sw {
				t.Fatalf("encoder was not swapped to software")
			}
			if gotCfg.FPS != tc.wantFPS {
				t.Fatalf("software encoder created at %d fps, want %d", gotCfg.FPS, tc.wantFPS)
			}
			if got := s.getFPS(); got != tc.wantFPS {
				t.Fatalf("session fps after swap = %d, want %d", got, tc.wantFPS)
			}
			adaptive.mu.Lock()
			maxFPS := adaptive.maxFPS
			adaptive.mu.Unlock()
			if maxFPS != tc.wantFPS {
				t.Fatalf("adaptive FPS ceiling after swap = %d, want %d", maxFPS, tc.wantFPS)
			}

			// fork: a hardware restore puts back the pre-swap rate and ceiling,
			// not maxFrameRate, and only once.
			s.restorePreSwapFPS()
			if got := s.getFPS(); got != tc.startFPS {
				t.Fatalf("session fps after restore = %d, want pre-swap %d", got, tc.startFPS)
			}
			if got := adaptive.MaxFPS(); got != tc.maxFPS {
				t.Fatalf("adaptive FPS ceiling after restore = %d, want pre-swap %d", got, tc.maxFPS)
			}
			s.mu.Lock()
			s.fps = 20
			s.mu.Unlock()
			s.restorePreSwapFPS()
			if got := s.getFPS(); got != 20 {
				t.Fatalf("second restore changed fps to %d", got)
			}
		})
	}
}
