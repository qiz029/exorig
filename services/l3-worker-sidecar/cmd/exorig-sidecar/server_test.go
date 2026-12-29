package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/gorilla/websocket"
)

func initBareRepoForSidecarTest(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	bareDir := filepath.Join(root, "repo.git")
	if err := os.MkdirAll(bareDir, 0o755); err != nil {
		t.Fatal(err)
	}
	runGitCmd := func(dir string, args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	runGitCmd(bareDir, "init", "--bare", "--initial-branch=main")
	seed := filepath.Join(root, "seed")
	runGitCmd(root, "clone", bareDir, seed)
	if err := os.WriteFile(filepath.Join(seed, "hello.txt"), []byte("hello from bare repo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGitCmd(seed, "add", "--all")
	runGitCmd(seed, "-c", "user.name=Seed", "-c", "user.email=seed@exorig.dev", "commit", "-m", "seed")
	runGitCmd(seed, "push", "origin", "HEAD:refs/heads/main")
	return bareDir
}

func TestParseServePortFlag(t *testing.T) {
	cfg, err := parseServeFlags([]string{"--port", "9443", "--workspace", "/workspace", "--scratch", "/scratch"})
	if err != nil {
		t.Fatalf("parseServeFlags failed: %v", err)
	}
	if cfg.ListenAddr != ":9443" || cfg.WorkspaceDir != "/workspace" || cfg.ScratchDir != "/scratch" {
		t.Fatalf("unexpected serve config: %+v", cfg)
	}
}

func TestSidecarAuthCredentialsBootstrapACPPromptAndPresignedSnapshots(t *testing.T) {
	wsDir := t.TempDir()
	homeDir := t.TempDir()
	stateDir := t.TempDir()
	token := "sidecar-super-secret-bearer-token"

	// Mock presigned S3 upload/download server.
	var snapMu sync.Mutex
	var snapBlob []byte
	presignedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			snapMu.Lock()
			snapBlob = body
			snapMu.Unlock()
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			snapMu.Lock()
			data := append([]byte(nil), snapBlob...)
			snapMu.Unlock()
			_, _ = w.Write(data)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	}))
	defer presignedSrv.Close()

	sidecar, err := newSidecarServer(serveConfig{
		ListenAddr:   ":0",
		Mode:         "headless",
		WorkspaceDir: wsDir,
		ScratchDir:   t.TempDir(),
		Profile:      "claude-code",
		AuthToken:    token,
		StateDir:     stateDir,
	}, homeDir, presignedSrv.Client())
	if err != nil {
		t.Fatalf("newSidecarServer failed: %v", err)
	}
	defer sidecar.Cleanup()

	srv := httptest.NewServer(sidecar)
	defer srv.Close()

	// 1. GET /healthz MUST be unauthenticated and return 200 OK.
	resp, err := srv.Client().Get(srv.URL + "/healthz")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on unauthenticated /healthz, got resp=%v err=%v", resp, err)
	}
	resp.Body.Close()

	// 2. All protected endpoints MUST return 401 without valid Bearer token.
	for _, ep := range []string{"/credentials", "/workspace/bootstrap", "/workspace/push", "/artifacts/upload", "/artifacts/list-dir", "/snapshot/upload", "/snapshot/restore"} {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+ep, strings.NewReader(`{}`))
		r, err := srv.Client().Do(req)
		if err != nil || r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 without bearer on %s, got resp=%v err=%v", ep, r, err)
		}
		r.Body.Close()
	}
	{
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/sessions/missing", nil)
		r, err := srv.Client().Do(req)
		if err != nil || r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 without bearer on GET /sessions/missing, got resp=%v err=%v", r, err)
		}
		r.Body.Close()
	}

	authedPost := func(path string, body any) (*http.Response, []byte) {
		t.Helper()
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, srv.URL+path, bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		r, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("POST %s failed: %v", path, err)
		}
		raw, _ := io.ReadAll(r.Body)
		r.Body.Close()
		return r, raw
	}

	// 3. POST /credentials: inject Anthropic oauth_subscription (env) + OpenAI oauth_subscription JSON bundle (0600 file).
	claudeSecret := "sk-ant-oat01-super-secret-claude-token"
	r, raw := authedPost("/credentials", map[string]string{
		"provider":       "anthropic",
		"auth_mode":      "oauth_subscription",
		"secret_payload": claudeSecret,
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("POST /credentials anthropic failed: %d %s", r.StatusCode, string(raw))
	}
	if strings.Contains(string(raw), claudeSecret) {
		t.Fatalf("SECURITY VIOLATION: secret_payload echoed in /credentials response: %s", string(raw))
	}

	codexBundle := `{"access_token":"codex-secret-json-token"}`
	r, raw = authedPost("/credentials", map[string]string{
		"provider":       "openai",
		"auth_mode":      "oauth_subscription",
		"secret_payload": codexBundle,
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("POST /credentials openai bundle failed: %d %s", r.StatusCode, string(raw))
	}
	if strings.Contains(string(raw), "codex-secret-json-token") {
		t.Fatalf("SECURITY VIOLATION: bundle secret echoed in /credentials response")
	}
	codexAuthFile := filepath.Join(homeDir, ".codex", "auth.json")
	info, err := os.Stat(codexAuthFile)
	if err != nil {
		t.Fatalf("expected ~/.codex/auth.json written: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 permissions on %s, got %o", codexAuthFile, info.Mode().Perm())
	}

	// 4. POST /workspace/bootstrap: reject path traversal with 400, clone real local bare repo cleanly.
	r, raw = authedPost("/workspace/bootstrap", map[string]any{
		"repos": []map[string]string{
			{"alias": "evil", "clone_url": "/tmp/unused", "mount_path": "../escape"},
		},
	})
	if r.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for traversal mount_path, got %d %s", r.StatusCode, string(raw))
	}

	bareRepo := initBareRepoForSidecarTest(t)
	r, raw = authedPost("/workspace/bootstrap", map[string]any{
		"repos": []map[string]string{
			{"alias": "demo", "clone_url": bareRepo, "branch": "main", "mount_path": "demo"},
		},
		"git_user_name":  "ExoRig Worker",
		"git_user_email": "worker@exorig.dev",
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("POST /workspace/bootstrap failed: %d %s", r.StatusCode, string(raw))
	}
	clonedFile, err := os.ReadFile(filepath.Join(wsDir, "demo", "hello.txt"))
	if err != nil || string(clonedFile) != "hello from bare repo\n" {
		t.Fatalf("expected cloned file in workspace, got %q err=%v", string(clonedFile), err)
	}

	// 5. Real subprocess execution + streaming over /acp WebSocket using EXORIG_CLAUDE_CMD override.
	if runtime.GOOS != "windows" {
		fakeClaude := filepath.Join(t.TempDir(), "fake-claude.sh")
		script := "#!/bin/sh\n" +
			"echo '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"claude-e2e-101\"}'\n" +
			"echo \"chunk-1: cwd=$(pwd)\"\n" +
			"if [ -n \"$CLAUDE_CODE_OAUTH_TOKEN\" ]; then echo \"chunk-2: oauth=present\"; else echo \"chunk-2: oauth=missing\"; fi\n" +
			"echo \"stderr-note\" >&2\n"
		if err := os.WriteFile(fakeClaude, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Setenv("EXORIG_CLAUDE_CMD", fakeClaude)

		wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/acp"
		// Unauthenticated WS dial rejected.
		if _, wsResp, err := websocket.DefaultDialer.Dial(wsURL, nil); err == nil || wsResp == nil || wsResp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 on unauthenticated /acp dial, got resp=%v err=%v", wsResp, err)
		}

		hdrs := http.Header{}
		hdrs.Set("Authorization", "Bearer "+token)
		conn, _, err := websocket.DefaultDialer.Dial(wsURL, hdrs)
		if err != nil {
			t.Fatalf("authenticated /acp dial failed: %v", err)
		}
		defer conn.Close()

		// session/new with cwd=/workspace/demo
		newMsg, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      1,
			"method":  "session/new",
			"params":  map[string]any{"cwd": filepath.Join(wsDir, "demo"), "profile": "claude-code"},
		})
		if err := conn.WriteMessage(websocket.TextMessage, newMsg); err != nil {
			t.Fatal(err)
		}
		_, newRaw, err := conn.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		var newResp struct {
			Result struct {
				SessionID string `json:"sessionId"`
			} `json:"result"`
		}
		_ = json.Unmarshal(newRaw, &newResp)
		if newResp.Result.SessionID == "" {
			t.Fatalf("missing sessionId in session/new response: %s", string(newRaw))
		}

		// session/prompt -> expect streamed session/update notifications + final end_turn response.
		promptMsg, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      2,
			"method":  "session/prompt",
			"params": map[string]any{
				"sessionId": newResp.Result.SessionID,
				"prompt":    []map[string]string{{"type": "text", "text": "inspect repo"}},
			},
		})
		if err := conn.WriteMessage(websocket.TextMessage, promptMsg); err != nil {
			t.Fatal(err)
		}

		var updates []string
		var finalResp map[string]any
		for {
			_, frame, err := conn.ReadMessage()
			if err != nil {
				t.Fatalf("read /acp frame failed: %v", err)
			}
			var msg map[string]any
			_ = json.Unmarshal(frame, &msg)
			if msg["method"] == "session/update" {
				updates = append(updates, string(frame))
				continue
			}
			finalResp = msg
			break
		}
		if len(updates) < 2 {
			t.Fatalf("expected streamed session/update chunks, got %v", updates)
		}
		joinedUpdates := strings.Join(updates, "\n")
		if !strings.Contains(joinedUpdates, "oauth=present") || !strings.Contains(joinedUpdates, "stderr-note") {
			t.Fatalf("expected injected env & stderr streaming in session/update, got:\n%s", joinedUpdates)
		}
		resMap, _ := finalResp["result"].(map[string]any)
		if resMap["stopReason"] != "end_turn" {
			t.Fatalf("expected stopReason=end_turn, got %+v", finalResp)
		}

		// GET /sessions/{id} returns buffered events, last_result, exit_code=0, and captured native_session_id.
		sessReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/sessions/"+newResp.Result.SessionID, nil)
		sessReq.Header.Set("Authorization", "Bearer "+token)
		sessResp, err := srv.Client().Do(sessReq)
		if err != nil {
			t.Fatalf("GET /sessions/{id} failed: %v", err)
		}
		sessRaw, _ := io.ReadAll(sessResp.Body)
		sessResp.Body.Close()
		if sessResp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 on GET /sessions/{id}, got %d %s", sessResp.StatusCode, string(sessRaw))
		}
		if !strings.Contains(string(sessRaw), `"native_session_id":"claude-e2e-101"`) || !strings.Contains(string(sessRaw), `"running":false`) {
			t.Fatalf("unexpected GET /sessions/{id} body: %s", string(sessRaw))
		}

		// GET /sessions/does-not-exist returns 404.
		missReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/sessions/does-not-exist", nil)
		missReq.Header.Set("Authorization", "Bearer "+token)
		missResp, err := srv.Client().Do(missReq)
		if err != nil || missResp.StatusCode != http.StatusNotFound {
			t.Fatalf("expected 404 on missing session, got resp=%v err=%v", missResp, err)
		}
		missResp.Body.Close()
	}

	// 5b. POST /workspace/push: reject traversal with 400, push dirty commit to feature branch, then no_changes.
	r, raw = authedPost("/workspace/push", map[string]any{
		"mount_path": "../escape",
		"branch":     "exorig/bad",
	})
	if r.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on traversal /workspace/push, got %d %s", r.StatusCode, string(raw))
	}

	if err := os.WriteFile(filepath.Join(wsDir, "demo", "wave14.txt"), []byte("delivered by agent\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	r, raw = authedPost("/workspace/push", map[string]any{
		"branch":         "exorig/task-wave14",
		"commit_message": "feat: wave14 push endpoint",
		"include_dirty":  true,
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("POST /workspace/push failed: %d %s", r.StatusCode, string(raw))
	}
	var pushResp map[string]any
	_ = json.Unmarshal(raw, &pushResp)
	if pushResp["status"] != "pushed" || pushResp["branch"] != "exorig/task-wave14" || pushResp["commit_sha"] == "" {
		t.Fatalf("unexpected /workspace/push response: %s", string(raw))
	}

	// Second push with clean working tree on same branch -> no_changes.
	r, raw = authedPost("/workspace/push", map[string]any{
		"branch": "exorig/task-wave14",
	})
	if r.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"status":"no_changes"`) {
		t.Fatalf("expected no_changes on clean /workspace/push, got %d %s", r.StatusCode, string(raw))
	}

	// 5c. GET /workspace/unpushed: requires Bearer auth, returns unpushed commits summary cleanly.
	unauthUnpushed, err := srv.Client().Get(srv.URL + "/workspace/unpushed")
	if err != nil {
		t.Fatal(err)
	}
	unauthUnpushed.Body.Close()
	if unauthUnpushed.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on unauthenticated GET /workspace/unpushed, got %d", unauthUnpushed.StatusCode)
	}

	if err := os.WriteFile(filepath.Join(wsDir, "demo", "p27-local.txt"), []byte("unpushed local commit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"add", "p27-local.txt"},
		{"commit", "-m", "feat: p27 unpushed endpoint test"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = filepath.Join(wsDir, "demo")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	reqUnpushed, _ := http.NewRequest(http.MethodGet, srv.URL+"/workspace/unpushed", nil)
	reqUnpushed.Header.Set("Authorization", "Bearer "+token)
	respUnpushed, err := srv.Client().Do(reqUnpushed)
	if err != nil {
		t.Fatal(err)
	}
	rawUnpushed, _ := io.ReadAll(respUnpushed.Body)
	respUnpushed.Body.Close()
	if respUnpushed.StatusCode != http.StatusOK {
		t.Fatalf("GET /workspace/unpushed failed: %d %s", respUnpushed.StatusCode, string(rawUnpushed))
	}
	var unpushedBody struct {
		Branch  string `json:"branch"`
		Count   int    `json:"count"`
		Commits []struct {
			Hash      string `json:"hash"`
			ShortHash string `json:"short_hash"`
			Subject   string `json:"subject"`
		} `json:"commits"`
	}
	if err := json.Unmarshal(rawUnpushed, &unpushedBody); err != nil {
		t.Fatalf("decode /workspace/unpushed failed: %v (%s)", err, string(rawUnpushed))
	}
	if unpushedBody.Count < 1 || len(unpushedBody.Commits) < 1 || unpushedBody.Commits[0].Subject != "feat: p27 unpushed endpoint test" {
		t.Fatalf("unexpected /workspace/unpushed body: %s", string(rawUnpushed))
	}

	// 6. POST /snapshot/upload and POST /snapshot/restore against mock presigned server.
	if err := os.WriteFile(filepath.Join(stateDir, "agent-state.json"), []byte(`{"turn":7}`), 0o644); err != nil {
		t.Fatal(err)
	}
	r, raw = authedPost("/snapshot/upload", map[string]string{
		"upload_url": presignedSrv.URL + "/snap.tar.zst",
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("POST /snapshot/upload failed: %d %s", r.StatusCode, string(raw))
	}

	restoreDir := t.TempDir()
	r, raw = authedPost("/snapshot/restore", map[string]string{
		"download_url": presignedSrv.URL + "/snap.tar.zst",
		"target_dir":   restoreDir,
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("POST /snapshot/restore failed: %d %s", r.StatusCode, string(raw))
	}
	restoredBytes, err := os.ReadFile(filepath.Join(restoreDir, "agent-state.json"))
	if err != nil || string(restoredBytes) != `{"turn":7}` {
		t.Fatalf("unexpected restored state: %q err=%v", string(restoredBytes), err)
	}
	if runtime.GOOS != "windows" {
		restoredSessions, err := os.ReadFile(filepath.Join(restoreDir, "agent-sessions.json"))
		if err != nil || !strings.Contains(string(restoredSessions), "claude-e2e-101") {
			t.Fatalf("expected agent-sessions.json captured & restored in snapshot, got %q err=%v", string(restoredSessions), err)
		}
	}

	// 7. Cleanup zeroes and removes injected 0600 credential files.
	sidecar.Cleanup()
	if _, err := os.Stat(codexAuthFile); !os.IsNotExist(err) {
		t.Fatalf("expected ~/.codex/auth.json removed on sidecar cleanup")
	}
}

func TestSidecarStopResumePreservesUnpushedCodeAndConversationsCredentialFree(t *testing.T) {
	token := "sidecar-w15-bearer-token"
	bareRepo := initBareRepoForSidecarTest(t)

	var snapMu sync.Mutex
	var snapBlob []byte
	presignedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			snapMu.Lock()
			snapBlob = body
			snapMu.Unlock()
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			snapMu.Lock()
			data := append([]byte(nil), snapBlob...)
			snapMu.Unlock()
			_, _ = w.Write(data)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	}))
	defer presignedSrv.Close()

	postJSON := func(srv *httptest.Server, path string, body any) (*http.Response, []byte) {
		t.Helper()
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, srv.URL+path, bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		r, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("POST %s failed: %v", path, err)
		}
		raw, _ := io.ReadAll(r.Body)
		r.Body.Close()
		return r, raw
	}

	// --- Container #1 (before stop) ---
	ws1, scratch1, home1 := t.TempDir(), t.TempDir(), t.TempDir()
	sidecar1, err := newSidecarServer(serveConfig{
		ListenAddr:   ":0",
		Mode:         "headless",
		WorkspaceDir: ws1,
		ScratchDir:   scratch1,
		Profile:      "claude-code",
		AuthToken:    token,
	}, home1, presignedSrv.Client())
	if err != nil {
		t.Fatal(err)
	}
	defer sidecar1.Cleanup()
	srv1 := httptest.NewServer(sidecar1)
	defer srv1.Close()

	// Inject credentials + bootstrap repo on Container #1.
	r, raw := postJSON(srv1, "/credentials", map[string]string{
		"provider":       "openai",
		"auth_mode":      "oauth_subscription",
		"secret_payload": `{"access_token":"OLD_CONTAINER_SECRET"}`,
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("inject creds container1 failed: %d %s", r.StatusCode, string(raw))
	}
	r, raw = postJSON(srv1, "/workspace/bootstrap", map[string]any{
		"repos": []map[string]string{
			{"alias": "demo", "clone_url": bareRepo, "branch": "main", "mount_path": "demo"},
		},
		"git_user_name":  "ExoRig Worker",
		"git_user_email": "worker@exorig.dev",
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("bootstrap container1 failed: %d %s", r.StatusCode, string(raw))
	}

	// Make unpushed commit + modified tracked file + untracked file (NO push!).
	repo1 := filepath.Join(ws1, "demo")
	runGit := func(dir string, args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	if err := os.WriteFile(filepath.Join(repo1, "unpushed.txt"), []byte("unpushed commit data\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(repo1, "add", "unpushed.txt")
	runGit(repo1, "commit", "-m", "local unpushed commit")
	if err := os.WriteFile(filepath.Join(repo1, "hello.txt"), []byte("dirty tracked edit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo1, "untracked.txt"), []byte("brand new untracked\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Create Claude/Codex conversation history + Claude credentials file.
	if err := os.MkdirAll(filepath.Join(home1, ".claude", "projects", "demo"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home1, ".claude", "projects", "demo", "history.jsonl"), []byte(`{"msg":"remember this"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home1, ".claude", ".credentials.json"), []byte(`{"token":"OLD_CLAUDE_SECRET"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Upload snapshot via POST /snapshot/upload.
	r, raw = postJSON(srv1, "/snapshot/upload", map[string]string{
		"upload_url": presignedSrv.URL + "/worker-snap.tar.zst",
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("POST /snapshot/upload container1 failed: %d %s", r.StatusCode, string(raw))
	}

	// --- Container #2 (fresh resume: /credentials -> /workspace/bootstrap -> /snapshot/restore) ---
	ws2, scratch2, home2 := t.TempDir(), t.TempDir(), t.TempDir()
	sidecar2, err := newSidecarServer(serveConfig{
		ListenAddr:   ":0",
		Mode:         "headless",
		WorkspaceDir: ws2,
		ScratchDir:   scratch2,
		Profile:      "claude-code",
		AuthToken:    token,
	}, home2, presignedSrv.Client())
	if err != nil {
		t.Fatal(err)
	}
	defer sidecar2.Cleanup()
	srv2 := httptest.NewServer(sidecar2)
	defer srv2.Close()

	// Step 1: inject fresh credentials on Container #2.
	r, raw = postJSON(srv2, "/credentials", map[string]string{
		"provider":       "openai",
		"auth_mode":      "oauth_subscription",
		"secret_payload": `{"access_token":"FRESH_RESUMED_SECRET"}`,
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("inject creds container2 failed: %d %s", r.StatusCode, string(raw))
	}
	// Step 2: bootstrap clean base repo on Container #2.
	r, raw = postJSON(srv2, "/workspace/bootstrap", map[string]any{
		"repos": []map[string]string{
			{"alias": "demo", "clone_url": bareRepo, "branch": "main", "mount_path": "demo"},
		},
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("bootstrap container2 failed: %d %s", r.StatusCode, string(raw))
	}
	// Step 3: restore snapshot overlay + agent homes on Container #2.
	r, raw = postJSON(srv2, "/snapshot/restore", map[string]string{
		"download_url": presignedSrv.URL + "/worker-snap.tar.zst",
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("POST /snapshot/restore container2 failed: %d %s", r.StatusCode, string(raw))
	}

	// Verify code changes + conversation history restored AND fresh credentials intact!
	repo2 := filepath.Join(ws2, "demo")
	if b, err := os.ReadFile(filepath.Join(repo2, "unpushed.txt")); err != nil || string(b) != "unpushed commit data\n" {
		t.Fatalf("expected unpushed.txt restored on container2, got %q err=%v", string(b), err)
	}
	if b, err := os.ReadFile(filepath.Join(repo2, "hello.txt")); err != nil || string(b) != "dirty tracked edit\n" {
		t.Fatalf("expected dirty hello.txt restored on container2, got %q err=%v", string(b), err)
	}
	if b, err := os.ReadFile(filepath.Join(repo2, "untracked.txt")); err != nil || string(b) != "brand new untracked\n" {
		t.Fatalf("expected untracked.txt restored on container2, got %q err=%v", string(b), err)
	}
	if b, err := os.ReadFile(filepath.Join(home2, ".claude", "projects", "demo", "history.jsonl")); err != nil || !strings.Contains(string(b), "remember this") {
		t.Fatalf("expected Claude conversation history restored on container2, got %q err=%v", string(b), err)
	}
	if _, err := os.Stat(filepath.Join(home2, ".claude", ".credentials.json")); !os.IsNotExist(err) {
		t.Fatal("SECURITY VIOLATION: old .credentials.json leaked into container2")
	}
	if b, err := os.ReadFile(filepath.Join(home2, ".codex", "auth.json")); err != nil || string(b) != `{"access_token":"FRESH_RESUMED_SECRET"}` {
		t.Fatalf("SECURITY VIOLATION: fresh container2 ~/.codex/auth.json was clobbered: %q err=%v", string(b), err)
	}
}

func TestSidecarArtifactsUploadHTTP(t *testing.T) {
	token := "sidecar-artifact-bearer"
	wsDir := t.TempDir()
	scratchDir := t.TempDir()
	outsideDir := t.TempDir()

	pngBytes := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03}
	if err := os.WriteFile(filepath.Join(wsDir, "preview.png"), pngBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	textBytes := []byte("report summary\n")
	if err := os.WriteFile(filepath.Join(scratchDir, "summary.txt"), textBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(wsDir, "adir"), 0o755); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("nope"), 0o600); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var lastPutBody []byte
	var lastPutCT string
	presignedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/fail") {
			http.Error(w, "denied "+r.URL.RawQuery, http.StatusForbidden)
			return
		}
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		lastPutBody = b
		lastPutCT = r.Header.Get("Content-Type")
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer presignedSrv.Close()

	sidecar, err := newSidecarServer(serveConfig{
		ListenAddr:   ":0",
		Mode:         "headless",
		WorkspaceDir: wsDir,
		ScratchDir:   scratchDir,
		Profile:      "claude-code",
		AuthToken:    token,
	}, t.TempDir(), presignedSrv.Client())
	if err != nil {
		t.Fatal(err)
	}
	defer sidecar.Cleanup()
	srv := httptest.NewServer(sidecar)
	defer srv.Close()

	doPost := func(withAuth bool, payload map[string]any) (*http.Response, []byte) {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/artifacts/upload", bytes.NewReader(b))
		if withAuth {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		req.Header.Set("Content-Type", "application/json")
		r, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(r.Body)
		r.Body.Close()
		return r, raw
	}

	// 1. 401 without Bearer token
	r, _ := doPost(false, map[string]any{"path": "preview.png", "upload_url": presignedSrv.URL + "/ok"})
	if r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", r.StatusCode)
	}

	// 2. 200 streaming PNG upload from --workspace
	r, raw := doPost(true, map[string]any{
		"path":       "preview.png",
		"upload_url": presignedSrv.URL + "/ok/preview.png?X-Amz-Signature=sig1",
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 PNG upload, got %d %s", r.StatusCode, string(raw))
	}
	var resp map[string]any
	_ = json.Unmarshal(raw, &resp)
	if resp["status"] != "uploaded" || resp["content_type"] != "image/png" || int(resp["size_bytes"].(float64)) != len(pngBytes) {
		t.Fatalf("unexpected PNG response: %s", string(raw))
	}
	if !bytes.Equal(lastPutBody, pngBytes) || lastPutCT != "image/png" {
		t.Fatalf("unexpected streamed PNG: ct=%q len=%d", lastPutCT, len(lastPutBody))
	}

	// 3. 200 streaming text upload from --scratch
	r, raw = doPost(true, map[string]any{
		"path":       filepath.Join(scratchDir, "summary.txt"),
		"upload_url": presignedSrv.URL + "/ok/summary.txt?X-Amz-Signature=sig2",
	})
	if r.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"text/plain; charset=utf-8"`) {
		t.Fatalf("expected 200 text upload from scratch, got %d %s", r.StatusCode, string(raw))
	}

	// 4. 400 traversal & symlink escape & directory
	r, _ = doPost(true, map[string]any{"path": "../escape.txt", "upload_url": presignedSrv.URL + "/ok"})
	if r.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on traversal, got %d", r.StatusCode)
	}
	if runtime.GOOS != "windows" {
		if err := os.Symlink(outsideFile, filepath.Join(wsDir, "badlink")); err != nil {
			t.Fatal(err)
		}
		r, _ = doPost(true, map[string]any{"path": "badlink", "upload_url": presignedSrv.URL + "/ok"})
		if r.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 on symlink escape, got %d", r.StatusCode)
		}
	}
	r, _ = doPost(true, map[string]any{"path": "adir", "upload_url": presignedSrv.URL + "/ok"})
	if r.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on directory, got %d", r.StatusCode)
	}

	// 5. 404 missing file
	r, _ = doPost(true, map[string]any{"path": "does-not-exist.png", "upload_url": presignedSrv.URL + "/ok"})
	if r.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 on missing file, got %d", r.StatusCode)
	}

	// 6. 413 oversized file (adjust MaxBytes on uploader to test cleanly without writing 200 MiB)
	sidecar.artifactUploader.MaxBytes = 4
	r, _ = doPost(true, map[string]any{"path": "preview.png", "upload_url": presignedSrv.URL + "/ok"})
	if r.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 on oversized file, got %d", r.StatusCode)
	}
	sidecar.artifactUploader.MaxBytes = 1024

	// 7. Presigned URL query parameters MUST be scrubbed from error response
	r, raw = doPost(true, map[string]any{
		"path":       "preview.png",
		"upload_url": presignedSrv.URL + "/fail/preview.png?X-Amz-Signature=NEVER_LEAK_THIS_SIG",
	})
	if r.StatusCode < 500 {
		t.Fatalf("expected 5xx on upstream S3 error, got %d %s", r.StatusCode, string(raw))
	}
	if strings.Contains(string(raw), "NEVER_LEAK_THIS_SIG") {
		t.Fatalf("SECURITY VIOLATION: presigned signature leaked in HTTP error response: %s", string(raw))
	}

	// 8. POST /artifacts/list-dir: 401 unauth, 400 escape/symlink, 404 missing, 200 filtered & capped.
	doListDir := func(withAuth bool, payload map[string]any) (*http.Response, []byte) {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/artifacts/list-dir", bytes.NewReader(b))
		if withAuth {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp, body
	}

	if err := os.WriteFile(filepath.Join(wsDir, "adir", "mesh.glb"), []byte("glb-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, "adir", "demo.mp4"), []byte("mp4-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, "adir", "report.json"), []byte(`{"status":"pass"}`), 0o644); err != nil {
		t.Fatal(err)
	}

	r, _ = doListDir(false, map[string]any{"dir": "adir"})
	if r.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on unauth /artifacts/list-dir, got %d", r.StatusCode)
	}
	r, _ = doListDir(true, map[string]any{"dir": "../outside"})
	if r.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on traversal /artifacts/list-dir, got %d", r.StatusCode)
	}
	if runtime.GOOS != "windows" {
		if err := os.Symlink(outsideDir, filepath.Join(wsDir, "escape-dir")); err != nil {
			t.Fatal(err)
		}
		r, _ = doListDir(true, map[string]any{"dir": "escape-dir"})
		if r.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 on symlink escape /artifacts/list-dir, got %d", r.StatusCode)
		}
	}
	r, _ = doListDir(true, map[string]any{"dir": "no-such-dir"})
	if r.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 on missing /artifacts/list-dir, got %d", r.StatusCode)
	}

	r, raw = doListDir(true, map[string]any{
		"dir":        "adir",
		"extensions": []string{".glb", ".mp4"},
		"max_files":  10,
	})
	if r.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /artifacts/list-dir, got %d %s", r.StatusCode, string(raw))
	}
	if !strings.Contains(string(raw), `"model/gltf-binary"`) || !strings.Contains(string(raw), `"video/mp4"`) || strings.Contains(string(raw), "report.json") {
		t.Fatalf("unexpected /artifacts/list-dir body: %s", string(raw))
	}
}
