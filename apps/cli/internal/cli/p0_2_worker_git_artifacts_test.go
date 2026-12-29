package cli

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

func TestP02GitCredentialHelperProtocolZeroLeak(t *testing.T) {
	var capturedAuth string
	var capturedPath string
	var capturedBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedAuth = r.Header.Get("Authorization")
		capturedPath = r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&capturedBody)
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"username":       "x-access-token",
			"token":          "ghs_ephemeral_read_only_123",
			"expires_in_sec": 300,
		})
	}))
	defer srv.Close()

	missingSession := filepath.Join(t.TempDir(), "no-session.json")
	env := map[string]string{
		"EXORIG_BOARD_TOKEN":   "exb_worker_tok_99",
		"EXORIG_BOARD_API_URL": srv.URL,
		"EXORIG_WORKER_ID":     "wrk-self-02",
	}

	// 1. store & erase are silent no-ops (no network calls, no stdout/stderr output)
	for _, op := range []string{"store", "erase"} {
		var out, errOut bytes.Buffer
		deps := Dependencies{
			In:          strings.NewReader("protocol=https\nhost=github.com\nusername=x-access-token\npassword=secret\n\n"),
			Out:         &out,
			ErrOut:      &errOut,
			SessionPath: missingSession,
			HTTPClient:  srv.Client(),
			Getenv:      func(k string) string { return env[k] },
		}
		if err := Execute(context.Background(), []string{"git-credential", op}, deps); err != nil {
			t.Fatalf("git-credential %s failed: %v", op, err)
		}
		if out.Len() != 0 || errOut.Len() != 0 {
			t.Fatalf("git-credential %s must be silent, got out=%q err=%q", op, out.String(), errOut.String())
		}
	}
	if capturedPath != "" {
		t.Fatalf("store/erase must not call API, got %q", capturedPath)
	}

	// 2. get exchanges EXORIG_BOARD_TOKEN for ephemeral fetch-only token on stdout only
	var out, errOut bytes.Buffer
	deps := Dependencies{
		In:          strings.NewReader("protocol=https\nhost=github.com\npath=acme/core-service.git\n\n"),
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: missingSession,
		HTTPClient:  srv.Client(),
		Getenv:      func(k string) string { return env[k] },
	}
	if err := Execute(context.Background(), []string{"git-credential", "get"}, deps); err != nil {
		t.Fatalf("git-credential get failed: %v", err)
	}
	if capturedPath != "/api/v1/workers/wrk-self-02/git-credential" {
		t.Fatalf("unexpected path: %q", capturedPath)
	}
	if capturedAuth != "Bearer exb_worker_tok_99" {
		t.Fatalf("unexpected auth header: %q", capturedAuth)
	}
	if capturedBody["operation"] != "fetch" || capturedBody["host"] != "github.com" || capturedBody["repo_url"] != "https://github.com/acme/core-service.git" {
		t.Fatalf("unexpected git-credential request body: %#v", capturedBody)
	}
	wantOut := "username=x-access-token\npassword=ghs_ephemeral_read_only_123\n"
	if out.String() != wantOut {
		t.Fatalf("unexpected stdout: got %q want %q", out.String(), wantOut)
	}
	if errOut.Len() != 0 {
		t.Fatalf("expected empty stderr (no token or update notice noise), got %q", errOut.String())
	}
}

