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
)

func TestP15BoardResubmissionAndRevisionPinnedReviewCLI(t *testing.T) {
	var submitBody map[string]any
	var reviewBodies []map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/prj-p15/board/state":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"project_id":    "prj-p15",
				"head_seq":      9,
				"current_round": 1,
				"counts":        map[string]any{"pending_review": 1},
				"pending_review_tasks": []map[string]any{
					{
						"task_id":            "tsk-1",
						"title":              "Harden auth",
						"status":             "submitted",
						"owner_worker_id":    "wrk-1",
						"submitted_revision": "def5678",
						"latest_revision":    2,
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-p15/board/tasks/tsk-1/submit":
			_ = json.NewDecoder(r.Body).Decode(&submitBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task": map[string]any{
					"task_id":         "tsk-1",
					"title":           "Harden auth",
					"status":          "submitted",
					"latest_revision": 2,
					"submitted_by":    "wrk-1",
					"commit":          submitBody["commit"],
				},
				"event": map[string]any{"seq": 10, "type": "task.submitted"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-p15/board/tasks/tsk-1/review":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			reviewBodies = append(reviewBodies, body)
			status := "approved"
			approvedRev := 0
			if body["decision"] == "approved" {
				approvedRev = 2
			} else if body["decision"] == "rejected" {
				status = "rejected"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task": map[string]any{
					"task_id":           "tsk-1",
					"title":             "Harden auth",
					"status":            status,
					"latest_revision":   2,
					"approved_revision": approvedRev,
				},
				"event": map[string]any{"seq": 11, "type": "task." + status},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	env := map[string]string{
		"EXORIG_BOARD_TOKEN":   "exb_p15_tok",
		"EXORIG_BOARD_API_URL": srv.URL,
		"EXORIG_PROJECT_ID":    "prj-p15",
	}
	var out, errOut bytes.Buffer
	deps := Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: filepath.Join(t.TempDir(), "missing-session.json"),
		HTTPClient:  srv.Client(),
		Getenv:      func(k string) string { return env[k] },
	}

	// 1. `board state` shows rev #2
	if err := Execute(context.Background(), []string{"board", "state"}, deps); err != nil {
		t.Fatalf("board state failed: %v", err)
	}
	if !strings.Contains(out.String(), "rev #2") {
		t.Fatalf("expected rev #2 in board state output, got:\n%s", out.String())
	}

	// 2. `board submit` (alias) / `board task submit` WITHOUT --lease succeeds for resubmission and prints revision #2
	out.Reset()
	if err := Execute(context.Background(), []string{
		"board", "submit", "tsk-1", "--summary", "Fixed lint & re-ran suite", "--commit", "def5678",
	}, deps); err != nil {
		t.Fatalf("board submit without --lease failed: %v", err)
	}
	if _, hasLease := submitBody["lease_token"]; hasLease {
		t.Fatalf("expected lease_token omitted when not supplied, got %#v", submitBody)
	}
	if !strings.Contains(out.String(), "revision #2") {
		t.Fatalf("expected revision #2 in submit output, got:\n%s", out.String())
	}

	// 3. `board review` with --revision 2 --commit def5678 pins approval & prints approved revision #2
	out.Reset()
	if err := Execute(context.Background(), []string{
		"board", "review", "tsk-1", "--decision", "approved", "--revision", "2", "--commit", "def5678",
	}, deps); err != nil {
		t.Fatalf("board review --revision failed: %v", err)
	}
	if reviewBodies[0]["revision"] != float64(2) || reviewBodies[0]["commit"] != "def5678" {
		t.Fatalf("expected revision=2 and commit=def5678 in review payload, got %#v", reviewBodies[0])
	}
	if !strings.Contains(out.String(), "approved revision #2") {
		t.Fatalf("expected approved revision #2 in review output, got:\n%s", out.String())
	}

	// 4. `board task review --decision rejected --no-reopen` sends reopen=false
	out.Reset()
	if err := Execute(context.Background(), []string{
		"board", "task", "review", "tsk-1", "--decision", "rejected", "--no-reopen", "--note", "Add edge test",
	}, deps); err != nil {
		t.Fatalf("board task review --no-reopen failed: %v", err)
	}
	if reviewBodies[1]["reopen"] != false {
		t.Fatalf("expected reopen=false when --no-reopen passed, got %#v", reviewBodies[1])
	}
}
