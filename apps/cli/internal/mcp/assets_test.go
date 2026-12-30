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

func TestAssetRoundTrip(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(root, "input")
	sub := filepath.Join(source, "Assets")
	if err := os.MkdirAll(sub, 0755); err != nil {
		t.Fatal(err)
	}
	payload := []byte{0, 1, 2, 255}
	name := "水.prefab.meta"
	if err := os.WriteFile(filepath.Join(sub, name), payload, 0644); err != nil {
		t.Fatal(err)
	}
	var url string
	var entry map[string]any
	var put []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/blob" {
			if r.Header.Get("Authorization") != "" {
				t.Error("board token leaked to storage")
			}
			if r.Method == "PUT" {
				put, _ = io.ReadAll(r.Body)
			} else {
				w.Write(put)
			}
			return
		}
		if r.Header.Get("Authorization") != "Bearer exb_asset" {
			t.Error("missing worker auth")
		}
		var b map[string]any
		if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
			t.Error(err)
		}
		if _, ok := b["source"]; ok {
			t.Error("local path sent to server")
		}
		switch r.URL.Path {
		case "/api/v1/assets/prepare":
			entry = b["files"].([]any)[0].(map[string]any)
			if entry["path"] != "Assets/"+name || entry["role"] != "source" {
				t.Errorf("%v", entry)
			}
			entry["upload_url"] = url + "/blob"
			json.NewEncoder(w).Encode(map[string]any{"files": []any{entry}})
		case "/api/v1/assets/publish":
			if !bytes.Equal(put, payload) {
				t.Errorf("invalid bytes: %v", put)
			}
			io.WriteString(w, `{"id":"ast_example","version":1}`)
		case "/api/v1/assets/download":
			entry["url"] = url + "/blob"
			json.NewEncoder(w).Encode(map[string]any{"id": "ast_example", "version": 1, "files": []any{entry}})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	url = srv.URL
	s := NewServer(Options{SessionPath: filepath.Join(root, "no-session"), HTTPClient: srv.Client(), Getenv: func(k string) string {
		return map[string]string{"EXORIG_BOARD_TOKEN": "exb_asset", "EXORIG_BOARD_API_URL": url}[k]
	}})
	count := 0
	for _, tool := range s.listTools() {
		if strings.HasPrefix(tool.Name, "exorig_asset_") {
			count++
		}
	}
	if count != 13 {
		t.Fatalf("expected 13 asset tools, got %d", count)
	}
	ctx := context.Background()
	_, err := s.dispatchTool(ctx, "exorig_asset_upload", map[string]any{"name": "water", "type": "unity", "source": source, "roles": map[string]any{"Assets/" + name: "source"}})
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(root, "result")
	download := map[string]any{"id": "ast_example", "version": 1, "destination": dest}
	if _, err = s.dispatchTool(ctx, "exorig_asset_download", download); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(dest, "Assets", name))
	if err != nil || !bytes.Equal(data, payload) {
		t.Fatalf("restored %v: %v", data, err)
	}
	if _, err = s.dispatchTool(ctx, "exorig_asset_download", download); err == nil {
		t.Fatal("overwrote existing directory")
	}
}
