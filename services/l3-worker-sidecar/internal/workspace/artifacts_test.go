package workspace

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func TestArtifactUploaderStreamsPNGAndTextAndScratch(t *testing.T) {
	wsDir := t.TempDir()
	scratchDir := t.TempDir()

	// Minimal valid PNG header + bytes.
	pngData := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d}
	if err := os.MkdirAll(filepath.Join(wsDir, "renders"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, "renders", "frame.png"), pngData, 0o644); err != nil {
		t.Fatal(err)
	}

	logData := []byte("line 1: build succeeded\nline 2: all tests pass\n")
	scratchFile := filepath.Join(scratchDir, "run.log")
	if err := os.WriteFile(scratchFile, logData, 0o644); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var gotBody []byte
	var gotContentType string
	var gotContentLength int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut {
			http.Error(w, "expected PUT", http.StatusMethodNotAllowed)
			return
		}
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotBody = b
		gotContentType = r.Header.Get("Content-Type")
		gotContentLength = r.ContentLength
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	uploader := NewArtifactUploader(wsDir, scratchDir, srv.Client())

	// 1. Relative PNG inside --workspace -> auto-detect image/png.
	res, err := uploader.Upload(context.Background(), ArtifactUploadRequest{
		Path:      "renders/frame.png",
		UploadURL: srv.URL + "/tenant/workers/w1/artifacts/frame.png?X-Amz-Signature=supersecret123",
	})
	if err != nil {
		t.Fatalf("upload PNG failed: %v", err)
	}
	if res.Status != "uploaded" || res.SizeBytes != int64(len(pngData)) || res.ContentType != "image/png" {
		t.Fatalf("unexpected PNG upload result: %+v", res)
	}
	if !bytes.Equal(gotBody, pngData) || gotContentType != "image/png" || gotContentLength != int64(len(pngData)) {
		t.Fatalf("unexpected uploaded PNG payload/headers: ct=%q cl=%d len=%d", gotContentType, gotContentLength, len(gotBody))
	}

	// 2. Absolute file inside --scratch -> auto-detect text/plain; charset=utf-8.
	res2, err := uploader.Upload(context.Background(), ArtifactUploadRequest{
		Path:      scratchFile,
		UploadURL: srv.URL + "/tenant/workers/w1/artifacts/run.log?X-Amz-Signature=supersecret456",
	})
	if err != nil {
		t.Fatalf("upload scratch log failed: %v", err)
	}
	if res2.ContentType != "text/plain; charset=utf-8" || res2.SizeBytes != int64(len(logData)) {
		t.Fatalf("unexpected log upload result: %+v", res2)
	}
	if !bytes.Equal(gotBody, logData) {
		t.Fatalf("unexpected uploaded log payload: %q", string(gotBody))
	}
}