func TestP02WorkerPushAndArtifactCommandsSelfScopedZeroLogin(t *testing.T) {
	var pushPath string
	var pushAuth string
	var pushBody map[string]any
	var presignPaths []string
	var uploadedFiles []string
	var listArtifactsPath string

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-self-02/push":
			pushPath = r.URL.Path
			pushAuth = r.Header.Get("Authorization")
			_ = json.NewDecoder(r.Body).Decode(&pushBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":        "pushed",
				"branch":        "exorig/wrk-self-02",
				"commit_sha":    "abc1234",
				"files_changed": 2,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/workers/wrk-self-02/artifacts/presign":
			presignPaths = append(presignPaths, r.URL.Path)
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"key":          "artifacts/wrk-self-02/" + body["filename"],
				"filename":     body["filename"],
				"content_type": body["content_type"],
				"upload_url":   srvURL + "/s3-put/" + body["filename"],
			})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/s3-put/"):
			_, _ = io.Copy(io.Discard, r.Body)
			uploadedFiles = append(uploadedFiles, strings.TrimPrefix(r.URL.Path, "/s3-put/"))
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/workers/wrk-self-02/artifacts":
			listArtifactsPath = r.URL.Path
			_ = json.NewEncoder(w).Encode(map[string]any{
				"worker_id": "wrk-self-02",
				"artifacts": []map[string]any{
					{
						"key":          "artifacts/wrk-self-02/report.json",
						"filename":     "report.json",
						"content_type": "application/json",
						"size_bytes":   15,
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	tmpDir := t.TempDir()
	singleFile := filepath.Join(tmpDir, "report.json")
	if err := os.WriteFile(singleFile, []byte(`{"status":"ok"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	subDir := filepath.Join(tmpDir, "out")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(subDir, "shot.png"), []byte("pngdata"), 0o600); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{
		"EXORIG_BOARD_TOKEN":   "exb_worker_tok_99",
		"EXORIG_BOARD_API_URL": srv.URL,
		"EXORIG_WORKER_ID":     "wrk-self-02",
	}
	var out, errOut bytes.Buffer
	deps := Dependencies{
		Out:         &out,
		ErrOut:      &errOut,
		SessionPath: filepath.Join(tmpDir, "nonexistent-session.json"),
		HTTPClient:  srv.Client(),
		Getenv:      func(k string) string { return env[k] },
	}

	// 1. `exorig worker push` with NO <worker-id> defaults to EXORIG_WORKER_ID
	if err := Execute(context.Background(), []string{
		"worker", "push", "--branch", "exorig/wrk-self-02", "--message", "feat: finish task", "--no-pr",
	}, deps); err != nil {
		t.Fatalf("worker push without positional worker-id failed: %v", err)
	}
	if pushPath != "/api/v1/workers/wrk-self-02/push" || pushAuth != "Bearer exb_worker_tok_99" {
		t.Fatalf("unexpected push call: path=%q auth=%q", pushPath, pushAuth)
	}
	if pushBody["branch"] != "exorig/wrk-self-02" {
		t.Fatalf("unexpected push body: %#v", pushBody)
	}

	// 2. `exorig artifact upload <file>` with NO --worker defaults to EXORIG_WORKER_ID
	out.Reset()
	if err := Execute(context.Background(), []string{"artifact", "upload", singleFile}, deps); err != nil {
		t.Fatalf("artifact upload without --worker failed: %v", err)
	}

	// 3. `exorig artifact upload-dir <dir>` with NO --worker defaults to EXORIG_WORKER_ID
	out.Reset()
	if err := Execute(context.Background(), []string{"artifact", "upload-dir", subDir, "--ext", ".png"}, deps); err != nil {
		t.Fatalf("artifact upload-dir without --worker failed: %v", err)
	}

	// 4. `exorig artifact list` with NO --worker defaults to EXORIG_WORKER_ID
	out.Reset()
	if err := Execute(context.Background(), []string{"artifact", "list"}, deps); err != nil {
		t.Fatalf("artifact list without --worker failed: %v", err)
	}

	if len(presignPaths) != 2 || len(uploadedFiles) != 2 {
		t.Fatalf("expected 2 presigned artifact uploads, got presign=%v uploaded=%v", presignPaths, uploadedFiles)
	}
	if listArtifactsPath != "/api/v1/workers/wrk-self-02/artifacts" || !strings.Contains(out.String(), "report.json") {
		t.Fatalf("unexpected artifact list result: path=%q out=%q", listArtifactsPath, out.String())
	}
}
