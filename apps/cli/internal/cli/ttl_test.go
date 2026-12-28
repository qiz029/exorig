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

func TestCLIWave301WorkerTTLAndExtendAndInspectDeadline(t *testing.T) {
	var seenWorkerAuth string
	var extendPayload map[string]any
	futureDeadline := time.Now().UTC().Add(45 * time.Minute).Format(time.RFC3339)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-ttl-1/ttl":
			seenWorkerAuth = r.Header.Get("Authorization")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id":         "wrk-ttl-1",
				"deadline_at":       futureDeadline,
				"ttl_max_minutes":   240,
				"ttl_idle_minutes":  20,
				"remaining_seconds": 720,
				"remaining_minutes": 12,
				"warning_sent":      true,
				"active_task_leases": []map[string]any{
					{
						"task_id":           "tsk-99",
						"title":             "Finish integration suite",
						"round":             2,
						"lease_expires_at":  futureDeadline,
						"remaining_seconds": 480,
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-ttl-1/extend":
			_ = json.NewDecoder(r.Body).Decode(&extendPayload)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id":         "wrk-ttl-1",
				"deadline_at":       futureDeadline,
				"ttl_max_minutes":   360,
				"ttl_idle_minutes":  20,
				"remaining_seconds": 7920,
				"remaining_minutes": 132,
				"warning_sent":      false,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-ttl-1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"workerId":         "wrk-ttl-1",
				"name":             "ttl-agent",
				"agentProfile":     "claude-code",
				"state":            "running",
				"deadlineAt":       futureDeadline,
				"ttlWarningSentAt": "2026-12-27T22:15:00Z",
				"machineSpec":      map[string]any{"os": "linux", "compute": "cpu-large", "display": "headless", "pricing": "on-demand"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers":
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{
					"workerId":     "wrk-ttl-1",
					"name":         "ttl-agent",
					"agentProfile": "claude-code",
					"state":        "running",
					"deadlineAt":   futureDeadline,
					"machineSpec":  map[string]any{"os": "linux", "compute": "cpu-large", "display": "headless", "pricing": "on-demand"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. Inside cloud worker (NO session.json): `exorig worker ttl` defaults worker_id to EXORIG_WORKER_ID + EXORIG_BOARD_TOKEN!
	missingSession := filepath.Join(t.TempDir(), "none.json")
	var out, errOut bytes.Buffer
	err := Execute(context.Background(), []string{"worker", "ttl"}, Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: missingSession,
		HTTPClient:  srv.Client(),
		Getenv: func(k string) string {
			switch k {
			case "EXORIG_BOARD_TOKEN":
				return "exb_worker_ttl_tok"
			case "EXORIG_BOARD_API_URL":
				return srv.URL
			case "EXORIG_WORKER_ID":
				return "wrk-ttl-1"
			default:
				return ""
			}
		},
	})
	if err != nil {
		t.Fatalf("worker ttl inside worker failed: %v", err)
	}
	if seenWorkerAuth != "Bearer exb_worker_ttl_tok" {
		t.Fatalf("expected EXORIG_BOARD_TOKEN auth, got %q", seenWorkerAuth)
	}
	ttlText := out.String()
	for _, want := range []string{"Sandbox wrk-ttl-1", "Remaining: 12m", "WARNING: <=15m remaining", "Active Task Leases (1)", "tsk-99", "Finish integration suite", "480s"} {
		if !strings.Contains(ttlText, want) {
			t.Fatalf("worker ttl output missing %q:\n%s", want, ttlText)
		}
	}

	// 2. Operator commands: `worker extend`, `worker inspect`, `worker list`
	ownerSession := filepath.Join(t.TempDir(), "owner.json")
	if err := config.SaveSession(ownerSession, &config.Session{
		AccessToken: "tok-owner-301",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-301",
		Email:       "owner@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}
	runOwner := func(args ...string) (string, error) {
		var o, e bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:         &o,
			ErrOut:      &e,
			SessionPath: ownerSession,
			HTTPClient:  srv.Client(),
			Getenv:      func(string) string { return "" },
		})
		return o.String(), err
	}

	extOut, err := runOwner("worker", "extend", "wrk-ttl-1", "--add-minutes", "120")
	if err != nil || extendPayload["add_minutes"] != float64(120) || !strings.Contains(extOut, "Extended worker wrk-ttl-1") {
		t.Fatalf("worker extend failed: err=%v payload=%+v out=%s", err, extendPayload, extOut)
	}

	inspOut, err := runOwner("worker", "inspect", "wrk-ttl-1")
	if err != nil || !strings.Contains(inspOut, "Deadline:") || !strings.Contains(inspOut, "[15m warning sent]") {
		t.Fatalf("worker inspect deadline output failed: err=%v out=%s", err, inspOut)
	}

	listOut, err := runOwner("worker", "list")
	if err != nil || !strings.Contains(listOut, "TTL_LEFT") {
		t.Fatalf("worker list TTL_LEFT column missing: err=%v out=%s", err, listOut)
	}
}
