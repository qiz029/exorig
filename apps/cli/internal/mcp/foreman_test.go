package mcp

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestMCPCloudForemanRoleAndBoardTokenFallback(t *testing.T) {
	var spawnBody map[string]any
	var listProjectQuery string
	var authHeader string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader = r.Header.Get("Authorization")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers":
			listProjectQuery = r.URL.Query().Get("project_id")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"workers": []map[string]any{
					{"workerId": "wrk-f1", "name": "foreman-1", "role": "foreman", "state": "running"},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			_ = json.NewDecoder(r.Body).Decode(&spawnBody)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{
					"workerId": "wrk-f2",
					"name":     spawnBody["name"],
					"role":     spawnBody["role"],
					"state":    "running",
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-f2/prompt":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id":   "wrk-f2",
				"stop_reason": "end_turn",
				"output":      "done",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	env := map[string]string{
		"EXORIG_BOARD_TOKEN":   "exb_mcp_foreman_tok",
		"EXORIG_BOARD_API_URL": srv.URL,
		"EXORIG_PROJECT_ID":    "prj-mcp-foreman",
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   filepath.Join(t.TempDir(), "missing-session.json"),
		HTTPClient:    srv.Client(),
		Getenv:        func(k string) string { return env[k] },
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	send := func(payload map[string]any) string {
		b, _ := json.Marshal(payload)
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %+v", payload)
		}
		return sc.Text()
	}

	// Verify schema exposes role on exorig_spawn_worker
	toolsResp := send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	if !strings.Contains(toolsResp, `"foreman"`) {
		t.Fatalf("expected foreman role enum in tools/list, got: %s", toolsResp)
	}

	// exorig_list_workers works with EXORIG_BOARD_TOKEN fallback and auto-scopes project_id
	listResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params":  map[string]any{"name": "exorig_list_workers", "arguments": map[string]any{}},
	})
	if strings.Contains(listResp, `"isError":true`) || listProjectQuery != "prj-mcp-foreman" {
		t.Fatalf("unexpected exorig_list_workers response: resp=%s query=%q", listResp, listProjectQuery)
	}

	// exorig_spawn_worker passes role and auto-scopes project_id
	spawnResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "exorig_spawn_worker",
			"arguments": map[string]any{
				"name":   "sub-worker",
				"agent":  "claude-code",
				"role":   "foreman",
				"preset": "4c8g",
				"wait":   false,
			},
		},
	})
	if strings.Contains(spawnResp, `"isError":true`) || spawnBody["role"] != "foreman" || spawnBody["project_id"] != "prj-mcp-foreman" {
		t.Fatalf("unexpected exorig_spawn_worker response: resp=%s body=%+v", spawnResp, spawnBody)
	}

	// exorig_prompt_worker works with EXORIG_BOARD_TOKEN fallback
	promptResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      4,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "exorig_prompt_worker",
			"arguments": map[string]any{
				"worker_id": "wrk-f2",
				"prompt":    "Run verification",
			},
		},
	})
	if strings.Contains(promptResp, `"isError":true`) || authHeader != "Bearer exb_mcp_foreman_tok" {
		t.Fatalf("unexpected exorig_prompt_worker response: resp=%s auth=%q", promptResp, authHeader)
	}

	_ = inW.Close()
}

func TestMCPP02WorkerSelfDefaultsPushAndArtifacts(t *testing.T) {
	var pushPath, listPath, authHeader string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader = r.Header.Get("Authorization")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-self-mcp/push":
			pushPath = r.URL.Path
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "pushed", "branch": "exorig/wrk-self-mcp", "files_changed": 1,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-self-mcp/artifacts":
			listPath = r.URL.Path
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id": "wrk-self-mcp",
				"artifacts": []map[string]any{{"filename": "preview.png", "size_bytes": 42}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	env := map[string]string{
		"EXORIG_BOARD_TOKEN":   "exb_worker_mcp_tok",
		"EXORIG_BOARD_API_URL": srv.URL,
		"EXORIG_WORKER_ID":     "wrk-self-mcp",
	}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   filepath.Join(t.TempDir(), "missing-session.json"),
		HTTPClient:    srv.Client(),
		Getenv:        func(k string) string { return env[k] },
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	send := func(payload map[string]any) string {
		b, _ := json.Marshal(payload)
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %+v", payload)
		}
		return sc.Text()
	}

	pushResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "exorig_push_worker",
			"arguments": map[string]any{"branch": "exorig/wrk-self-mcp", "create_pr": false},
		},
	})
	if strings.Contains(pushResp, `"isError":true`) || pushPath != "/api/v1/workers/wrk-self-mcp/push" {
		t.Fatalf("unexpected exorig_push_worker self-default response: resp=%s path=%q", pushResp, pushPath)
	}

	artResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "exorig_list_artifacts",
			"arguments": map[string]any{},
		},
	})
	if strings.Contains(artResp, `"isError":true`) || listPath != "/api/v1/workers/wrk-self-mcp/artifacts" || authHeader != "Bearer exb_worker_mcp_tok" {
		t.Fatalf("unexpected exorig_list_artifacts self-default response: resp=%s path=%q auth=%q", artResp, listPath, authHeader)
	}

	_ = inW.Close()
}

