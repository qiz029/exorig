package acpbridge

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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
