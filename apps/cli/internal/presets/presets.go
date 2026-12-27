package presets

import "strings"

// MachinePreset defines a canonical ExoRig cloud workstation tier.
type MachinePreset struct {
	Name              string   `json:"name"`
	Aliases           []string `json:"aliases,omitempty"`
	OS                string   `json:"os"`
	Display           string   `json:"display"`
	Compute           string   `json:"compute"`
	VCPU              int      `json:"vcpu"`
	MemoryGB          int      `json:"memory_gb"`
	GPU               string   `json:"gpu,omitempty"`
	ScratchNVMe       bool     `json:"scratch_nvme"`
	DefaultPricing    string   `json:"default_pricing"`
	OnDemandUSDPerHr  float64  `json:"on_demand_usd_per_hr"`
	SpotUSDPerHr      float64  `json:"spot_usd_per_hr,omitempty"`
	SpotSupported     bool     `json:"spot_supported"`
	RecommendedUse    string   `json:"recommended_use"`
}

// Canonical lists all 6 self-documenting ExoRig machine presets in ascending tier order.
var Canonical = []MachinePreset{
	{
		Name:             "4c8g",
		Aliases:          []string{"code-cpu"},
		OS:               "linux",
		Display:          "headless",
		Compute:          "cpu-small",
		VCPU:             4,
		MemoryGB:         8,
		ScratchNVMe:      false,
		DefaultPricing:   "on-demand",
		OnDemandUSDPerHr: 0.18,
		SpotUSDPerHr:     0.07,
		SpotSupported:    true,
		RecommendedUse:   "Light coding, scripts, UI, unit tests",
	},
	{
		Name:             "8c16g",
		OS:               "linux",
		Display:          "headless",
		Compute:          "cpu-large",
		VCPU:             8,
		MemoryGB:         16,
		ScratchNVMe:      false,
		DefaultPricing:   "on-demand",
		OnDemandUSDPerHr: 0.36,
		SpotUSDPerHr:     0.14,
		SpotSupported:    true,
		RecommendedUse:   "Heavy coding, parallel test suites, builds",
	},
	{
		Name:             "16c32g",
		OS:               "linux",
		Display:          "headless",
		Compute:          "cpu-large",
		VCPU:             16,
		MemoryGB:         32,
		ScratchNVMe:      false,
		DefaultPricing:   "on-demand",
		OnDemandUSDPerHr: 0.71,
		SpotUSDPerHr:     0.29,
		SpotSupported:    true,
		RecommendedUse:   "Massive builds, compute-heavy simulations",
	},
	{
		Name:             "gpu-4c16g",
		Aliases:          []string{"gpu-render"},
		OS:               "linux",
		Display:          "headless",
		Compute:          "gpu-l4",
		VCPU:             4,
		MemoryGB:         16,
		GPU:              "NVIDIA L4",
		ScratchNVMe:      true,
		DefaultPricing:   "on-demand",
		OnDemandUSDPerHr: 0.81,
		SpotUSDPerHr:     0.32,
		SpotSupported:    true,
		RecommendedUse:   "GPU rendering & visual QA",
	},
	{
		Name:             "gpu-8c32g",
		OS:               "linux",
		Display:          "headless",
		Compute:          "gpu-l4",
		VCPU:             8,
		MemoryGB:         32,
		GPU:              "NVIDIA L4",
		ScratchNVMe:      true,
		DefaultPricing:   "on-demand",
		OnDemandUSDPerHr: 1.00,
		SpotUSDPerHr:     0.40,
		SpotSupported:    true,
		RecommendedUse:   "Heavy GPU rendering + parallel builds",
	},
	{
		Name:             "win-gpu-8c32g",
		Aliases:          []string{"desktop-gpu"},
		OS:               "windows",
		Display:          "virtual-gui",
		Compute:          "gpu-l4",
		VCPU:             8,
		MemoryGB:         32,
		GPU:              "NVIDIA L4",
		ScratchNVMe:      true,
		DefaultPricing:   "on-demand",
		OnDemandUSDPerHr: 1.35,
		SpotSupported:    false,
		RecommendedUse:   "Interactive Windows GPU remote desktop",
	},
}

// ValidNames returns all canonical preset names followed by legacy aliases.
func ValidNames() []string {
	out := make([]string, 0, len(Canonical)+3)
	for _, p := range Canonical {
		out = append(out, p.Name)
	}
	for _, p := range Canonical {
		out = append(out, p.Aliases...)
	}
	return out
}

// Lookup resolves a preset name or legacy alias case-insensitively.
func Lookup(name string) (MachinePreset, bool) {
	key := strings.ToLower(strings.TrimSpace(name))
	if key == "" {
		return MachinePreset{}, false
	}
	for _, p := range Canonical {
		if p.Name == key {
			return p, true
		}
		for _, alias := range p.Aliases {
			if alias == key {
				return p, true
			}
		}
	}
	return MachinePreset{}, false
}