func TestMCPP03SafePushDefaultsAndDryRun(t *testing.T) {
	var pushBody map[string]any
	var spawnBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-p03-mcp/push":
			_ = json.NewDecoder(r.Body).Decode(&pushBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":                  "dry_run",
				"dry_run":                 true,
				"target_branch":           "feat/mcp-p03",
				"commits_to_push":         2,
				"uncommitted_files_count": 1,
				"create_pr":               false,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers":
			_ = json.NewDecoder(r.Body).Decode(&spawnBody)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker": map[string]any{"workerId": "wrk-p03-mcp", "state": "running"},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	env := map[string]string{
		"EXORIG_BOARD_TOKEN":   "exb_p03_mcp_tok",
		"EXORIG_BOARD_API_URL": srv.URL,
		"EXORIG_WORKER_ID":     "wrk-p03-mcp",
		"EXORIG_PROJECT_ID":    "prj-p03",
	}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   filepath.Join(t.TempDir(), "missing-session.json"),
		HTTPClient:    srv.Client(),
		Getenv:        func(k string) string { return env[k] },
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	send := func(payload map[string]any) string {
		b, _ := json.Marshal(payload)
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %+v", payload)
		}
		return sc.Text()
	}

	// Default exorig_push_worker: committed_only=true, include_dirty=false, create_pr=false, dry_run supported
	pushResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "exorig_push_worker",
			"arguments": map[string]any{"dry_run": true},
		},
	})
	if strings.Contains(pushResp, `"isError":true`) ||
		pushBody["committed_only"] != true ||
		pushBody["include_dirty"] != false ||
		pushBody["create_pr"] != false ||
		pushBody["dry_run"] != true {
		t.Fatalf("unexpected MCP safe push defaults: resp=%s body=%+v", pushResp, pushBody)
	}

	// Default exorig_spawn_worker with auto_push_branch: committed_only=true, auto_push_create_pr=false
	spawnResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "exorig_spawn_worker",
			"arguments": map[string]any{
				"name":             "p03-auto",
				"auto_push_branch": "exorig/p03-auto",
				"wait":             false,
			},
		},
	})
	if strings.Contains(spawnResp, `"isError":true`) ||
		spawnBody["auto_push_committed_only"] != true ||
		spawnBody["auto_push_create_pr"] != false {
		t.Fatalf("unexpected MCP spawn auto-push defaults: resp=%s body=%+v", spawnResp, spawnBody)
	}

	_ = inW.Close()
}

func TestMCPP15BoardResubmissionAndRevisionPinnedReview(t *testing.T) {
	var submitBody map[string]any
	var reviewBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-p15/board/tasks/tsk-9/submit":
			_ = json.NewDecoder(r.Body).Decode(&submitBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task":  map[string]any{"task_id": "tsk-9", "status": "submitted", "latest_revision": 2},
				"event": map[string]any{"seq": 5, "type": "task.submitted"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/projects/prj-p15/board/tasks/tsk-9/review":
			_ = json.NewDecoder(r.Body).Decode(&reviewBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task":  map[string]any{"task_id": "tsk-9", "status": "approved", "approved_revision": 2},
				"event": map[string]any{"seq": 6, "type": "task.approved"},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	env := map[string]string{
		"EXORIG_BOARD_TOKEN":   "exb_p15_mcp_tok",
		"EXORIG_BOARD_API_URL": srv.URL,
		"EXORIG_PROJECT_ID":    "prj-p15",
	}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   filepath.Join(t.TempDir(), "missing-session.json"),
		HTTPClient:    srv.Client(),
		Getenv:        func(k string) string { return env[k] },
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	send := func(payload map[string]any) string {
		b, _ := json.Marshal(payload)
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %+v", payload)
		}
		return sc.Text()
	}

	// Submit without lease_token (resubmission)
	submitResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "exorig_board_task_submit",
			"arguments": map[string]any{
				"task_id": "tsk-9",
				"summary": "Resubmitted rev 2 with fix",
				"commit":  "abc9999",
			},
		},
	})
	if strings.Contains(submitResp, `"isError":true`) || submitBody["commit"] != "abc9999" {
		t.Fatalf("unexpected exorig_board_task_submit without lease_token: resp=%s body=%+v", submitResp, submitBody)
	}
	if _, hasLease := submitBody["lease_token"]; hasLease {
		t.Fatalf("expected omitted lease_token on resubmission, got %+v", submitBody)
	}

	// Review with revision + commit pin
	reviewResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "exorig_board_task_review",
			"arguments": map[string]any{
				"task_id":  "tsk-9",
				"decision": "approved",
				"revision": 2,
				"commit":   "abc9999",
			},
		},
	})
	if strings.Contains(reviewResp, `"isError":true`) || reviewBody["revision"] != float64(2) || reviewBody["commit"] != "abc9999" {
		t.Fatalf("unexpected exorig_board_task_review with revision pin: resp=%s body=%+v", reviewResp, reviewBody)
	}

	_ = inW.Close()
}

