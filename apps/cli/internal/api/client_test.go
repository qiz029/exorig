package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestClientAuthHeadersAndEndpoints(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok-123" {
			http.Error(w, "missing bearer", http.StatusUnauthorized)
			return
		}
		if r.Header.Get("X-Tenant-Id") != "tenant-alpha" {
			http.Error(w, "missing tenant", http.StatusForbidden)
			return
		}

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/workers":
			_ = json.NewEncoder(w).Encode([]Worker{
				{WorkerID: "wrk-1", Name: "render-01", Agent: "claude-code", State: "running"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/workers/wrk-1/dcv":
			_ = json.NewEncoder(w).Encode(DCVStreamTicket{
				WorkerID:  "wrk-1",
				MachineID: "i-abc123",
				DCVURL:    "https://dcv.exorig.local/session/wrk-1",
				ExpiresAt: "30m",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/checkpoints/cp-1/export":
			var req ExportCheckpointRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(ExportCheckpointResult{
				CheckpointID:    "cp-1",
				Branch:          "exorig/cp-1",
				PRURL:           "https://github.com/org/repo/pull/42",
				LargeFilePolicy: req.LargeFilePolicy,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient(srv.URL, "tok-123", "tenant-alpha")
	c.HTTPClient = srv.Client()

	workers, err := c.ListWorkers(context.Background())
	if err != nil {
		t.Fatalf("ListWorkers failed: %v", err)
	}
	if len(workers) != 1 || workers[0].WorkerID != "wrk-1" {
		t.Fatalf("unexpected workers: %+v", workers)
	}

	ticket, err := c.GetDCVTicket(context.Background(), "wrk-1", 30)
	if err != nil {
		t.Fatalf("GetDCVTicket failed: %v", err)
	}
	if ticket.DCVURL != "https://dcv.exorig.local/session/wrk-1" {
		t.Fatalf("unexpected DCV URL: %s", ticket.DCVURL)
	}

	exp, err := c.ExportCheckpoint(context.Background(), "cp-1", ExportCheckpointRequest{
		LargeFilePolicy: "manifest-pointer",
	})
	if err != nil {
		t.Fatalf("ExportCheckpoint failed: %v", err)
	}
	if exp.Branch != "exorig/cp-1" || exp.LargeFilePolicy != "manifest-pointer" {
		t.Fatalf("unexpected export result: %+v", exp)
	}
}
