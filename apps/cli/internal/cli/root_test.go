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

	"github.com/exorig/cli/internal/api"
	"github.com/exorig/cli/internal/config"
)

func setupMockControlPlane(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/status":
			_ = json.NewEncoder(w).Encode(api.StatusResponse{
				TenantID: "tenant-alpha",
				Budget: api.BudgetSummary{
					TenantID:              "tenant-alpha",
					BillingPeriod:         "2026-12",
					BudgetUSDMonthly:      250,
					SpentUSD:              142.5,
					RunningMachines:       2,
					MaxConcurrentMachines: 6,
				},
				Workers: []api.Worker{
					{
						WorkerID: "wrk-win-01",
						Name:     "viewport-01",
						Agent:    "claude-code",
						State:    "running",
						Spec: api.MachineSpec{
							OS:      "windows",
							Compute: "gpu-l4",
							Display: "virtual-gui",
						},
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/workers":
			var req api.SpawnWorkerRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(api.Worker{
				WorkerID: "wrk-new-99",
				Name:     "wrk-new-99",
				Agent:    req.Agent,
				State:    "provisioning",
				Spec: api.MachineSpec{
					OS:      req.OS,
					Compute: req.Compute,
					Display: req.Display,
					Pricing: req.Pricing,
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/workers":
			_ = json.NewEncoder(w).Encode([]api.Worker{
				{
					WorkerID: "wrk-win-01",
					Name:     "viewport-01",
					Agent:    "claude-code",
					State:    "running",
					Spec: api.MachineSpec{
						OS:      "windows",
						Compute: "gpu-l4",
						Display: "virtual-gui",
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/workers/wrk-win-01/stop":
			_ = json.NewEncoder(w).Encode(api.Worker{
				WorkerID:    "wrk-win-01",
				State:       "stopped",
				SnapshotSeq: 15,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/workers/wrk-win-01/resume":
			var req api.ResumeWorkerRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			ag := req.Agent
			if ag == "" {
				ag = "claude-code"
			}
			_ = json.NewEncoder(w).Encode(api.Worker{
				WorkerID:    "wrk-win-01",
				Agent:       ag,
				State:       "running",
				SnapshotSeq: 15,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/workers/wrk-win-01/dcv":
			_ = json.NewEncoder(w).Encode(api.DCVStreamTicket{
				WorkerID:  "wrk-win-01",
				MachineID: "i-0abc111",
				DCVURL:    "https://dcv.exorig.local/session/wrk-win-01?token=ok",
				ExpiresAt: "30m",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/checkpoints":
			_ = json.NewEncoder(w).Encode([]api.Checkpoint{
				{
					CheckpointID: "cp-20261223-04",
					LoreRevision: "r486",
					Agent:        "antigravity",
					TestStatus:   "passed",
					Intent:       "Shadow cascade fix",
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/checkpoints/cp-20261223-04/export":
			var req api.ExportCheckpointRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(api.ExportCheckpointResult{
				CheckpointID:    "cp-20261223-04",
				Branch:          "exorig/cp-20261223-04",
				PRURL:           "https://github.com/org/repo/pull/201",
				LargeFilePolicy: req.LargeFilePolicy,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	sessPath := filepath.Join(t.TempDir(), "session.json")
	err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "jwt-test-token",
		TokenType:   "Bearer",
		ExpiresAt:   time.Now().UTC().Add(2 * time.Hour),
		TenantID:    "tenant-alpha",
		Subject:     "usr_101",
		Email:       "dev@exorig.dev",
		APIBaseURL:  srv.URL,
		AuthFlow:    "pkce-localhost",
	})
	if err != nil {
		t.Fatalf("save test session: %v", err)
	}
	return srv, sessPath
}

func TestCLIEndToEndCommands(t *testing.T) {
	srv, sessPath := setupMockControlPlane(t)
	var openedURL string

	run := func(args ...string) (string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: sessPath,
			HTTPClient:  srv.Client(),
			OpenBrowser: func(u string) error {
				openedURL = u
				return nil
			},
		})
		return out.String(), err
	}

	// whoami
	out, err := run("whoami")
	if err != nil || !strings.Contains(out, "tenant-alpha") {
		t.Fatalf("whoami failed: err=%v out=%q", err, out)
	}

	// status
	out, err = run("status")
	if err != nil || !strings.Contains(out, "$142.50 / $250.00") {
		t.Fatalf("status failed: err=%v out=%q", err, out)
	}

	// worker spawn
	out, err = run("worker", "spawn", "--agent", "claude-code", "--os", "windows", "--compute", "gpu-l4", "--display", "virtual-gui")
	if err != nil || !strings.Contains(out, "wrk-new-99") {
		t.Fatalf("worker spawn failed: err=%v out=%q", err, out)
	}

	// worker spawn invalid enum
	if _, err := run("worker", "spawn", "--agent", "invalid-agent"); err == nil {
		t.Fatal("expected error for invalid --agent enum")
	}

	// worker list
	out, err = run("worker", "list")
	if err != nil || !strings.Contains(out, "wrk-win-01") {
		t.Fatalf("worker list failed: err=%v out=%q", err, out)
	}

	// worker stop
	out, err = run("worker", "stop", "wrk-win-01")
	if err != nil || !strings.Contains(out, "state=stopped") {
		t.Fatalf("worker stop failed: err=%v out=%q", err, out)
	}

	// worker resume with cross-agent switch
	out, err = run("worker", "resume", "wrk-win-01", "--agent", "codex")
	if err != nil || !strings.Contains(out, "agent=codex") {
		t.Fatalf("worker resume failed: err=%v out=%q", err, out)
	}

	// dcv
	out, err = run("dcv", "wrk-win-01")
	if err != nil || !strings.Contains(out, "https://dcv.exorig.local/session/wrk-win-01") {
		t.Fatalf("dcv failed: err=%v out=%q", err, out)
	}
	if openedURL != "https://dcv.exorig.local/session/wrk-win-01?token=ok" {
		t.Fatalf("expected browser to open DCV URL, got %q", openedURL)
	}

	// checkpoint list
	out, err = run("checkpoint", "list")
	if err != nil || !strings.Contains(out, "cp-20261223-04") {
		t.Fatalf("checkpoint list failed: err=%v out=%q", err, out)
	}

	// checkpoint export
	out, err = run("checkpoint", "export", "cp-20261223-04", "--policy", "manifest-pointer")
	if err != nil || !strings.Contains(out, "exorig/cp-20261223-04") {
		t.Fatalf("checkpoint export failed: err=%v out=%q", err, out)
	}

	// checkpoint export invalid policy
	if _, err := run("checkpoint", "export", "cp-20261223-04", "--policy", "bad-policy"); err == nil {
		t.Fatal("expected error for invalid --policy")
	}
}
