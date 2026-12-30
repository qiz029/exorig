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

func TestP27SafeWorkerDeleteUnpushedGuardAndForceCleanupCLI(t *testing.T) {
	var forceQueries []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete && r.URL.Path == "/api/v1/workers/wrk-p27" {
			fq := r.URL.Query().Get("force")
			forceQueries = append(forceQueries, fq)
			if fq != "true" {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error":   "unpushed_commits_present",
					"message": "Worker has 2 unpushed commits",
					"details": map[string]any{
						"worker_id": "wrk-p27",
						"branch":    "feat/p27-work",
						"count":     2,
						"commits": []map[string]any{
							{"hash": "aaa11112222", "short_hash": "aaa1111", "subject": "feat: add parser"},
							{"hash": "bbb33334444", "short_hash": "bbb3333", "subject": "test: cover edge case"},
						},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":             "deleted",
				"worker_id":          "wrk-p27",
				"force":              true,
				"cleanup_verified":   true,
				"instance_state":     "terminated",
				"checked_volume_ids": []string{"vol-111"},
				"deleted_volume_ids": []string{"vol-111"},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-p27",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-p27",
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

	// 1. Delete without --force hits 409 unpushed_commits_present and prints commits + guidance
	err := Execute(context.Background(), []string{"worker", "delete", "wrk-p27"}, deps)
	if err == nil {
		t.Fatalf("expected error on 409 unpushed_commits_present")
	}
	errText := errOut.String()
	if !strings.Contains(errText, "aaa1111  feat: add parser") ||
		!strings.Contains(errText, "bbb3333  test: cover edge case") ||
		!strings.Contains(errText, "exorig worker push wrk-p27") ||
		!strings.Contains(errText, "exorig worker delete wrk-p27 --force") {
		t.Fatalf("expected unpushed commit listing and guidance on stderr, got:\n%s", errText)
	}

	// 2. Delete with --force sends ?force=true and prints verified cleanup confirmation
	out.Reset()
	errOut.Reset()
	if err := Execute(context.Background(), []string{"worker", "delete", "wrk-p27", "--force"}, deps); err != nil {
		t.Fatalf("worker delete --force failed: %v", err)
	}
	if !strings.Contains(out.String(), "instance terminated, EBS volumes verified removed") ||
		!strings.Contains(out.String(), "vol-111") {
		t.Fatalf("expected verified cleanup confirmation, got:\n%s", out.String())
	}

	// 3. Shorthand -f with --json returns rich DestroyWorkerResult
	out.Reset()
	errOut.Reset()
	if err := Execute(context.Background(), []string{"worker", "delete", "wrk-p27", "-f", "--json"}, deps); err != nil {
		t.Fatalf("worker delete -f --json failed: %v", err)
	}
	if !strings.Contains(out.String(), `"cleanup_verified": true`) || !strings.Contains(out.String(), `"vol-111"`) {
		t.Fatalf("expected DestroyWorkerResult JSON, got:\n%s", out.String())
	}

	if len(forceQueries) != 3 || forceQueries[0] != "" || forceQueries[1] != "true" || forceQueries[2] != "true" {
		t.Fatalf("unexpected force query sequence: %#v", forceQueries)
	}
}

func TestWorkerDeleteNonAWSProviderDoesNotClaimEBSRemoved(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":             "deleted",
			"worker_id":          "wrk-modal-1",
			"provider":           "modal",
			"cleanup_verified":   true,
			"checked_volume_ids": []string{},
			"deleted_volume_ids": []string{},
		})
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "jwt-modal-del",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-modal",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatalf("SaveSession: %v", err)
	}

	var out, errOut bytes.Buffer
	deps := Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: sessPath,
		HTTPClient:  srv.Client(),
	}
	if err := Execute(context.Background(), []string{"worker", "delete", "wrk-modal-1"}, deps); err != nil {
		t.Fatalf("worker delete modal failed: %v", err)
	}
	if strings.Contains(out.String(), "EBS") {
		t.Fatalf("non-AWS Modal worker delete must not claim EBS volumes removed, got: %q", out.String())
	}
	if !strings.Contains(out.String(), "Modal sandbox terminated") {
		t.Fatalf("expected Modal sandbox terminated confirmation, got: %q", out.String())
	}
}
