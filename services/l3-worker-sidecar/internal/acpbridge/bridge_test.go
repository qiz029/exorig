package acpbridge

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/exorig/l3-worker-sidecar/internal/creds"
	"github.com/gorilla/websocket"
)

// TestHelperAcpAdapter runs inside a subprocess during TestBridgeStdioToWebSocket
// to emulate a newline-delimited JSON-RPC 2.0 ACP adapter over stdio.
func TestHelperAcpAdapter(t *testing.T) {
	if os.Getenv("EXORIG_TEST_ACP_HELPER") != "1" {
		return
	}
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      json.RawMessage `json:"id"`
			Method  string          `json:"method"`
			Params  json.RawMessage `json:"params"`
		}
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			continue
		}
		var resp any
		switch req.Method {
		case "initialize":
			resp = map[string]any{
				"jsonrpc": "2.0",
				"id":      json.RawMessage(req.ID),
				"result": map[string]any{
					"protocolVersion": 1,
					"agentCapabilities": map[string]any{
						"loadSession": true,
					},
				},
			}
		case "session/new":
			resp = map[string]any{
				"jsonrpc": "2.0",
				"id":      json.RawMessage(req.ID),
				"result": map[string]any{
					"sessionId":      "sess-helper-001",
					"hasOAuthEnv":    os.Getenv("CLAUDE_CODE_OAUTH_TOKEN") != "",
					"hasAuthFileEnv": os.Getenv("ANTIGRAVITY_AUTH_FILE") != "",
				},
			}
		default:
			resp = map[string]any{
				"jsonrpc": "2.0",
				"id":      json.RawMessage(req.ID),
				"result": map[string]any{
					"echoMethod": req.Method,
				},
			}
		}
		out, _ := json.Marshal(resp)
		fmt.Println(string(out))
	}
	os.Exit(0)
}

func TestResolveBuiltinProfiles(t *testing.T) {
	for _, name := range []string{"claude-code", "codex", "antigravity"} {
		p, err := ResolveProfile(name)
		if err != nil {
			t.Fatalf("expected profile %q to resolve: %v", name, err)
		}
		if p.Command == "" {
			t.Fatalf("profile %q has empty command", name)
		}
	}
	if _, err := ResolveProfile("unknown-agent"); err == nil {
		t.Fatal("expected error for unknown profile")
	}
}

func TestBuildAgentCommandProfiles(t *testing.T) {
	noEnv := func(string) string { return "" }

	claudeSpec, err := BuildAgentCommand("claude-code", "fix tests", noEnv)
	if err != nil || claudeSpec.Executable != "claude" || len(claudeSpec.Args) < 5 || claudeSpec.Args[0] != "-p" || claudeSpec.Args[1] != "fix tests" {
		t.Fatalf("unexpected claude-code command: %+v err=%v", claudeSpec, err)
	}

	codexSpec, err := BuildAgentCommand("codex", "fix tests", noEnv)
	if err != nil || codexSpec.Executable != "codex" || len(codexSpec.Args) < 3 || codexSpec.Args[0] != "exec" {
		t.Fatalf("unexpected codex command: %+v err=%v", codexSpec, err)
	}

	agSpec, err := BuildAgentCommand("antigravity", "fix tests", func(k string) string {
		if k == "EXORIG_ANTIGRAVITY_CMD" {
			return "/opt/bin/antigravity --headless"
		}
		return ""
	})
	if err != nil || agSpec.Executable != "/opt/bin/antigravity" || len(agSpec.Args) != 2 || agSpec.Args[0] != "--headless" || agSpec.Args[1] != "fix tests" {
		t.Fatalf("unexpected antigravity command: %+v err=%v", agSpec, err)
	}
}

