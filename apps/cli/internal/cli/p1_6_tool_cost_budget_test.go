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

func TestP16ConnectorPricingAndBoardSpendBreakdownCLI(t *testing.T) {
	var createBody map[string]any
	var updateBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/connectors":
			_ = json.NewDecoder(r.Body).Decode(&createBody)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"connector": map[string]any{
					"name":               createBody["name"],
					"template":           createBody["template"],
					"default_host":       "queue.fal.run",
					"allowed_hosts":      []string{"queue.fal.run"},
					"enabled":            true,
					"cost_per_call_usd":  createBody["cost_per_call_usd"],
					"endpoint_costs_usd": createBody["endpoint_costs_usd"],
					"secret_hint":        "••••1234",
				},
			})
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/connectors/fal":
			_ = json.NewDecoder(r.Body).Decode(&updateBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"connector": map[string]any{
					"name":               "fal",
					"template":           "fal",
					"default_host":       "queue.fal.run",
					"allowed_hosts":      []string{"queue.fal.run"},
					"enabled":            true,
					"cost_per_call_usd":  updateBody["cost_per_call_usd"],
					"endpoint_costs_usd": updateBody["endpoint_costs_usd"],
					"secret_hint":        "••••1234",
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/connectors":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"connectors": []map[string]any{
					{
						"name":              "fal",
						"template":          "fal",
						"default_host":      "queue.fal.run",
						"enabled":           true,
						"cost_per_call_usd": 0.04,
						"rate_limit_rpm":    60,
						"daily_call_limit":  1000,
						"calls_today":       3,
						"secret_hint":       "••••1234",
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tools":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tools": []map[string]any{
					{
						"name":              "fal",
						"template":          "fal",
						"default_host":      "queue.fal.run",
						"allowed_hosts":     []string{"queue.fal.run"},
						"cost_per_call_usd": 0.04,
						"rate_limit_rpm":    60,
						"daily_call_limit":  1000,
						"calls_today":       3,
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/tools/fal/guide":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"name":               "fal",
				"template":           "fal",
				"default_host":       "queue.fal.run",
				"allowed_hosts":      []string{"queue.fal.run"},
				"cost_per_call_usd":  0.04,
				"endpoint_costs_usd": map[string]float64{"/fal-ai/flux/pro": 0.12},
				"usage_guide":        "Use exorig tool run fal ...",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/prj-p16/board/state":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"project_id":    "prj-p16",
				"head_seq":      4,
				"current_round": 2,
				"round_state": map[string]any{
					"round":             2,
					"paused":            false,
					"budget_usd":        10.0,
					"spent_usd":         4.75,
					"machine_spent_usd": 3.50,
					"tool_spent_usd":    1.25,
					"total_spent_usd":   4.75,
				},
				"counts": map[string]any{"open": 0, "in_progress": 1},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-p16",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-p16",
		Email:       "owner@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}

	var out, errOut bytes.Buffer
	deps := Dependencies{
		In:          strings.NewReader("fal-secret-key\n"),
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: sessPath,
		HTTPClient:  srv.Client(),
	}

	// 1. `connector create` with --cost-per-call and repeatable --endpoint-cost
	if err := Execute(context.Background(), []string{
		"connector", "create", "fal",
		"--template", "fal",
		"--secret-stdin",
		"--cost-per-call", "0.04",
		"--endpoint-cost", "/fal-ai/flux/schnell=0.03",
		"--endpoint-cost", "POST /fal-ai/flux/pro=0.12",
	}, deps); err != nil {
		t.Fatalf("connector create with costs failed: %v", err)
	}
	if createBody["cost_per_call_usd"] != 0.04 {
		t.Fatalf("expected cost_per_call_usd=0.04, got %#v", createBody["cost_per_call_usd"])
	}
	ec, _ := createBody["endpoint_costs_usd"].(map[string]any)
	if ec["/fal-ai/flux/schnell"] != 0.03 || ec["POST /fal-ai/flux/pro"] != 0.12 {
		t.Fatalf("unexpected endpoint_costs_usd: %#v", ec)
	}

	// 2. `connector update` with --cost-per-call and --endpoint-cost
	out.Reset()
	if err := Execute(context.Background(), []string{
		"connector", "update", "fal",
		"--cost-per-call", "0.05",
		"--endpoint-cost", "/fal-ai/flux/pro=0.15",
	}, deps); err != nil {
		t.Fatalf("connector update with costs failed: %v", err)
	}
	if updateBody["cost_per_call_usd"] != 0.05 {
		t.Fatalf("expected updated cost_per_call_usd=0.05, got %#v", updateBody["cost_per_call_usd"])
	}

	// 3. `connector list`, `tool list`, `tool guide` show cost/call
	out.Reset()
	if err := Execute(context.Background(), []string{"connector", "list"}, deps); err != nil {
		t.Fatalf("connector list failed: %v", err)
	}
	if !strings.Contains(out.String(), "$0.0400/call") {
		t.Fatalf("expected $0.0400/call in connector list, got:\n%s", out.String())
	}

	out.Reset()
	if err := Execute(context.Background(), []string{"tool", "list"}, deps); err != nil {
		t.Fatalf("tool list failed: %v", err)
	}
	if !strings.Contains(out.String(), "$0.0400/call") {
		t.Fatalf("expected $0.0400/call in tool list, got:\n%s", out.String())
	}

	out.Reset()
	if err := Execute(context.Background(), []string{"tool", "guide", "fal"}, deps); err != nil {
		t.Fatalf("tool guide failed: %v", err)
	}
	if !strings.Contains(out.String(), "$0.0400/call") || !strings.Contains(out.String(), "/fal-ai/flux/pro=$0.1200") {
		t.Fatalf("expected cost & endpoint override in tool guide, got:\n%s", out.String())
	}

	// 4. `board state` shows Machine | Tools | Total / Cap
	out.Reset()
	if err := Execute(context.Background(), []string{"board", "state", "--project", "prj-p16"}, deps); err != nil {
		t.Fatalf("board state failed: %v", err)
	}
	if !strings.Contains(out.String(), "Machine: $3.50 | Tools: $1.25 | Total: $4.75 / $10.00") {
		t.Fatalf("expected Machine | Tools | Total / Cap in board state, got:\n%s", out.String())
	}
}
