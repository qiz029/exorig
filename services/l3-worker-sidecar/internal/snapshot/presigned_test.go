package snapshot

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestPresignedUploadAndRestoreRoundTrip(t *testing.T) {
	var mu sync.Mutex
	var stored []byte
	var gotContentLength int64

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPut:
			body, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			mu.Lock()
			stored = body
			gotContentLength = r.ContentLength
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			mu.Lock()
			data := append([]byte(nil), stored...)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/zstd")
			_, _ = w.Write(data)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	}))
	defer srv.Close()

	srcDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(srcDir, "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "session.json"), []byte(`{"step":42}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "nested", "notes.txt"), []byte("hello presigned snapshot"), 0o644); err != nil {
		t.Fatal(err)
	}

	uploadedBytes, err := UploadPresigned(context.Background(), srv.Client(), srcDir, srv.URL+"/presigned/state.tar.zst")
	if err != nil {
		t.Fatalf("UploadPresigned failed: %v", err)
	}
	if uploadedBytes <= 0 || gotContentLength != uploadedBytes {
		t.Fatalf("expected exact Content-Length=%d, got %d", uploadedBytes, gotContentLength)
	}

	dstDir := t.TempDir()
	extracted, err := RestorePresigned(context.Background(), srv.Client(), srv.URL+"/presigned/state.tar.zst", dstDir)
	if err != nil {
		t.Fatalf("RestorePresigned failed: %v", err)
	}
	if extracted != 2 {
		t.Fatalf("expected 2 extracted files, got %d", extracted)
	}

	got1, err := os.ReadFile(filepath.Join(dstDir, "session.json"))
	if err != nil || !bytes.Equal(got1, []byte(`{"step":42}`)) {
		t.Fatalf("unexpected restored session.json: %q err=%v", string(got1), err)
	}
	got2, err := os.ReadFile(filepath.Join(dstDir, "nested", "notes.txt"))
	if err != nil || string(got2) != "hello presigned snapshot" {
		t.Fatalf("unexpected restored notes.txt: %q err=%v", string(got2), err)
	}
}