func TestBuildAgentCommandWithResume(t *testing.T) {
	noEnv := func(string) string { return "" }

	claudeSpec, err := BuildAgentCommandWithResume("claude-code", "continue work", "sess-claude-42", noEnv)
	if err != nil {
		t.Fatalf("claude resume failed: %v", err)
	}
	wantClaude := []string{"-p", "continue work", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", "--resume", "sess-claude-42"}
	if claudeSpec.Executable != "claude" || !reflect.DeepEqual(claudeSpec.Args, wantClaude) {
		t.Fatalf("unexpected claude resume spec: %+v want args=%v", claudeSpec, wantClaude)
	}

	codexSpec, err := BuildAgentCommandWithResume("codex", "continue work", "thread-codex-99", noEnv)
	if err != nil {
		t.Fatalf("codex resume failed: %v", err)
	}
	wantCodex := []string{
		"exec", "resume", "thread-codex-99",
		"--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox",
		"continue work",
	}
	if codexSpec.Executable != "codex" || !reflect.DeepEqual(codexSpec.Args, wantCodex) {
		t.Fatalf("unexpected codex resume spec: %+v want args=%v", codexSpec, wantCodex)
	}
	for _, a := range codexSpec.Args {
		if a == "--full-auto" {
			t.Fatalf("codex resume MUST NOT include removed --full-auto flag: %v", codexSpec.Args)
		}
	}

	codexFresh, err := BuildAgentCommand("codex", "initial task", noEnv)
	if err != nil {
		t.Fatalf("codex fresh failed: %v", err)
	}
	wantCodexFresh := []string{
		"exec",
		"--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox",
		"initial task",
	}
	if !reflect.DeepEqual(codexFresh.Args, wantCodexFresh) {
		t.Fatalf("unexpected codex fresh spec: %+v want args=%v", codexFresh, wantCodexFresh)
	}

	agSpec, err := BuildAgentCommandWithResume("antigravity", "continue work", "ag-77", noEnv)
	if err != nil {
		t.Fatalf("antigravity resume failed: %v", err)
	}
	wantAG := []string{"--resume", "ag-77", "continue work"}
	if agSpec.Executable != "antigravity" || !reflect.DeepEqual(agSpec.Args, wantAG) {
		t.Fatalf("unexpected antigravity resume spec: %+v want args=%v", agSpec, wantAG)
	}
}

func TestBuildAgentCommandModelAndEffortFlags(t *testing.T) {
	noEnv := func(string) string { return "" }

	claudeSpec, err := BuildAgentCommandWithOptions("claude-code", "refactor", AgentCommandOptions{
		NativeSessionID: "c-sess-1",
		Model:           "claude-opus-4-7",
		Effort:          "max",
	}, noEnv)
	if err != nil {
		t.Fatalf("claude options failed: %v", err)
	}
	wantClaude := []string{
		"-p", "refactor",
		"--output-format", "stream-json",
		"--verbose",
		"--dangerously-skip-permissions",
		"--model", "claude-opus-4-7",
		"--effort", "max",
		"--resume", "c-sess-1",
	}
	if !reflect.DeepEqual(claudeSpec.Args, wantClaude) {
		t.Fatalf("unexpected claude model/effort args: %v want %v", claudeSpec.Args, wantClaude)
	}

	codexSpec, err := BuildAgentCommandWithOptions("codex", "refactor", AgentCommandOptions{
		NativeSessionID: "t-codex-1",
		Model:           "gpt-5.4",
		Effort:          "xhigh",
	}, noEnv)
	if err != nil {
		t.Fatalf("codex options failed: %v", err)
	}
	wantCodex := []string{
		"exec", "resume", "t-codex-1",
		"--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox",
		"-m", "gpt-5.4",
		"-c", "model_reasoning_effort=xhigh",
		"refactor",
	}
	if !reflect.DeepEqual(codexSpec.Args, wantCodex) {
		t.Fatalf("unexpected codex model/effort args: %v want %v", codexSpec.Args, wantCodex)
	}

	agSpec, err := BuildAgentCommandWithOptions("antigravity", "refactor", AgentCommandOptions{
		NativeSessionID: "ag-9",
		Model:           "gemini-2.5-pro",
		Effort:          "high",
	}, noEnv)
	if err != nil {
		t.Fatalf("antigravity options failed: %v", err)
	}
	wantAG := []string{"--model", "gemini-2.5-pro", "--resume", "ag-9", "refactor"}
	if !reflect.DeepEqual(agSpec.Args, wantAG) {
		t.Fatalf("unexpected antigravity args: %v want %v", agSpec.Args, wantAG)
	}
	wantEnv := []string{"EXORIG_MODEL=gemini-2.5-pro", "EXORIG_EFFORT=high"}
	if !reflect.DeepEqual(agSpec.ExtraEnv, wantEnv) {
		t.Fatalf("unexpected antigravity extra env: %v want %v", agSpec.ExtraEnv, wantEnv)
	}

	if _, err := BuildAgentCommandWithOptions("claude-code", "x", AgentCommandOptions{Effort: "invalid"}, noEnv); err == nil {
		t.Fatal("expected invalid claude effort to fail")
	}
	if _, err := BuildAgentCommandWithOptions("codex", "x", AgentCommandOptions{Effort: "invalid"}, noEnv); err == nil {
		t.Fatal("expected invalid codex effort to fail")
	}
}

func TestDecoupledSubprocessSurvivesWSDisconnectAndReplaysOnReconnect(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script fake CLI test runs on unix")
	}

	stateDir := t.TempDir()
	workDir := t.TempDir()
	markerFile := filepath.Join(workDir, "completed.marker")
	fakeClaude := filepath.Join(t.TempDir(), "slow-claude.sh")
	script := fmt.Sprintf(`#!/bin/sh
echo '{"type":"system","subtype":"init","session_id":"claude-decoupled-1"}'
sleep 0.35
echo '{"type":"result","subtype":"success","result":"finished after disconnect"}'
echo "done" > %q
`, markerFile)
	if err := os.WriteFile(fakeClaude, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("EXORIG_CLAUDE_CMD", fakeClaude)

	bridge, err := New(Config{
		Profile:  "claude-code",
		WorkDir:  workDir,
		StateDir: stateDir,
	})
	if err != nil {
		t.Fatalf("New bridge failed: %v", err)
	}
	defer bridge.Close()

	srv := httptest.NewServer(bridge)
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	// Connection #1: create session, start prompt, wait for first streamed chunk, then abruptly close WS!
	conn1, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial 1 failed: %v", err)
	}
	if err := conn1.WriteMessage(websocket.TextMessage, []byte(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"profile":"claude-code"}}`)); err != nil {
		t.Fatal(err)
	}
	_, rawNew, err := conn1.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	var newResp struct {
		Result struct {
			SessionID string `json:"sessionId"`
		} `json:"result"`
	}
	_ = json.Unmarshal(rawNew, &newResp)
	sessID := newResp.Result.SessionID
	if sessID == "" {
		t.Fatalf("missing sessionId: %s", string(rawNew))
	}

	promptReq, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": sessID,
			"prompt":    "long running job",
		},
	})
	if err := conn1.WriteMessage(websocket.TextMessage, promptReq); err != nil {
		t.Fatal(err)
	}

	// Read the first session/update frame to confirm subprocess started, then disconnect immediately.
	_, firstFrame, err := conn1.ReadMessage()
	if err != nil {
		t.Fatalf("read first update failed: %v", err)
	}
	if !strings.Contains(string(firstFrame), "claude-decoupled-1") {
		t.Fatalf("expected init frame before disconnect, got %s", string(firstFrame))
	}
	_ = conn1.Close()

	// Wait until the decoupled subprocess finishes and writes markerFile despite WS disconnect.
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		snap, ok := bridge.GetSessionSnapshot(sessID)
		if ok && !snap.Running && snap.LastResult != nil {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	if _, err := os.Stat(markerFile); err != nil {
		t.Fatalf("expected decoupled subprocess to complete and write marker file after WS disconnect: %v", err)
	}

	snap, ok := bridge.GetSessionSnapshot(sessID)
	if !ok {
		t.Fatalf("expected session snapshot for %s", sessID)
	}
	if snap.Running || snap.ExitCode != 0 || snap.NativeSessionID != "claude-decoupled-1" {
		t.Fatalf("unexpected completed snapshot: %+v", snap)
	}
	if len(snap.Events) < 2 {
		t.Fatalf("expected at least 2 buffered events, got %d", len(snap.Events))
	}

	// Connection #2: reconnect with session/load and confirm buffered session/update events are replayed!
	conn2, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial 2 failed: %v", err)
	}
	defer conn2.Close()

	loadReq, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      10,
		"method":  "session/load",
		"params":  map[string]any{"sessionId": sessID},
	})
	if err := conn2.WriteMessage(websocket.TextMessage, loadReq); err != nil {
		t.Fatal(err)
	}
	_, loadRaw, err := conn2.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(loadRaw), `"loaded":true`) || !strings.Contains(string(loadRaw), `"claude-decoupled-1"`) {
		t.Fatalf("unexpected session/load response: %s", string(loadRaw))
	}

	var replayed []string
	_ = conn2.SetReadDeadline(time.Now().Add(2 * time.Second))
	for len(replayed) < 2 {
		_, ev, err := conn2.ReadMessage()
		if err != nil {
			t.Fatalf("expected replayed buffered events, got %v err=%v", replayed, err)
		}
		replayed = append(replayed, string(ev))
	}
	joined := strings.Join(replayed, "\n")
	if !strings.Contains(joined, "claude-decoupled-1") || !strings.Contains(joined, "finished after disconnect") {
		t.Fatalf("unexpected replayed frames:\n%s", joined)
	}
}

func TestSessionCancelStopsRunningSubprocess(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script fake CLI test runs on unix")
	}

	fakeClaude := filepath.Join(t.TempDir(), "sleep-claude.sh")
	script := "#!/bin/sh\necho 'started'\nsleep 30\n"
	if err := os.WriteFile(fakeClaude, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("EXORIG_CLAUDE_CMD", fakeClaude)

	bridge, err := New(Config{Profile: "claude-code", WorkDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer bridge.Close()

	srv := httptest.NewServer(bridge)
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	_ = conn.WriteMessage(websocket.TextMessage, []byte(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{}}`))
	_, rawNew, _ := conn.ReadMessage()
	var newResp struct {
		Result struct {
			SessionID string `json:"sessionId"`
		} `json:"result"`
	}
	_ = json.Unmarshal(rawNew, &newResp)
	sessID := newResp.Result.SessionID

	promptReq, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "session/prompt",
		"params":  map[string]any{"sessionId": sessID, "prompt": "sleep forever"},
	})
	_ = conn.WriteMessage(websocket.TextMessage, promptReq)

	// Wait for initial 'started' chunk so subprocess is running.
	_, _, err = conn.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}

	cancelReq, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "session/cancel",
		"params":  map[string]any{"sessionId": sessID},
	})
	_ = conn.WriteMessage(websocket.TextMessage, cancelReq)

	var sawCancelAck, sawCancelledPrompt bool
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	for !sawCancelAck || !sawCancelledPrompt {
		_, frame, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("read after session/cancel failed: %v", err)
		}
		s := string(frame)
		if strings.Contains(s, `"cancelled":true`) {
			sawCancelAck = true
		}
		if strings.Contains(s, `"stopReason":"cancelled"`) {
			sawCancelledPrompt = true
		}
	}
}