func TestArtifactUploaderPathValidationSymlinkEscapeTooLargeAndURLRedaction(t *testing.T) {
	wsDir := t.TempDir()
	scratchDir := t.TempDir()
	outsideDir := t.TempDir()

	outsideSecret := filepath.Join(outsideDir, "host-secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("DO NOT READ"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(wsDir, "subdir"), 0o755); err != nil {
		t.Fatal(err)
	}
	bigFile := filepath.Join(wsDir, "big.bin")
	if err := os.WriteFile(bigFile, bytes.Repeat([]byte("X"), 1024), 0o644); err != nil {
		t.Fatal(err)
	}
	okFile := filepath.Join(wsDir, "ok.txt")
	if err := os.WriteFile(okFile, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Failing upstream server to verify presigned signature redaction.
	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "AccessDenied for "+r.URL.RawQuery, http.StatusForbidden)
	}))
	defer failSrv.Close()

	uploader := NewArtifactUploader(wsDir, scratchDir, failSrv.Client())
	uploader.MaxBytes = 512

	// 1. Relative traversal escape -> ErrArtifactPathEscape
	_, err := uploader.Upload(context.Background(), ArtifactUploadRequest{
		Path:      "../../etc/passwd",
		UploadURL: failSrv.URL + "/upload",
	})
	if !errors.Is(err, ErrArtifactPathEscape) {
		t.Fatalf("expected ErrArtifactPathEscape for traversal, got %v", err)
	}

	// 2. Absolute outside path -> ErrArtifactPathEscape
	_, err = uploader.Upload(context.Background(), ArtifactUploadRequest{
		Path:      outsideSecret,
		UploadURL: failSrv.URL + "/upload",
	})
	if !errors.Is(err, ErrArtifactPathEscape) {
		t.Fatalf("expected ErrArtifactPathEscape for absolute outside path, got %v", err)
	}

	// 3. Symlink inside --workspace pointing outside -> ErrArtifactPathEscape
	if runtime.GOOS != "windows" {
		escapeLink := filepath.Join(wsDir, "escape-link.txt")
		if err := os.Symlink(outsideSecret, escapeLink); err != nil {
			t.Fatal(err)
		}
		_, err = uploader.Upload(context.Background(), ArtifactUploadRequest{
			Path:      "escape-link.txt",
			UploadURL: failSrv.URL + "/upload",
		})
		if !errors.Is(err, ErrArtifactPathEscape) {
			t.Fatalf("expected ErrArtifactPathEscape for symlink escape, got %v", err)
		}
	}

	// 4. Missing file inside --workspace -> ErrArtifactNotFound
	_, err = uploader.Upload(context.Background(), ArtifactUploadRequest{
		Path:      "missing.png",
		UploadURL: failSrv.URL + "/upload",
	})
	if !errors.Is(err, ErrArtifactNotFound) {
		t.Fatalf("expected ErrArtifactNotFound for missing file, got %v", err)
	}

	// 5. Directory inside --workspace -> ErrArtifactIsDirectory
	_, err = uploader.Upload(context.Background(), ArtifactUploadRequest{
		Path:      "subdir",
		UploadURL: failSrv.URL + "/upload",
	})
	if !errors.Is(err, ErrArtifactIsDirectory) {
		t.Fatalf("expected ErrArtifactIsDirectory for directory, got %v", err)
	}

	// 6. Oversized file -> ErrArtifactTooLarge
	_, err = uploader.Upload(context.Background(), ArtifactUploadRequest{
		Path:      "big.bin",
		UploadURL: failSrv.URL + "/upload",
	})
	if !errors.Is(err, ErrArtifactTooLarge) {
		t.Fatalf("expected ErrArtifactTooLarge for >MaxBytes file, got %v", err)
	}

	// 7. Presigned query signature MUST be scrubbed from HTTP error AND transport error messages.
	secretSig := "X-Amz-Signature=TOPSECRET_SIG_99999&X-Amz-Security-Token=SECRET_TOK_88888"
	_, err = uploader.Upload(context.Background(), ArtifactUploadRequest{
		Path:      "ok.txt",
		UploadURL: failSrv.URL + "/bucket/key?" + secretSig,
	})
	if err == nil {
		t.Fatal("expected HTTP 403 upload error")
	}
	if strings.Contains(err.Error(), "TOPSECRET_SIG_99999") || strings.Contains(err.Error(), "SECRET_TOK_88888") {
		t.Fatalf("SECURITY VIOLATION: presigned query leaked in HTTP error: %v", err)
	}

	// Transport failure (closed server) must also scrub query string from *url.Error!
	closedSrv := httptest.NewServer(http.NewServeMux())
	closedURL := closedSrv.URL + "/bucket/key?" + secretSig
	closedSrv.Close()
	_, err = uploader.Upload(context.Background(), ArtifactUploadRequest{
		Path:      "ok.txt",
		UploadURL: closedURL,
	})
	if err == nil {
		t.Fatal("expected transport error against closed server")
	}
	if strings.Contains(err.Error(), "TOPSECRET_SIG_99999") || strings.Contains(err.Error(), "SECRET_TOK_88888") {
		t.Fatalf("SECURITY VIOLATION: presigned query leaked in transport error: %v", err)
	}
}

