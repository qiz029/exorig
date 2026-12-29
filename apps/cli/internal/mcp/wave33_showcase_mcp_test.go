package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWave33ShowcaseMCPTools(t *testing.T) {
	var uploadedCount int
	var approveCalls []string

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/showcase/projects/prj-mcp":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"project_id": "prj-mcp",
				"showcase": map[string]any{
					"project_id":         "prj-mcp",
					"slug":               "mcp-app",
					"published":          true,
					"agent_publish_mode": "draft_only",
					"title":              "MCP App",
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/showcase/projects/prj-mcp/media/presign":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"upload_url":   srvURL + "/s3-put/media",
				"s3_key":       "showcase/t1/prj-mcp/media/m1-shot.png",
				"media_id":     "m1",
				"content_type": "image/png",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/showcase/projects/prj-mcp/media":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"media": map[string]any{"media_id": "m1", "kind": "image", "status": "draft"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/showcase/projects/prj-mcp/releases/presign":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"upload_url":   srvURL + "/s3-put/rel",
				"s3_key":       "showcase/t1/prj-mcp/releases/r1-app.zip",
				"release_id":   "r1",
				"content_type": "application/zip",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/showcase/projects/prj-mcp/releases":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"release": map[string]any{"release_id": "r1", "version": "1.0.0", "platform": "linux", "status": "draft"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/showcase/projects/prj-mcp/posts":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"post": map[string]any{"post_id": "p1", "slug": "devlog", "title": "Devlog", "status": "draft"},
			})
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/v1/showcase/projects/prj-mcp/"):
			approveCalls = append(approveCalls, r.URL.Path)
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "published"})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/s3-put/"):
			_, _ = io.Copy(io.Discard, r.Body)
			uploadedCount++
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	tmpDir := t.TempDir()
	imgFile := filepath.Join(tmpDir, "shot.png")
	zipFile := filepath.Join(tmpDir, "app.zip")
	_ = os.WriteFile(imgFile, []byte("fake-png"), 0o600)
	_ = os.WriteFile(zipFile, []byte("fake-zip"), 0o600)

	s := NewServer(Options{
		SessionPath: filepath.Join(tmpDir, "no-session.json"),
		HTTPClient:  srv.Client(),
		Getenv: func(k string) string {
			switch k {
			case "EXORIG_BOARD_TOKEN":
				return "exb_mcp_showcase_tok"
			case "EXORIG_BOARD_API_URL":
				return srv.URL
			case "EXORIG_PROJECT_ID":
				return "prj-mcp"
			default:
				return ""
			}
		},
	})

	// 1. Verify all 5 tools are advertised in tools/list
	tools := s.listTools()
	wantTools := map[string]bool{
		"exorig_showcase_status":         false,
		"exorig_showcase_upload_media":   false,
		"exorig_showcase_upload_release": false,
		"exorig_showcase_create_post":    false,
		"exorig_showcase_approve_draft":  false,
	}
	for _, td := range tools {
		if _, ok := wantTools[td.Name]; ok {
			wantTools[td.Name] = true
		}
	}
	for name, found := range wantTools {
		if !found {
			t.Fatalf("expected MCP tool %s to be registered", name)
		}
	}

	// 2. Call all 5 tools over JSON-RPC stdio
	requests := []map[string]any{
		{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{
			"name": "exorig_showcase_status", "arguments": map[string]any{},
		}},
		{"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": map[string]any{
			"name": "exorig_showcase_upload_media", "arguments": map[string]any{"file_path": imgFile, "title": "Shot"},
		}},
		{"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": map[string]any{
			"name": "exorig_showcase_upload_release", "arguments": map[string]any{"file_path": zipFile, "version": "1.0.0", "platform": "linux"},
		}},
		{"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": map[string]any{
			"name": "exorig_showcase_create_post", "arguments": map[string]any{"title": "Devlog", "body_markdown": "Progress update"},
		}},
		{"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": map[string]any{
			"name": "exorig_showcase_approve_draft", "arguments": map[string]any{"project_id": "prj-mcp", "kind": "media", "item_id": "m1"},
		}},
		{"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": map[string]any{
			"name": "exorig_showcase_approve_draft", "arguments": map[string]any{"project_id": "prj-mcp", "kind": "release", "item_id": "r1"},
		}},
		{"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": map[string]any{
			"name": "exorig_showcase_approve_draft", "arguments": map[string]any{"project_id": "prj-mcp", "kind": "post", "item_id": "p1"},
		}},
	}
	var inBuf bytes.Buffer
	for _, r := range requests {
		b, _ := json.Marshal(r)
		inBuf.Write(b)
		inBuf.WriteByte('\n')
	}
	var outBuf bytes.Buffer
	if err := s.Serve(context.Background(), &inBuf, &outBuf); err != nil {
		t.Fatalf("Serve failed: %v", err)
	}

	lines := strings.Split(strings.TrimSpace(outBuf.String()), "\n")
	if len(lines) != len(requests) {
		t.Fatalf("expected %d responses, got %d:\n%s", len(requests), len(lines), outBuf.String())
	}
	for i, line := range lines {
		var resp struct {
			Result callToolResult `json:"result"`
			Error  *rpcError      `json:"error"`
		}
		if err := json.Unmarshal([]byte(line), &resp); err != nil {
			t.Fatalf("unmarshal response %d: %v", i, err)
		}
		if resp.Error != nil || resp.Result.IsError {
			t.Fatalf("tool call %d failed: err=%+v result=%+v", i+1, resp.Error, resp.Result)
		}
	}
	if uploadedCount != 2 {
		t.Fatalf("expected 2 presigned S3 uploads, got %d", uploadedCount)
	}
	if len(approveCalls) != 3 {
		t.Fatalf("expected 3 approve PATCH calls (media, release, post), got %v", approveCalls)
	}
}
