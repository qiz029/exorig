package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/exorig/cli/internal/api"
)

func TestWave40RemoteMcpServerListMCPTool(t *testing.T) {
	var sawAuth string
	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/mcp-servers" {
			sawAuth = r.Header.Get("Authorization")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"servers": []api.RemoteMcpServer{
					{
						Name:        "linear",
						EndpointURL: "https://mcp.linear.app/mcp",
						Transport:   "streamable-http",
						AuthScheme:  "bearer",
						HasSecret:   true,
						SecretHint:  "••••9012",
						Enabled:     true,
						ProxyURL:    srvURL + "/api/v1/mcp-proxy/linear",
					},
				},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	srvURL = srv.URL

	s := NewServer(Options{
		SessionPath: filepath.Join(t.TempDir(), "no-session.json"),
		HTTPClient:  srv.Client(),
		Getenv: func(k string) string {
			switch k {
			case "EXORIG_BOARD_TOKEN":
				return "exb_mcp_list_tok"
			case "EXORIG_BOARD_API_URL":
				return srv.URL
			default:
				return ""
			}
		},
	})

	// 1. Verify exorig_mcp_server_list is registered in tools/list
	found := false
	for _, td := range s.listTools() {
		if td.Name == "exorig_mcp_server_list" {
			found = true
			if td.InputSchema == nil || td.InputSchema["type"] != "object" {
				t.Fatalf("invalid InputSchema: %+v", td.InputSchema)
			}
		}
	}
	if !found {
		t.Fatalf("expected exorig_mcp_server_list to be registered in tools/list")
	}

	// 2. Call exorig_mcp_server_list via JSON-RPC stdio
	reqBytes, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "exorig_mcp_server_list",
			"arguments": map[string]any{},
		},
	})
	var outBuf bytes.Buffer
	if err := s.Serve(context.Background(), bytes.NewReader(append(reqBytes, '\n')), &outBuf); err != nil {
		t.Fatalf("Serve failed: %v", err)
	}
	var resp struct {
		Result callToolResult `json:"result"`
		Error  *rpcError      `json:"error"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(outBuf.Bytes()), &resp); err != nil {
		t.Fatalf("unmarshal response: %v (%s)", err, outBuf.String())
	}
	if resp.Error != nil || resp.Result.IsError {
		t.Fatalf("unexpected error: rpcErr=%+v result=%+v", resp.Error, resp.Result)
	}
	if sawAuth != "Bearer exb_mcp_list_tok" {
		t.Fatalf("expected EXORIG_BOARD_TOKEN auth, got %q", sawAuth)
	}
	text := resp.Result.Content[0].Text
	if !strings.Contains(text, `"name": "linear"`) || !strings.Contains(text, "/api/v1/mcp-proxy/linear") {
		t.Fatalf("unexpected tool output:\n%s", text)
	}
}