func TestArtifactRichMediaMIMETypesAndListDir(t *testing.T) {
	wsDir := t.TempDir()
	scratchDir := t.TempDir()
	outsideDir := t.TempDir()

	outDir := filepath.Join(wsDir, "out")
	for _, sub := range []string{
		outDir,
		filepath.Join(outDir, "nested"),
		filepath.Join(outDir, ".git"),
		filepath.Join(outDir, "node_modules", "pkg"),
		outsideDir,
	} {
		if err := os.MkdirAll(sub, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// Rich media & structured report files.
	sampleFiles := map[string]string{
		"model.glb":               "model/gltf-binary",
		"scene.gltf":              "model/gltf+json",
		"capture.mp4":             "video/mp4",
		"clip.webm":               "video/webm",
		"preview.mov":             "video/quicktime",
		"icon.svg":                "image/svg+xml",
		"metrics.csv":             "text/csv; charset=utf-8",
		"nested/report.json":      "application/json",
		"nested/contactsheet.png": "image/png",
	}
	for rel, wantCT := range sampleFiles {
		full := filepath.Join(outDir, filepath.FromSlash(rel))
		if err := os.WriteFile(full, []byte("sample-"+rel), 0o644); err != nil {
			t.Fatal(err)
		}
		f, err := os.Open(full)
		if err != nil {
			t.Fatal(err)
		}
		gotCT, err := detectArtifactContentType(full, f)
		_ = f.Close()
		if err != nil || gotCT != wantCT {
			t.Fatalf("detectArtifactContentType(%s) = %q (err=%v), want %q", rel, gotCT, err, wantCT)
		}
	}

	// Ignored directories (.git, node_modules) & oversized file (> MaxBytes) must be skipped.
	if err := os.WriteFile(filepath.Join(outDir, ".git", "HEAD"), []byte("ref: refs/heads/main"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outDir, "node_modules", "pkg", "index.json"), []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outDir, "oversized.mp4"), bytes.Repeat([]byte("Z"), 2048), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideDir, "secret.txt"), []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(scratchDir, "scratch.webm"), []byte("webm-data"), 0o644); err != nil {
		t.Fatal(err)
	}

	uploader := NewArtifactUploader(wsDir, scratchDir, nil)
	uploader.MaxBytes = 1024

	// 1. Full listing skips .git, node_modules, and oversized.mp4.
	res, err := uploader.ListDir("out", nil, 0)
	if err != nil {
		t.Fatalf("ListDir(out) failed: %v", err)
	}
	if len(res.Files) != len(sampleFiles) {
		t.Fatalf("expected %d files, got %d: %+v", len(sampleFiles), len(res.Files), res.Files)
	}
	gotByName := map[string]ArtifactFileEntry{}
	for _, entry := range res.Files {
		gotByName[entry.Filename] = entry
	}
	if gotByName["model.glb"].ContentType != "model/gltf-binary" {
		t.Fatalf("expected model/gltf-binary for model.glb, got %+v", gotByName["model.glb"])
	}
	if gotByName["capture.mp4"].ContentType != "video/mp4" {
		t.Fatalf("expected video/mp4 for capture.mp4, got %+v", gotByName["capture.mp4"])
	}

	// 2. Extension filtering (supports both ".glb" and "mp4").
	filtered, err := uploader.ListDir("out", []string{".glb", "mp4"}, 0)
	if err != nil {
		t.Fatalf("ListDir filtered failed: %v", err)
	}
	if len(filtered.Files) != 2 {
		t.Fatalf("expected 2 filtered files (.glb, .mp4), got %d: %+v", len(filtered.Files), filtered.Files)
	}

	// 3. MaxFiles cap enforced cleanly.
	capped, err := uploader.ListDir("out", nil, 3)
	if err != nil {
		t.Fatalf("ListDir capped failed: %v", err)
	}
	if len(capped.Files) != 3 {
		t.Fatalf("expected maxFiles=3 cap, got %d", len(capped.Files))
	}

	// 4. Scratch directory listing works.
	scratchRes, err := uploader.ListDir(scratchDir, []string{".webm"}, 10)
	if err != nil || len(scratchRes.Files) != 1 || scratchRes.Files[0].ContentType != "video/webm" {
		t.Fatalf("unexpected scratch ListDir: %+v err=%v", scratchRes, err)
	}

	// 5. Security: traversal, outside path, symlink escape, missing dir, non-dir file.
	if _, err := uploader.ListDir("../escape", nil, 10); !errors.Is(err, ErrArtifactPathEscape) {
		t.Fatalf("expected ErrArtifactPathEscape for traversal, got %v", err)
	}
	if _, err := uploader.ListDir(outsideDir, nil, 10); !errors.Is(err, ErrArtifactPathEscape) {
		t.Fatalf("expected ErrArtifactPathEscape for outside dir, got %v", err)
	}
	if runtime.GOOS != "windows" {
		symDir := filepath.Join(wsDir, "bad-dir-link")
		if err := os.Symlink(outsideDir, symDir); err != nil {
			t.Fatal(err)
		}
		if _, err := uploader.ListDir("bad-dir-link", nil, 10); !errors.Is(err, ErrArtifactPathEscape) {
			t.Fatalf("expected ErrArtifactPathEscape for symlink dir escape, got %v", err)
		}
	}
	if _, err := uploader.ListDir("no-such-dir", nil, 10); !errors.Is(err, ErrArtifactNotFound) {
		t.Fatalf("expected ErrArtifactNotFound for missing dir, got %v", err)
	}
	if _, err := uploader.ListDir("out/model.glb", nil, 10); !errors.Is(err, ErrInvalidArtifactRequest) {
		t.Fatalf("expected ErrInvalidArtifactRequest for file path, got %v", err)
	}
}
