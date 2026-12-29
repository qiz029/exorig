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

func TestP03SafePushDefaultsDryRunAndAutoPushPR(t *testing.T) {
	var pushRequests []map[string]any
	var spawnBody map[string]any
	var resumeBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-p03/push":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			pushRequests = append(pushRequests, body)
			if body["dry_run"] == true {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status":                  "dry_run",
					"dry_run":                 true,
					"target_branch":           "feat/p03-checked-out",
					"branch":                  "feat/p03-checked-out",
					"commits_to_push":         3,
					"uncommitted_files_count": 2,
					"include_dirty":           body["include_dirty"] == true,
					"create_pr":               body["create_pr"] == true,
				})
				return
			}
			resp := map[string]any{
				"status":                  "pushed",
				"branch":                  "feat/p03-checked-out",
				"target_branch":           "feat/p03-checked-out",
				"commit_sha":              "cafe1234",
				"files_changed":           2,
				"commits_to_push":         3,
				"uncommitted_files_count": 1,
				"include_dirty":           body["include_dirty"] == true,
				"create_pr":               body["create_pr"] == true,
			}
			if body["create_pr"] == true {
				resp["pr_url"] = "https://github.com/org/repo/pull/503"
				resp["pr_number"] = 503
			}
			_ = json.NewEncoder(w).Encode(resp)

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			_ = json.NewDecoder(r.Body).Decode(&spawnBody)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":              "wrk-p03",
					"name":                  "safe-pusher",
					"agentProfile":          "claude-code",
					"state":                 "running",
					"autoPushBranch":        spawnBody["auto_push_branch"],
					"autoPushCommittedOnly": spawnBody["auto_push_committed_only"],
					"autoPushCreatePr":      spawnBody["auto_push_create_pr"],
					"machineSpec":           map[string]any{"os": "linux", "compute": "cpu-small", "display": "headless"},
				},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-p03/resume":
			_ = json.NewDecoder(r.Body).Decode(&resumeBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId":              "wrk-p03",
					"name":                  "safe-pusher",
					"agentProfile":          "claude-code",
					"state":                 "running",
					"autoPushBranch":        resumeBody["auto_push_branch"],
					"autoPushCommittedOnly": resumeBody["auto_push_committed_only"],
					"autoPushCreatePr":      resumeBody["auto_push_create_pr"],
					"machineSpec":           map[string]any{"os": "linux", "compute": "cpu-small", "display": "headless"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	sessPath := filepath.Join(t.TempDir(), "session.json")
	if err := config.SaveSession(sessPath, &config.Session{
		AccessToken: "tok-p03",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-p03",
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

	// 1. Default `exorig worker push wrk-p03`: committed_only=true, include_dirty=false, create_pr=false + prints summary
	if err := Execute(context.Background(), []string{"worker", "push", "wrk-p03"}, deps); err != nil {
		t.Fatalf("default worker push failed: %v", err)
	}
	if len(pushRequests) != 1 {
		t.Fatalf("expected 1 push request, got %d", len(pushRequests))
	}
	if pushRequests[0]["committed_only"] != true || pushRequests[0]["include_dirty"] != false || pushRequests[0]["create_pr"] != false {
		t.Fatalf("expected safe push defaults, got %#v", pushRequests[0])
	}
	if !strings.Contains(out.String(), "Target branch: feat/p03-checked-out | Commits: 3 | Uncommitted files: 1 | Open PR: no") {
		t.Fatalf("expected pre-push summary line, got:\n%s", out.String())
	}

	// 2. `--dry-run` prints summary & dry-run banner without pushing
	out.Reset()
	if err := Execute(context.Background(), []string{"worker", "push", "wrk-p03", "--dry-run"}, deps); err != nil {
		t.Fatalf("worker push --dry-run failed: %v", err)
	}
	if pushRequests[1]["dry_run"] != true || pushRequests[1]["create_pr"] != false {
		t.Fatalf("expected dry_run=true, create_pr=false, got %#v", pushRequests[1])
	}
	if !strings.Contains(out.String(), "Target branch: feat/p03-checked-out | Commits: 3 | Uncommitted files: 2 | Open PR: no") ||
		!strings.Contains(out.String(), "Dry run only") {
		t.Fatalf("unexpected dry-run output:\n%s", out.String())
	}

	// 3. Migration flags `--include-dirty --pr` opt into old behavior
	out.Reset()
	if err := Execute(context.Background(), []string{"worker", "push", "wrk-p03", "--include-dirty", "--pr"}, deps); err != nil {
		t.Fatalf("worker push --include-dirty --pr failed: %v", err)
	}
	if pushRequests[2]["include_dirty"] != true || pushRequests[2]["committed_only"] != false || pushRequests[2]["create_pr"] != true {
		t.Fatalf("expected include_dirty=true, committed_only=false, create_pr=true, got %#v", pushRequests[2])
	}
	if !strings.Contains(out.String(), "Open PR: yes") || !strings.Contains(out.String(), "https://github.com/org/repo/pull/503") {
		t.Fatalf("expected Open PR: yes and PR URL, got:\n%s", out.String())
	}

	// 4. `worker spawn --auto-push-branch` defaults to committed_only=true, auto_push_create_pr=false
	out.Reset()
	if err := Execute(context.Background(), []string{
		"worker", "spawn", "--name", "safe-pusher", "--auto-push-branch", "exorig/p03", "--no-wait",
	}, deps); err != nil {
		t.Fatalf("worker spawn failed: %v", err)
	}
	if spawnBody["auto_push_committed_only"] != true || spawnBody["auto_push_create_pr"] != false {
		t.Fatalf("expected spawn auto-push safe defaults (committed_only=true, create_pr=false), got %#v", spawnBody)
	}

	// 5. `worker resume --auto-push-branch --auto-push-pr` opts into auto_push_create_pr=true
	out.Reset()
	if err := Execute(context.Background(), []string{
		"worker", "resume", "wrk-p03", "--auto-push-branch", "exorig/p03", "--auto-push-pr", "--no-wait",
	}, deps); err != nil {
		t.Fatalf("worker resume failed: %v", err)
	}
	if resumeBody["auto_push_committed_only"] != true || resumeBody["auto_push_create_pr"] != true {
		t.Fatalf("expected resume auto_push_committed_only=true and auto_push_create_pr=true, got %#v", resumeBody)
	}
}
