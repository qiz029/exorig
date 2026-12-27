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

func TestCLIWave28BoardWorkerAutoAuthTasksRoundsWaitWatchAndAccountOverview(t *testing.T) {
	var seenAuthHeaders []string
	var lastTaskCreate map[string]any
	var lastClaim map[string]any
	var lastRenew map[string]any
	var lastRelease map[string]any
	var lastSubmit map[string]any
	var lastReview map[string]any
	var lastRound map[string]any
	var lastPost map[string]any
	var lastLockAcquire map[string]any
	var lastLockRelease map[string]any
	var lastSpawn map[string]any
	waitCalls := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuthHeaders = append(seenAuthHeaders, r.Header.Get("Authorization"))
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/prj-board/board/state":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"project_id":    "prj-board",
				"head_seq":      7,
				"current_round": 2,
				"round_state":   map[string]any{"round": 2, "paused": false, "budget_usd": 50.0, "spent_usd": 4.25},
				"counts":        map[string]any{"open": 1, "in_progress": 1, "pending_review": 0, "approved": 2, "rejected": 0, "cancelled": 0},
				"open_tasks": []map[string]any{
					{"task_id": "tsk-001", "status": "open", "title": "Implement parser"},
				},
				"in_progress_tasks": []map[string]any{
					{"task_id": "tsk-002", "status": "claimed", "owner_worker_id": "wrk-1", "lease_expires_at": "2026-12-27T15:00:00Z", "base_revision": "rev-10", "title": "Write tests"},
				},
				"pending_review_tasks": []map[string]any{},
				"active_locks": []map[string]any{
					{"path": "assets/scene.bin", "owner_worker_id": "wrk-1", "task_id": "tsk-002", "lease_expires_at": "2026-12-27T15:00:00Z"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/prj-board/board/events":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"head_seq": 7,
				"has_more": false,
				"events": []map[string]any{
					{"seq": 6, "timestamp": "2026-12-27T14:20:00Z", "type": "note", "actor_id": "wrk-1", "actor_role": "worker", "message": "Parser ready"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/prj-board/board/wait":
			waitCalls++
			if waitCalls == 1 {
				_ = json.NewEncoder(w).Encode(map[string]any{"events": []any{}, "head_seq": 7, "timed_out": true})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"head_seq":  8,
				"timed_out": false,
				"events": []map[string]any{
					{"seq": 8, "timestamp": "2026-12-27T14:21:00Z", "type": "task.submitted", "actor_id": "wrk-1", "actor_role": "worker", "task_id": "tsk-001", "summary": "Submitted parser"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/prj-board/board/stream":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte(": ping\n\n"))
			_, _ = w.Write([]byte("event: task.approved\ndata: {\"seq\":9,\"timestamp\":\"2026-12-27T14:22:00Z\",\"type\":\"task.approved\",\"actor_id\":\"usr-1\",\"actor_role\":\"owner\",\"task_id\":\"tsk-001\",\"message\":\"LGTM\"}\n\n"))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-board/board/events":
			_ = json.NewDecoder(r.Body).Decode(&lastPost)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"head_seq": 10,
				"event":    map[string]any{"seq": 10, "timestamp": "2026-12-27T14:23:00Z", "type": lastPost["type"], "actor_id": "wrk-1", "actor_role": "worker", "corrects_seq": lastPost["corrects_seq"], "message": lastPost["message"]},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-board/board/tasks":
			_ = json.NewDecoder(r.Body).Decode(&lastTaskCreate)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task":  map[string]any{"task_id": "tsk-003", "title": lastTaskCreate["title"], "status": "open"},
				"event": map[string]any{"seq": 11, "type": "task.created"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-board/board/tasks/tsk-003/claim":
			_ = json.NewDecoder(r.Body).Decode(&lastClaim)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task":             map[string]any{"task_id": "tsk-003", "status": "claimed"},
				"lease_token":      "lease-abc-123",
				"lease_expires_at": "2026-12-27T14:40:00Z",
				"event":            map[string]any{"seq": 12, "type": "task.claimed"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-board/board/tasks/tsk-003/renew":
			_ = json.NewDecoder(r.Body).Decode(&lastRenew)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task":             map[string]any{"task_id": "tsk-003", "status": "claimed"},
				"lease_token":      "lease-abc-123",
				"lease_expires_at": "2026-12-27T14:55:00Z",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-board/board/tasks/tsk-003/release":
			_ = json.NewDecoder(r.Body).Decode(&lastRelease)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task":  map[string]any{"task_id": "tsk-003", "status": "open"},
				"event": map[string]any{"seq": 13, "type": "task.released"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-board/board/tasks/tsk-003/submit":
			_ = json.NewDecoder(r.Body).Decode(&lastSubmit)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task":  map[string]any{"task_id": "tsk-003", "status": "submitted"},
				"event": map[string]any{"seq": 14, "type": "task.submitted"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-board/board/tasks/tsk-003/review":
			_ = json.NewDecoder(r.Body).Decode(&lastReview)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task":  map[string]any{"task_id": "tsk-003", "status": "approved"},
				"event": map[string]any{"seq": 15, "type": "task.approved"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-board/board/rounds":
			_ = json.NewDecoder(r.Body).Decode(&lastRound)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"round_state": map[string]any{"round": 3, "paused": false, "budget_usd": 75.0},
				"event":       map[string]any{"seq": 16, "type": "round.budget_set"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-board/board/locks/acquire":
			_ = json.NewDecoder(r.Body).Decode(&lastLockAcquire)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"acquired_locks": []map[string]any{
					{"path": "assets/scene.bin", "owner_worker_id": "wrk-1", "task_id": "tsk-003", "lease_expires_at": "2026-12-27T15:10:00Z"},
				},
				"lease_expires_at": "2026-12-27T15:10:00Z",
				"event":            map[string]any{"seq": 17, "type": "lock.acquired"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-board/board/locks/release":
			_ = json.NewDecoder(r.Body).Decode(&lastLockRelease)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"released_paths": []string{"assets/scene.bin"},
				"released_count": 1,
				"event":          map[string]any{"seq": 18, "type": "lock.released"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/account/overview":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tenant_id":               "tenant-w28",
				"max_concurrent_machines": 100,
				"running_machines":        2,
				"budget_usd_monthly":      500.0,
				"spent_usd_monthly":       22.5,
				"hard_stop_triggered":     false,
				"projects": []map[string]any{
					{
						"project_id":           "prj-board",
						"name":                 "Core Engine",
						"current_round":        2,
						"paused":               false,
						"round_budget_usd":     50.0,
						"round_spent_usd":      4.25,
						"running_workers":      2,
						"open_tasks":           1,
						"in_progress_tasks":    1,
						"pending_review_tasks": 0,
						"head_seq":             16,
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			_ = json.NewDecoder(r.Body).Decode(&lastSpawn)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{"workerId": "wrk-r2", "agentProfile": "claude-code", "state": "running", "round": lastSpawn["round"]},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. Inside a cloud worker with NO session.json: EXORIG_BOARD_TOKEN + EXORIG_BOARD_API_URL + EXORIG_PROJECT_ID auto-auth!
	missingSession := filepath.Join(t.TempDir(), "nonexistent-session.json")
	workerEnv := func(k string) string {
		switch k {
		case "EXORIG_BOARD_TOKEN":
			return "exb_worker_scoped_token_1234"
		case "EXORIG_BOARD_API_URL":
			return srv.URL
		case "EXORIG_PROJECT_ID":
			return "prj-board"
		default:
			return ""
		}
	}
	runWorkerEnv := func(args ...string) (string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: missingSession,
			HTTPClient:  srv.Client(),
			Getenv:      workerEnv,
		})
		return out.String(), err
	}

	stateOut, err := runWorkerEnv("board", "state")
	if err != nil || !strings.Contains(stateOut, "Board prj-board") || !strings.Contains(stateOut, "tsk-001") || !strings.Contains(stateOut, "assets/scene.bin") {
		t.Fatalf("board state with worker auto-auth failed: err=%v out=%s", err, stateOut)
	}
	if len(seenAuthHeaders) == 0 || seenAuthHeaders[0] != "Bearer exb_worker_scoped_token_1234" {
		t.Fatalf("expected EXORIG_BOARD_TOKEN bearer auth, got %v", seenAuthHeaders)
	}

	readOut, err := runWorkerEnv("board", "read", "--since", "5")
	if err != nil || !strings.Contains(readOut, "#6") || !strings.Contains(readOut, "Parser ready") {
		t.Fatalf("board read failed: err=%v out=%s", err, readOut)
	}

	waitOut, err := runWorkerEnv("board", "wait", "--since", "7", "--timeout", "2m")
	if err != nil || waitCalls != 2 || !strings.Contains(waitOut, "Submitted parser") {
		t.Fatalf("board wait failed: err=%v calls=%d out=%s", err, waitCalls, waitOut)
	}

	watchOut, err := runWorkerEnv("board", "watch", "--since", "8")
	if err != nil || !strings.Contains(watchOut, "#9") || !strings.Contains(watchOut, "LGTM") {
		t.Fatalf("board watch failed: err=%v out=%s", err, watchOut)
	}

	postOut, err := runWorkerEnv("board", "post", "--message", "Corrected note", "--corrects", "6", "--task", "tsk-001", "--artifact", "https://s3.example/a.png", "--key", "k-post")
	if err != nil || lastPost["type"] != "event.corrected" || lastPost["corrects_seq"] != float64(6) || !strings.Contains(postOut, "Corrected note") {
		t.Fatalf("board post failed: err=%v body=%+v out=%s", err, lastPost, postOut)
	}

	claimOut, err := runWorkerEnv("board", "task", "claim", "tsk-003", "--ttl", "900", "--lock", "assets/scene.bin", "--key", "k-claim")
	if err != nil || lastClaim["lease_ttl_sec"] != float64(900) || !strings.Contains(claimOut, "lease-abc-123") {
		t.Fatalf("board task claim failed: err=%v body=%+v out=%s", err, lastClaim, claimOut)
	}
	if locks, ok := lastClaim["lock_paths"].([]any); !ok || len(locks) != 1 || locks[0] != "assets/scene.bin" {
		t.Fatalf("expected lock_paths in claim body, got %+v", lastClaim)
	}

	renewOut, err := runWorkerEnv("board", "task", "renew", "tsk-003", "--lease", "lease-abc-123", "--ttl", "1200")
	if err != nil || lastRenew["lease_token"] != "lease-abc-123" || !strings.Contains(renewOut, "Renewed lease") {
		t.Fatalf("board task renew failed: err=%v body=%+v out=%s", err, lastRenew, renewOut)
	}

	relOut, err := runWorkerEnv("board", "task", "release", "tsk-003", "--lease", "lease-abc-123", "--reason", "handing off")
	if err != nil || lastRelease["reason"] != "handing off" || !strings.Contains(relOut, "Released task tsk-003") {
		t.Fatalf("board task release failed: err=%v body=%+v out=%s", err, lastRelease, relOut)
	}

	subOut, err := runWorkerEnv("board", "task", "submit", "tsk-003", "--lease", "lease-abc-123", "--summary", "Implemented cleanly", "--branch", "exorig/t3", "--commit", "abc1234", "--rev", "rev-42", "--artifact", "https://s3.example/out.mp4")
	if err != nil || lastSubmit["lease_token"] != "lease-abc-123" || lastSubmit["branch"] != "exorig/t3" || lastSubmit["submitted_revision"] != "rev-42" || !strings.Contains(subOut, "Submitted task tsk-003") {
		t.Fatalf("board task submit failed: err=%v body=%+v out=%s", err, lastSubmit, subOut)
	}

	// Verify --lore-rev alias on submit
	if _, err := runWorkerEnv("board", "task", "submit", "tsk-003", "--lease", "lease-abc-123", "--summary", "Alias check", "--lore-rev", "rev-43"); err != nil || lastSubmit["submitted_revision"] != "rev-43" {
		t.Fatalf("board task submit --lore-rev alias failed: err=%v body=%+v", err, lastSubmit)
	}

	lockAcqOut, err := runWorkerEnv("board", "lock", "acquire", "--path", "assets/scene.bin", "--task", "tsk-003", "--ttl", "900")
	if err != nil || !strings.Contains(lockAcqOut, "Acquired 1 exclusive lock") {
		t.Fatalf("board lock acquire failed: err=%v body=%+v out=%s", err, lastLockAcquire, lockAcqOut)
	}
	if lp, ok := lastLockAcquire["paths"].([]any); !ok || len(lp) != 1 || lp[0] != "assets/scene.bin" {
		t.Fatalf("expected paths in lock acquire payload, got %+v", lastLockAcquire)
	}

	lockRelOut, err := runWorkerEnv("board", "lock", "release", "--path", "assets/scene.bin", "--task", "tsk-003", "--lease", "lease-abc-123")
	if err != nil || lastLockRelease["task_id"] != "tsk-003" || lastLockRelease["lease_token"] != "lease-abc-123" || !strings.Contains(lockRelOut, "Released 1 path lock") {
		t.Fatalf("board lock release failed: err=%v body=%+v out=%s", err, lastLockRelease, lockRelOut)
	}

	// 2. Owner/foreman commands with WorkOS session: task create, review, round budget, account overview, worker spawn --round
	ownerSession := filepath.Join(t.TempDir(), "owner-session.json")
	if err := config.SaveSession(ownerSession, &config.Session{
		AccessToken: "tok-owner",
		ExpiresAt:   time.Now().Add(time.Hour),
		TenantID:    "tenant-w28",
		Email:       "owner@example.com",
		APIBaseURL:  srv.URL,
	}); err != nil {
		t.Fatal(err)
	}
	runOwner := func(args ...string) (string, error) {
		var out, errOut bytes.Buffer
		err := Execute(context.Background(), args, Dependencies{
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: ownerSession,
			HTTPClient:  srv.Client(),
			Getenv:      func(string) string { return "" },
		})
		return out.String(), err
	}

	createOut, err := runOwner("board", "task", "create", "--project", "prj-board", "--title", "Build UI", "--desc", "Add Board tab", "--round", "2", "--base-rev", "rev-10", "--lock", "assets/scene.bin", "--lock", "assets/rig.bin")
	if err != nil || lastTaskCreate["title"] != "Build UI" || lastTaskCreate["base_revision"] != "rev-10" || !strings.Contains(createOut, "Created task tsk-003") {
		t.Fatalf("board task create failed: err=%v body=%+v out=%s", err, lastTaskCreate, createOut)
	}
	if lps, ok := lastTaskCreate["lock_paths"].([]any); !ok || len(lps) != 2 || lps[0] != "assets/scene.bin" || lps[1] != "assets/rig.bin" {
		t.Fatalf("expected lock_paths in task create payload, got %+v", lastTaskCreate)
	}
	if _, err := runOwner("board", "task", "create", "--project", "prj-board", "--title", "Alias test", "--lore-rev", "rev-11"); err != nil || lastTaskCreate["base_revision"] != "rev-11" {
		t.Fatalf("board task create --lore-rev alias failed: err=%v body=%+v", err, lastTaskCreate)
	}

	revOut, err := runOwner("board", "task", "review", "tsk-003", "--project", "prj-board", "--decision", "approved", "--note", "Looks great")
	if err != nil || lastReview["decision"] != "approved" || !strings.Contains(revOut, "Reviewed task tsk-003 -> approved") {
		t.Fatalf("board task review failed: err=%v body=%+v out=%s", err, lastReview, revOut)
	}

	roundOut, err := runOwner("board", "round", "budget", "--project", "prj-board", "--round", "3", "--budget-usd", "75", "--note", "Sprint 3 cap")
	if err != nil || lastRound["action"] != "set_budget" || lastRound["budget_usd"] != float64(75) || !strings.Contains(roundOut, "Round #3 updated") {
		t.Fatalf("board round budget failed: err=%v body=%+v out=%s", err, lastRound, roundOut)
	}

	acctOut, err := runOwner("account", "overview")
	if err != nil || !strings.Contains(acctOut, "Machines: 2 / 100") || !strings.Contains(acctOut, "Core Engine") {
		t.Fatalf("account overview failed: err=%v out=%s", err, acctOut)
	}

	if _, err := runOwner("worker", "spawn", "--project", "prj-board", "--preset", "code-cpu", "--round", "2", "--no-wait", "--json"); err != nil {
		t.Fatalf("worker spawn --round failed: %v", err)
	}
	if lastSpawn["round"] != float64(2) {
		t.Fatalf("expected round=2 in spawn payload, got %+v", lastSpawn)
	}
}