func TestNativeSessionPersistenceAndAutoResumeAcrossRestart(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script fake CLI test runs on unix")
	}

	stateDir := t.TempDir()
	workDir := t.TempDir()
	argsLog := filepath.Join(t.TempDir(), "args.log")

	fakeClaude := filepath.Join(t.TempDir(), "claude-resume.sh")
	claudeScript := fmt.Sprintf(`#!/bin/sh
echo "CLAUDE_ARGS:$*" >> %q
echo '{"type":"system","subtype":"init","session_id":"claude-native-777"}'
echo '{"type":"result","subtype":"success","result":"ok"}'
`, argsLog)
	if err := os.WriteFile(fakeClaude, []byte(claudeScript), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("EXORIG_CLAUDE_CMD", fakeClaude)

	fakeCodex := filepath.Join(t.TempDir(), "codex-resume.sh")
	codexScript := fmt.Sprintf(`#!/bin/sh
echo "CODEX_ARGS:$*" >> %q
echo '{"type":"thread.started","thread_id":"codex-thread-888"}'
echo '{"type":"turn.completed"}'
`, argsLog)
	if err := os.WriteFile(fakeCodex, []byte(codexScript), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("EXORIG_CODEX_CMD", fakeCodex)

	runPrompt := func(b *Bridge, sessID, profile, prompt string) string {
		t.Helper()
		srv := httptest.NewServer(b)
		defer srv.Close()
		wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
		conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()

		if sessID == "" {
			newReq, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      1,
				"method":  "session/new",
				"params":  map[string]any{"profile": profile},
			})
			_ = conn.WriteMessage(websocket.TextMessage, newReq)
			_, raw, err := conn.ReadMessage()
			if err != nil {
				t.Fatal(err)
			}
			var r struct {
				Result struct {
					SessionID string `json:"sessionId"`
				} `json:"result"`
			}
			_ = json.Unmarshal(raw, &r)
			sessID = r.Result.SessionID
		}

		pReq, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      2,
			"method":  "session/prompt",
			"params":  map[string]any{"sessionId": sessID, "profile": profile, "prompt": prompt},
		})
		_ = conn.WriteMessage(websocket.TextMessage, pReq)
		for {
			_, frame, err := conn.ReadMessage()
			if err != nil {
				t.Fatalf("read prompt frame failed: %v", err)
			}
			var m map[string]any
			_ = json.Unmarshal(frame, &m)
			if m["method"] == "session/update" {
				continue
			}
			break
		}
		return sessID
	}

	// Bridge #1 (original container): Turn 1 captures Claude session_id and Codex thread_id.
	bridge1, err := New(Config{Profile: "claude-code", WorkDir: workDir, StateDir: stateDir})
	if err != nil {
		t.Fatal(err)
	}
	claudeSessID := runPrompt(bridge1, "", "claude-code", "turn one")
	codexSessID := runPrompt(bridge1, "", "codex", "codex turn one")
	bridge1.Close()

	// Verify agent-sessions.json exists on disk with both native IDs.
	persistedPath := filepath.Join(stateDir, agentSessionsFilename)
	persistedBytes, err := os.ReadFile(persistedPath)
	if err != nil {
		t.Fatalf("expected persisted %s: %v", persistedPath, err)
	}
	if !strings.Contains(string(persistedBytes), "claude-native-777") || !strings.Contains(string(persistedBytes), "codex-thread-888") {
		t.Fatalf("unexpected agent-sessions.json content:\n%s", string(persistedBytes))
	}

	// Bridge #2 (simulating a brand-new container after tar.zst snapshot restore!):
	// Turn 2 must automatically pass `--resume claude-native-777` and `exec resume codex-thread-888`.
	bridge2, err := New(Config{Profile: "claude-code", WorkDir: workDir, StateDir: stateDir})
	if err != nil {
		t.Fatal(err)
	}
	defer bridge2.Close()

	runPrompt(bridge2, claudeSessID, "claude-code", "turn two")
	runPrompt(bridge2, codexSessID, "codex", "codex turn two")

	loggedArgs, err := os.ReadFile(argsLog)
	if err != nil {
		t.Fatal(err)
	}
	logStr := string(loggedArgs)
	if !strings.Contains(logStr, "CLAUDE_ARGS:-p turn two --output-format stream-json --verbose --dangerously-skip-permissions --resume claude-native-777") {
		t.Fatalf("expected Claude turn 2 to auto-pass --resume claude-native-777, got:\n%s", logStr)
	}
	if !strings.Contains(logStr, "CODEX_ARGS:exec resume codex-thread-888 --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox codex turn two") {
		t.Fatalf("expected Codex turn 2 to auto-pass exec resume codex-thread-888 without --full-auto, got:\n%s", logStr)
	}
}

