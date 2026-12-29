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
