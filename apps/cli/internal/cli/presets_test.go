package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/exorig/cli/internal/config"
)

func TestCLIWave281NamedPresetsSpotShorthandAndPresetsCommand(t *testing.T) {
	var spawns []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers" {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			spawns = append(spawns, body)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":     "wrk-preset",
					"agentProfile": "claude-code",
					"state":        "running",
				},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-presets",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-p",
		Email:       "owner@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	run := func(args ...string) (string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessPath,
			HTTPClient:  srv.Client(),
			Getenv:      func(string) string { return "" },
		})
		return out.String(), err
	}

	// 1. `exorig worker presets` (table + JSON) works locally without network auth
	tableOut, err := run("worker", "presets")
	if err != nil {
		t.Fatalf("worker presets failed: %v", err)
	}
	for _, want := range []string{"4c8g", "8c16g", "16c32g", "gpu-4c16g", "gpu-8c32g", "win-gpu-8c32g", "$0.18/h", "$1.35/h"} {
		if !strings.Contains(tableOut, want) {
			t.Fatalf("worker presets table missing %q:\n%s", want, tableOut)
		}
	}

	jsonOut, err := run("worker", "presets", "--json")
	if err != nil {
		t.Fatalf("worker presets --json failed: %v", err)
	}
	var parsed struct {
		Presets []struct {
			Name     string `json:"name"`
			VCPU     int    `json:"vcpu"`
			MemoryGB int    `json:"memory_gb"`
		} `json:"presets"`
	}
	if err := json.Unmarshal([]byte(jsonOut), &parsed); err != nil || len(parsed.Presets) != 6 {
		t.Fatalf("expected 6 presets in JSON output, err=%v got=%s", err, jsonOut)
	}

	// 2. All 6 canonical presets + case-insensitivity + --spot shorthand + legacy aliases
	cases := []struct {
		args        []string
		wantOS      string
		wantCompute string
		wantDisplay string
		wantVCPU    float64
		wantMemGB   float64
		wantPricing string
	}{
		{[]string{"worker", "spawn", "--preset", "4c8g", "--spot", "--no-wait"}, "linux", "cpu-small", "headless", 4, 8, "spot"},
		{[]string{"worker", "spawn", "--preset", "8C16G", "--spot", "--no-wait"}, "linux", "cpu-large", "headless", 8, 16, "spot"},
		{[]string{"worker", "spawn", "--preset", "16c32g", "--no-wait"}, "linux", "cpu-large", "headless", 16, 32, "spot"},
		{[]string{"worker", "spawn", "--preset", "gpu-4c16g", "--no-wait"}, "linux", "gpu-l4", "headless", 4, 16, "spot"},
		{[]string{"worker", "spawn", "--preset", "gpu-4c16g", "--pricing", "on-demand", "--no-wait"}, "linux", "gpu-l4", "headless", 4, 16, "on-demand"},
		{[]string{"worker", "spawn", "--preset", "gpu-8c32g", "--spot", "--no-wait"}, "linux", "gpu-l4", "headless", 8, 32, "spot"},
		{[]string{"worker", "spawn", "--preset", "win-gpu-8c32g", "--no-wait"}, "windows", "gpu-l4", "virtual-gui", 8, 32, "on-demand"},
		{[]string{"worker", "spawn", "--preset", "code-cpu", "--no-wait"}, "linux", "cpu-small", "headless", 4, 8, "spot"},
		{[]string{"worker", "spawn", "--preset", "gpu-render", "--no-wait"}, "linux", "gpu-l4", "headless", 4, 16, "spot"},
		{[]string{"worker", "spawn", "--preset", "desktop-gpu", "--no-wait"}, "windows", "gpu-l4", "virtual-gui", 8, 32, "on-demand"},
	}

	for i, tc := range cases {
		if _, err := run(tc.args...); err != nil {
			t.Fatalf("case %d (%v) failed: %v", i, tc.args, err)
		}
		got := spawns[len(spawns)-1]
		ms, _ := got["machineSpec"].(map[string]any)
		if ms["os"] != tc.wantOS || ms["compute"] != tc.wantCompute || ms["display"] != tc.wantDisplay || ms["vcpu"] != tc.wantVCPU || ms["memoryGb"] != tc.wantMemGB || got["pricing"] != tc.wantPricing {
			t.Fatalf("case %d (%v) mismatch: got pricing=%v spec=%+v", i, tc.args, got["pricing"], ms)
		}
	}

	// 3. Combining --spot with --pricing on-demand must fail cleanly
	if _, err := run("worker", "spawn", "--preset", "8c16g", "--spot", "--pricing", "on-demand", "--no-wait"); err == nil {
		t.Fatal("expected error when combining --spot and --pricing on-demand")
	}
}