func TestSessionModelEffortPersistenceAndAuthErrorDetection(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script fake CLI test runs on unix")
	}

	stateDir := t.TempDir()
	workDir := t.TempDir()
	argsLog := filepath.Join(t.TempDir(), "model-args.log")

	// 1. Model & effort persisted on session/new and overridable per prompt.
	fakeClaude := filepath.Join(t.TempDir(), "claude-model.sh")
	claudeScript := fmt.Sprintf(`#!/bin/sh
echo "ARGS:$*" >> %q
echo '{"type":"system","subtype":"init","session_id":"claude-m-1"}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}'
`, argsLog)
	if err := os.WriteFile(fakeClaude, []byte(claudeScript), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("EXORIG_CLAUDE_CMD", fakeClaude)

	bridge, err := New(Config{Profile: "claude-code", WorkDir: workDir, StateDir: stateDir})
	if err != nil {
		t.Fatal(err)
	}
	defer bridge.Close()

	srv := httptest.NewServer(bridge)
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	_ = conn.WriteMessage(websocket.TextMessage, []byte(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"profile":"claude-code","model":"claude-sonnet-4-6","effort":"medium"}}`))
	_, rawNew, err := conn.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	var newResp struct {
		Result struct {
			SessionID string `json:"sessionId"`
			Model     string `json:"model"`
			Effort    string `json:"effort"`
		} `json:"result"`
	}
	_ = json.Unmarshal(rawNew, &newResp)
	if newResp.Result.Model != "claude-sonnet-4-6" || newResp.Result.Effort != "medium" {
		t.Fatalf("expected model/effort echoed in session/new, got %s", string(rawNew))
	}

	sendPromptAndWait := func(id int, params map[string]any) map[string]any {
		t.Helper()
		b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": "session/prompt", "params": params})
		if err := conn.WriteMessage(websocket.TextMessage, b); err != nil {
			t.Fatal(err)
		}
		for {
			_, frame, err := conn.ReadMessage()
			if err != nil {
				t.Fatal(err)
			}
			var msg map[string]any
			_ = json.Unmarshal(frame, &msg)
			if msg["method"] == "session/update" {
				continue
			}
			res, _ := msg["result"].(map[string]any)
			return res
		}
	}

	// Turn 1 uses persisted session defaults.
	r1 := sendPromptAndWait(2, map[string]any{"sessionId": newResp.Result.SessionID, "prompt": "turn 1"})
	if r1["stopReason"] != "end_turn" {
		t.Fatalf("expected turn 1 end_turn, got %+v", r1)
	}
	// Turn 2 overrides model & effort for this prompt.
	r2 := sendPromptAndWait(3, map[string]any{
		"sessionId": newResp.Result.SessionID,
		"prompt":    "turn 2",
		"model":     "claude-opus-4-7",
		"effort":    "max",
	})
	if r2["stopReason"] != "end_turn" {
		t.Fatalf("expected turn 2 end_turn, got %+v", r2)
	}

	argsBytes, err := os.ReadFile(argsLog)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(argsBytes), "--model claude-sonnet-4-6 --effort medium") {
		t.Fatalf("expected turn 1 session default model/effort flags, got:\n%s", string(argsBytes))
	}
	if !strings.Contains(string(argsBytes), "--model claude-opus-4-7 --effort max --resume claude-m-1") {
		t.Fatalf("expected turn 2 override model/effort flags + resume, got:\n%s", string(argsBytes))
	}

	// 2. Auth failure / is_error=true with exit code 0 MUST force stopReason="error" and exitCode != 0!
	fakeAuthFail := filepath.Join(t.TempDir(), "claude-auth-fail.sh")
	authFailScript := "#!/bin/sh\necho '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":true,\"result\":\"Not logged in · Please run /login\"}'\nexit 0\n"
	if err := os.WriteFile(fakeAuthFail, []byte(authFailScript), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("EXORIG_CLAUDE_CMD", fakeAuthFail)

	r3 := sendPromptAndWait(4, map[string]any{"sessionId": newResp.Result.SessionID, "prompt": "auth fail turn"})
	if r3["stopReason"] != "error" {
		t.Fatalf("expected stopReason=error on Not logged in / is_error=true, got %+v", r3)
	}
	if exitCode, _ := r3["exitCode"].(float64); exitCode == 0 {
		t.Fatalf("expected non-zero exitCode when is_error=true, got %+v", r3)
	}
	if errMsg, _ := r3["error"].(string); !strings.Contains(errMsg, "Not logged in") {
		t.Fatalf("expected error detail containing 'Not logged in', got %+v", r3)
	}

	// 3. Direct unit check on detectAgentOutputError for CLI & auth markers.
	if msg := detectAgentOutputError("", "error: unexpected argument '--full-auto' found"); !strings.Contains(msg, "unexpected argument") {
		t.Fatalf("expected unexpected argument error detection, got %q", msg)
	}
	if msg := detectAgentOutputError("Invalid API key · Fix external API key", ""); !strings.Contains(msg, "Invalid API key") {
		t.Fatalf("expected Invalid API key error detection, got %q", msg)
	}
	if msg := detectAgentOutputError(`{"type":"result","subtype":"error_during_execution","result":"failed"}`, ""); msg == "" {
		t.Fatal("expected error_* subtype detection")
	}
	if msg := detectAgentOutputError(`{"type":"result","subtype":"success","is_error":false,"result":"All tests passed"}`, ""); msg != "" {
		t.Fatalf("unexpected error detected for clean result: %q", msg)
	}
}

func TestBridgeStdioToWebSocket(t *testing.T) {
	bridge, err := New(Config{
		Command:   os.Args[0],
		Args:      []string{"-test.run=TestHelperAcpAdapter"},
		Env:       []string{"EXORIG_TEST_ACP_HELPER=1"},
		AuthToken: "sidecar-test-token",
	})
	if err != nil {
		t.Fatalf("New bridge failed: %v", err)
	}

	srv := httptest.NewServer(bridge)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	// 1. Unauthenticated connection must be rejected with 401.
	_, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err == nil {
		t.Fatal("expected unauthenticated dial to fail")
	}
	if resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 Unauthorized, got %v", resp)
	}

	// 2. Authenticated connection proxies JSON-RPC initialize and session/new.
	headers := http.Header{}
	headers.Set("Authorization", "Bearer sidecar-test-token")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, headers)
	if err != nil {
		t.Fatalf("authenticated dial failed: %v", err)
	}
	defer conn.Close()

	initReq := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}`
	if err := conn.WriteMessage(websocket.TextMessage, []byte(initReq)); err != nil {
		t.Fatalf("write initialize: %v", err)
	}
	_, raw, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read initialize response: %v", err)
	}
	var initResp struct {
		ID     int `json:"id"`
		Result struct {
			AgentCapabilities struct {
				LoadSession bool `json:"loadSession"`
			} `json:"agentCapabilities"`
		} `json:"result"`
	}
	if err := json.Unmarshal(raw, &initResp); err != nil {
		t.Fatalf("unmarshal initialize response: %v", err)
	}
	if initResp.ID != 1 || !initResp.Result.AgentCapabilities.LoadSession {
		t.Fatalf("unexpected initialize response: %s", string(raw))
	}

	newReq := `{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/workspace"}}`
	if err := conn.WriteMessage(websocket.TextMessage, []byte(newReq)); err != nil {
		t.Fatalf("write session/new: %v", err)
	}
	_, raw2, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read session/new response: %v", err)
	}
	if !strings.Contains(string(raw2), "sess-helper-001") {
		t.Fatalf("expected sessionId in response, got %s", string(raw2))
	}
}

