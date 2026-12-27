package upgrade

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func TestCompareSemver(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"0.2.0", "0.1.0", 1},
		{"v0.2.0", "0.2.0", 0},
		{"0.1.9", "0.2.0", -1},
		{"1.0.0", "1.0.0-rc.1", 1},
		{"1.0.0-rc.1", "1.0.0", -1},
		{"0.1.0", "dev", 1},
		{"dev", "0.1.0", -1},
	}
	for _, tc := range cases {
		if got := CompareSemver(tc.a, tc.b); got != tc.want {
			t.Fatalf("CompareSemver(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestUpgradeCheckOnlyAndAtomicSwapWithSkillSync(t *testing.T) {
	newBinary := []byte("#!/bin/sh\necho upgraded-exorig-0.2.0\n")
	newHash := sha256Hex(newBinary)

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest.json":
			_ = json.NewEncoder(w).Encode(Manifest{
				Version:             "0.2.0",
				ReleasedAt:          "2026-12-23T22:00:00Z",
				MinSupportedVersion: "0.1.0",
				SkillSHA256:         "abc123",
				Notes:               "Self-upgrade release",
				Artifacts: map[string]Artifact{
					"darwin/arm64": {
						URL:    srv.URL + "/releases/v0.2.0/exorig-darwin-arm64",
						SHA256: newHash,
						Size:   int64(len(newBinary)),
					},
				},
			})
		case "/releases/v0.2.0/exorig-darwin-arm64":
			_, _ = w.Write(newBinary)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// Create a fake existing executable in a temp dir.
	binDir := t.TempDir()
	fakeExe := filepath.Join(binDir, "exorig")
	origBinary := []byte("#!/bin/sh\necho old-exorig-0.1.0\n")
	if err := os.WriteFile(fakeExe, origBinary, 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. Check-only mode does NOT modify binary.
	checkRes, err := Run(context.Background(), Options{
		CurrentVersion: "0.1.0",
		CheckOnly:      true,
		ReleaseBaseURL: srv.URL,
		Platform:       "darwin/arm64",
		ExecutablePath: fakeExe,
		HTTPClient:     srv.Client(),
	})
	if err != nil {
		t.Fatalf("CheckOnly failed: %v", err)
	}
	if !checkRes.UpdateAvailable || checkRes.Upgraded || checkRes.LatestVersion != "0.2.0" {
		t.Fatalf("unexpected CheckOnly result: %+v", checkRes)
	}
	gotBefore, _ := os.ReadFile(fakeExe)
	if !bytes.Equal(gotBefore, origBinary) {
		t.Fatalf("CheckOnly must not modify binary")
	}

	// 2. Full upgrade atomically swaps binary, verifies SHA256, sets 0755, and invokes RunSkillSync!
	var syncedExePath string
	upRes, err := Run(context.Background(), Options{
		CurrentVersion: "0.1.0",
		ReleaseBaseURL: srv.URL,
		Platform:       "darwin/arm64",
		ExecutablePath: fakeExe,
		HTTPClient:     srv.Client(),
		RunSkillSync: func(_ context.Context, exePath string) ([]byte, error) {
			syncedExePath = exePath
			return []byte(`{"skill_name":"exorig-setup"}`), nil
		},
	})
	if err != nil {
		t.Fatalf("Upgrade Run failed: %v", err)
	}
	if !upRes.Upgraded || !upRes.SkillSynced || upRes.SHA256 != newHash {
		t.Fatalf("unexpected upgrade result: %+v", upRes)
	}
	gotAfter, err := os.ReadFile(fakeExe)
	if err != nil || !bytes.Equal(gotAfter, newBinary) {
		t.Fatalf("expected fake executable atomically replaced with new binary, err=%v", err)
	}
	info, _ := os.Stat(fakeExe)
	if info.Mode().Perm()&0o111 == 0 {
		t.Fatalf("expected executable permission bits set, got %o", info.Mode().Perm())
	}
	if syncedExePath != upRes.ExecutablePath {
		t.Fatalf("expected RunSkillSync called with swapped exe %q, got %q", upRes.ExecutablePath, syncedExePath)
	}
}

func TestUpgradeChecksumMismatchRejectsAndPreservesOriginalBinary(t *testing.T) {
	corrupted := []byte("corrupted-or-tampered-bytes")
	wrongHash := strings.Repeat("a", 64)

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/v0.3.0/manifest.json":
			_ = json.NewEncoder(w).Encode(Manifest{
				Version: "0.3.0",
				Artifacts: map[string]Artifact{
					"linux/amd64": {
						URL:    "/releases/v0.3.0/exorig-linux-amd64",
						SHA256: wrongHash,
						Size:   int64(len(corrupted)),
					},
				},
			})
		case "/releases/v0.3.0/exorig-linux-amd64":
			_, _ = w.Write(corrupted)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	fakeExe := filepath.Join(t.TempDir(), "exorig")
	origBytes := []byte("original-safe-binary")
	if err := os.WriteFile(fakeExe, origBytes, 0o755); err != nil {
		t.Fatal(err)
	}

	_, err := Run(context.Background(), Options{
		CurrentVersion: "0.1.0",
		TargetVersion:  "0.3.0",
		ReleaseBaseURL: srv.URL,
		Platform:       "linux/amd64",
		ExecutablePath: fakeExe,
		HTTPClient:     srv.Client(),
	})
	if !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("expected ErrChecksumMismatch, got %v", err)
	}

	// Original executable MUST remain intact.
	after, _ := os.ReadFile(fakeExe)
	if !bytes.Equal(after, origBytes) {
		t.Fatalf("original executable was modified despite checksum mismatch!")
	}
}

func TestUpdateNoticeStderrOnly24hCacheAndSkips(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_ = json.NewEncoder(w).Encode(Manifest{Version: "0.5.0"})
	}))
	defer srv.Close()

	cachePath := filepath.Join(t.TempDir(), "update-check.json")
	now := time.Date(2026, 12, 23, 22, 0, 0, 0, time.UTC)
	alwaysTTY := func(io.Writer) bool { return true }

	// 1. Non-TTY (default buffer) and JSONOutput=true MUST be 100% silent with 0 HTTP calls!
	var nonTTYBuf bytes.Buffer
	MaybePrintUpdateNotice(context.Background(), NoticeOptions{
		Command:        "status",
		CurrentVersion: "0.1.0",
		ReleaseBaseURL: srv.URL,
		CachePath:      cachePath,
		ErrOut:         &nonTTYBuf,
		HTTPClient:     srv.Client(),
		Now:            func() time.Time { return now },
		Getenv:         func(string) string { return "" },
	})
	var jsonBuf bytes.Buffer
	MaybePrintUpdateNotice(context.Background(), NoticeOptions{
		Command:        "status",
		CurrentVersion: "0.1.0",
		ReleaseBaseURL: srv.URL,
		CachePath:      cachePath,
		ErrOut:         &jsonBuf,
		JSONOutput:     true,
		IsTTY:          alwaysTTY,
		HTTPClient:     srv.Client(),
		Now:            func() time.Time { return now },
		Getenv:         func(string) string { return "" },
	})
	if hits.Load() != 0 || nonTTYBuf.Len() != 0 || jsonBuf.Len() != 0 {
		t.Fatalf("expected 0 hits/output for non-TTY or --json, got hits=%d nonTTY=%q json=%q",
			hits.Load(), nonTTYBuf.String(), jsonBuf.String())
	}

	// 2. Skipped commands (`mcp`, `version`, `upgrade`) and EXORIG_NO_UPDATE_CHECK=1 make 0 HTTP calls.
	for _, cmd := range []string{"mcp", "version", "upgrade"} {
		var errBuf bytes.Buffer
		MaybePrintUpdateNotice(context.Background(), NoticeOptions{
			Command:        cmd,
			CurrentVersion: "0.1.0",
			ReleaseBaseURL: srv.URL,
			CachePath:      cachePath,
			ErrOut:         &errBuf,
			IsTTY:          alwaysTTY,
			HTTPClient:     srv.Client(),
			Now:            func() time.Time { return now },
			Getenv:         func(string) string { return "" },
		})
		if errBuf.Len() != 0 {
			t.Fatalf("expected no notice for %q, got %q", cmd, errBuf.String())
		}
	}
	var disabledBuf bytes.Buffer
	MaybePrintUpdateNotice(context.Background(), NoticeOptions{
		Command:        "status",
		CurrentVersion: "0.1.0",
		ReleaseBaseURL: srv.URL,
		CachePath:      cachePath,
		ErrOut:         &disabledBuf,
		IsTTY:          alwaysTTY,
		HTTPClient:     srv.Client(),
		Now:            func() time.Time { return now },
		Getenv: func(k string) string {
			if k == "EXORIG_NO_UPDATE_CHECK" {
				return "1"
			}
			return ""
		},
	})
	if hits.Load() != 0 || disabledBuf.Len() != 0 {
		t.Fatalf("expected 0 hits when skipped/disabled, got hits=%d out=%q", hits.Load(), disabledBuf.String())
	}

	// 3. Interactive TTY command (`status`) fetches once, prints single hint line, and records last_notified_at.
	var errBuf1 bytes.Buffer
	MaybePrintUpdateNotice(context.Background(), NoticeOptions{
		Command:        "status",
		CurrentVersion: "0.1.0",
		ReleaseBaseURL: srv.URL,
		CachePath:      cachePath,
		ErrOut:         &errBuf1,
		IsTTY:          alwaysTTY,
		HTTPClient:     srv.Client(),
		Now:            func() time.Time { return now },
		Getenv:         func(string) string { return "" },
	})
	if hits.Load() != 1 {
		t.Fatalf("expected 1 manifest fetch, got %d", hits.Load())
	}
	if !strings.Contains(errBuf1.String(), "0.5.0") || strings.Count(errBuf1.String(), "\n") != 1 {
		t.Fatalf("expected exactly one update hint line on stderr, got %q", errBuf1.String())
	}

	// 4. Second TTY call 2 hours later MUST stay silent (throttled for 24h via last_notified_at, 0 extra HTTP hits).
	var errBuf2 bytes.Buffer
	MaybePrintUpdateNotice(context.Background(), NoticeOptions{
		Command:        "project",
		CurrentVersion: "0.1.0",
		ReleaseBaseURL: srv.URL,
		CachePath:      cachePath,
		ErrOut:         &errBuf2,
		IsTTY:          alwaysTTY,
		HTTPClient:     srv.Client(),
		Now:            func() time.Time { return now.Add(2 * time.Hour) },
		Getenv:         func(string) string { return "" },
	})
	if hits.Load() != 1 || errBuf2.Len() != 0 {
		t.Fatalf("expected silent throttled notice within 24h; hits=%d errBuf=%q", hits.Load(), errBuf2.String())
	}

	// 5. Next TTY call after 25 hours refreshes and prints again.
	var errBuf3 bytes.Buffer
	MaybePrintUpdateNotice(context.Background(), NoticeOptions{
		Command:        "status",
		CurrentVersion: "0.1.0",
		ReleaseBaseURL: srv.URL,
		CachePath:      cachePath,
		ErrOut:         &errBuf3,
		IsTTY:          alwaysTTY,
		HTTPClient:     srv.Client(),
		Now:            func() time.Time { return now.Add(25 * time.Hour) },
		Getenv:         func(string) string { return "" },
	})
	if hits.Load() != 2 || !strings.Contains(errBuf3.String(), "0.5.0") {
		t.Fatalf("expected refreshed notice after 25h; hits=%d errBuf=%q", hits.Load(), errBuf3.String())
	}
}