func TestMCPP16BoardStateReturnsSpendBreakdown(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/prj-p16/board/state" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"project_id":    "prj-p16",
				"head_seq":      7,
				"current_round": 1,
				"round_state": map[string]any{
					"round":             1,
					"paused":            false,
					"budget_usd":        20.0,
					"spent_usd":         5.5,
					"machine_spent_usd": 4.25,
					"tool_spent_usd":    1.25,
					"total_spent_usd":   5.5,
				},
				"counts": map[string]any{},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	env := map[string]string{
		"EXORIG_BOARD_TOKEN":   "exb_p16_mcp_tok",
		"EXORIG_BOARD_API_URL": srv.URL,
		"EXORIG_PROJECT_ID":    "prj-p16",
	}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   filepath.Join(t.TempDir(), "missing-session.json"),
		HTTPClient:    srv.Client(),
		Getenv:        func(k string) string { return env[k] },
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	b, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params":  map[string]any{"name": "exorig_board_state", "arguments": map[string]any{}},
	})
	_, _ = inW.Write(append(b, '\n'))
	if !sc.Scan() {
		t.Fatal("missing exorig_board_state response")
	}
	resp := sc.Text()
	if !strings.Contains(resp, "machine_spent_usd") || !strings.Contains(resp, "tool_spent_usd") || !strings.Contains(resp, "total_spent_usd") {
		t.Fatalf("expected machine_spent_usd, tool_spent_usd, total_spent_usd in exorig_board_state: %s", resp)
	}
	_ = inW.Close()
}

func TestMCPP27DeleteWorkerForceAndUnpushedGuard(t *testing.T) {
	var seenForce []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete && r.URL.Path == "/api/v1/workers/wrk-p27-mcp" {
			fq := r.URL.Query().Get("force")
			seenForce = append(seenForce, fq)
			if fq != "true" {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error":   "unpushed_commits_present",
					"message": "1 unpushed commit on feat/x",
					"details": map[string]any{"worker_id": "wrk-p27-mcp", "count": 1},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":           "deleted",
				"worker_id":        "wrk-p27-mcp",
				"force":            true,
				"cleanup_verified": true,
				"instance_state":   "terminated",
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	env := map[string]string{
		"EXORIG_BOARD_TOKEN":   "exb_p27_mcp_tok",
		"EXORIG_BOARD_API_URL": srv.URL,
	}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	mcpSrv := NewServer(Options{
		ServerVersion: "0.2.0",
		SessionPath:   filepath.Join(t.TempDir(), "missing-session.json"),
		HTTPClient:    srv.Client(),
		Getenv:        func(k string) string { return env[k] },
	})
	go func() {
		_ = mcpSrv.Serve(context.Background(), inR, outW)
		_ = outW.Close()
	}()

	sc := bufio.NewScanner(outR)
	send := func(payload map[string]any) string {
		b, _ := json.Marshal(payload)
		_, _ = inW.Write(append(b, '\n'))
		if !sc.Scan() {
			t.Fatalf("missing response for %+v", payload)
		}
		return sc.Text()
	}

	// Default force=false hits 409 unpushed_commits_present
	errResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "exorig_delete_worker",
			"arguments": map[string]any{"worker_id": "wrk-p27-mcp"},
		},
	})
	if !strings.Contains(errResp, `"isError":true`) || !strings.Contains(errResp, "1 unpushed commit") {
		t.Fatalf("expected 409 unpushed error response, got: %s", errResp)
	}

	// force=true succeeds and returns cleanup_verified=true
	okResp := send(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "exorig_delete_worker",
			"arguments": map[string]any{"worker_id": "wrk-p27-mcp", "force": true},
		},
	})
	if strings.Contains(okResp, `"isError":true`) || !strings.Contains(okResp, "cleanup_verified") {
		t.Fatalf("expected cleanup_verified success response, got: %s", okResp)
	}
	if len(seenForce) != 2 || seenForce[0] != "" || seenForce[1] != "true" {
		t.Fatalf("unexpected force query sequence: %#v", seenForce)
	}
	_ = inW.Close()
}