func TestBridgeInjectsAndCleansUpCredentials(t *testing.T) {
	home := t.TempDir()
	bridge, err := New(Config{
		Command: os.Args[0],
		Args:    []string{"-test.run=TestHelperAcpAdapter"},
		Env:     []string{"EXORIG_TEST_ACP_HELPER=1"},
		Credential: &creds.Payload{
			Provider:       creds.ProviderGoogle,
			AuthMode:       creds.AuthModeAuthBundle,
			AuthBundleJSON: `{"access_token":"bridge-secret-token"}`,
			HomeDir:        home,
		},
	})
	if err != nil {
		t.Fatalf("New bridge failed: %v", err)
	}

	srv := httptest.NewServer(bridge)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial failed: %v", err)
	}

	newReq := `{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/workspace"}}`
	if err := conn.WriteMessage(websocket.TextMessage, []byte(newReq)); err != nil {
		t.Fatalf("write session/new: %v", err)
	}
	_, raw, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read session/new response: %v", err)
	}
	if !strings.Contains(string(raw), `"hasAuthFileEnv":true`) {
		t.Fatalf("expected ANTIGRAVITY_AUTH_FILE env to be injected, got %s", string(raw))
	}

	credsPath := filepath.Join(home, ".gemini", "oauth_creds.json")
	if _, err := os.Stat(credsPath); err != nil {
		t.Fatalf("expected credential file to exist while session active: %v", err)
	}

	_ = conn.Close()

	// Wait briefly for bridge proxyConnection defer Cleanup() to remove 0600 file.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(credsPath); os.IsNotExist(err) {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("expected credential file %s to be scrubbed and removed on bridge shutdown", credsPath)
}
