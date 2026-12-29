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

func TestWorkerSpawnRoleAndDisplay(t *testing.T) {
	var capturedBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			_ = json.NewDecoder(r.Body).Decode(&capturedBody)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":     "wrk-foreman-1",
					"name":         "lead-foreman",
					"agentProfile": "claude-code",
					"role":         "foreman",
					"state":        "running",
					"machineSpec": map[string]any{
						"os":      "linux",
						"compute": "cpu-small",
						"display": "headless",
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"workers": []map[string]any{
					{
						"workerId":     "wrk-foreman-1",
						"name":         "lead-foreman",
						"agentProfile": "claude-code",
						"role":         "foreman",
						"state":        "running",
						"machineSpec":  map[string]any{"os": "linux", "compute": "cpu-small", "display": "headless"},
					},
					{
						"workerId":     "wrk-worker-2",
						"name":         "code-worker",
						"agentProfile": "codex",
						"role":         "worker",
						"state":        "running",
						"machineSpec":  map[string]any{"os": "linux", "compute": "cpu-large", "display": "headless"},
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-foreman-1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":     "wrk-foreman-1",
					"name":         "lead-foreman",
					"agentProfile": "claude-code",
					"role":         "foreman",
					"state":        "running",
					"machineSpec":  map[string]any{"os": "linux", "compute": "cpu-small", "display": "headless"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-owner-foreman",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-1",
		Email:       "owner@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}
	var out, errOut bytes.Buffer
	deps := Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: sessPath,
		HTTPClient:  srv.Client(),
	}

	// Reject invalid role
	if err := Execute(context.Background(), []string{"worker", "spawn", "--role", "admin"}, deps); err == nil {
		t.Fatalf("expected error for invalid --role admin")
	}

	// Spawn foreman role
	out.Reset()
	if err := Execute(context.Background(), []string{
		"worker", "spawn", "--project", "prj-1", "--name", "lead-foreman", "--role", "foreman", "--no-wait",
	}, deps); err != nil {
		t.Fatalf("worker spawn --role foreman failed: %v", err)
	}
	if capturedBody["role"] != "foreman" {
		t.Fatalf("expected role=foreman in spawn payload, got %#v", capturedBody["role"])
	}
	if !strings.Contains(out.String(), "role=foreman") {
		t.Fatalf("expected role=foreman in spawn output, got %q", out.String())
	}

	// List displays ROLE column with foreman and worker
	out.Reset()
	if err := Execute(context.Background(), []string{"worker", "list"}, deps); err != nil {
		t.Fatalf("worker list failed: %v", err)
	}
	listOut := out.String()
	if !strings.Contains(listOut, "ROLE") || !strings.Contains(listOut, "foreman") || !strings.Contains(listOut, "worker") {
		t.Fatalf("expected ROLE column with foreman and worker, got:\n%s", listOut)
	}

	// Inspect displays Role: foreman
	out.Reset()
	if err := Execute(context.Background(), []string{"worker", "inspect", "wrk-foreman-1"}, deps); err != nil {
		t.Fatalf("worker inspect failed: %v", err)
	}
	if !strings.Contains(out.String(), "Role:        foreman") {
		t.Fatalf("expected Role: foreman in inspect output, got:\n%s", out.String())
	}
}

func TestCloudForemanBoardTokenFallbackZeroLogin(t *testing.T) {
	var requests []string
	var lastAuth string
	var spawnProjectID string
	var listProjectQuery string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastAuth = r.Header.Get("Authorization")
		requests = append(requests, r.Method+" "+r.URL.Path)
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers":
			listProjectQuery = r.URL.Query().Get("project_id")
			_ = json.NewEncoder(w).Encode(map[string]any{"workers": []api.Worker{}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			spawnProjectID, _ = body["project_id"].(string)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId": "wrk-child-1", "name": "child-1", "role": "worker",
					"agentProfile": "claude-code", "state": "running",
					"machineSpec": map[string]any{"os": "linux", "compute": "cpu-small", "display": "headless"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-child-1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId": "wrk-child-1", "name": "child-1", "role": "worker",
					"agentProfile": "claude-code", "state": "running",
					"machineSpec": map[string]any{"os": "linux", "compute": "cpu-small", "display": "headless"},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-child-1/prompt":
			_ = json.NewEncoder(w).Encode(map[string]any{"worker_id": "wrk-child-1", "stop_reason": "end_turn", "output": "ok"})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-child-1/steer":
			_ = json.NewEncoder(w).Encode(map[string]any{"worker_id": "wrk-child-1", "steered": true})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-child-1/interrupt":
			_ = json.NewEncoder(w).Encode(map[string]any{"worker_id": "wrk-child-1", "interrupted": true})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-child-1/queue":
			_ = json.NewEncoder(w).Encode(map[string]any{"worker_id": "wrk-child-1", "queued": 1, "queue": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-child-1/sync":
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "worker_id": "wrk-child-1", "status": "synced"})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-child-1/extend":
			_ = json.NewEncoder(w).Encode(map[string]any{"worker_id": "wrk-child-1", "remaining_minutes": 180})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-child-1/stop":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{"workerId": "wrk-child-1", "state": "stopped"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-child-1/resume":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{"workerId": "wrk-child-1", "state": "running"},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/workers/wrk-child-1":
			_ = json.NewEncoder(w).Encode(map[string]any{"deleted": true, "worker_id": "wrk-child-1"})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-child-1/wait":
			_ = json.NewEncoder(w).Encode(map[string]any{"worker_id": "wrk-child-1", "state": "running", "completed": true})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// Missing session file simulates a fresh Cloud Foreman container with ZERO manual login.
	missingSession := filepath.Join(t.TempDir(), "nonexistent-session.json")
	env := map[string]string{
		"EXORIG_BOARD_TOKEN":   "exb_foreman_secret_token",
		"EXORIG_BOARD_API_URL": srv.URL,
		"EXORIG_PROJECT_ID":    "prj-foreman-99",
	}
	var out, errOut bytes.Buffer
	deps := Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: missingSession,
		HTTPClient:  srv.Client(),
		Getenv:      func(k string) string { return env[k] },
	}

	cmds := [][]string{
		{"worker", "list"},
		{"worker", "spawn", "--name", "child-1", "--no-wait"},
		{"worker", "inspect", "wrk-child-1"},
		{"worker", "prompt", "wrk-child-1", "Run tests"},
		{"worker", "steer", "wrk-child-1", "Focus on auth"},
		{"worker", "interrupt", "wrk-child-1"},
		{"worker", "queue", "add", "wrk-child-1", "--prompt", "Push branch"},
		{"worker", "sync", "wrk-child-1"},
		{"worker", "extend", "wrk-child-1", "--add-minutes", "60"},
		{"worker", "wait", "wrk-child-1", "--timeout", "10s"},
		{"worker", "stop", "wrk-child-1"},
		{"worker", "resume", "wrk-child-1", "--no-wait"},
		{"worker", "delete", "wrk-child-1"},
	}

	for _, cmd := range cmds {
		out.Reset()
		errOut.Reset()
		if err := Execute(context.Background(), cmd, deps); err != nil {
			t.Fatalf("command %v failed under EXORIG_BOARD_TOKEN fallback: %v (stderr=%s)", cmd, err, errOut.String())
		}
	}

	if lastAuth != "Bearer exb_foreman_secret_token" {
		t.Fatalf("expected Authorization Bearer exb_foreman_secret_token, got %q", lastAuth)
	}
	if listProjectQuery != "prj-foreman-99" {
		t.Fatalf("expected worker list to auto-scope to EXORIG_PROJECT_ID=prj-foreman-99, got %q", listProjectQuery)
	}
	if spawnProjectID != "prj-foreman-99" {
		t.Fatalf("expected worker spawn to auto-scope to EXORIG_PROJECT_ID=prj-foreman-99, got %q", spawnProjectID)
	}
	if len(requests) < len(cmds) {
		t.Fatalf("expected at least %d requests, got %d", len(cmds), len(requests))
	}
}
