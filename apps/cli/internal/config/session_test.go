package config

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestSaveAndLoadSessionPermissions(t *testing.T) {
	tmpDir := t.TempDir()
	sessionPath := filepath.Join(tmpDir, ".exorig", "session.json")

	now := time.Now().UTC().Truncate(time.Second)
	orig := &Session{
		AccessToken: "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c3JfMSIsInRlbmFudF9pZCI6InRlbmFudC1hbHBoYSJ9.sig",
		TokenType:   "Bearer",
		ExpiresAt:   now.Add(1 * time.Hour),
		TenantID:    "tenant-alpha",
		Subject:     "usr_1",
		Email:       "eng@exorig.dev",
		Authority:   "https://idp.example.com",
		ClientID:    "exorig-cli",
		APIBaseURL:  "https://api.exorig.example.com",
		AuthFlow:    "pkce-localhost",
	}

	if err := SaveSession(sessionPath, orig); err != nil {
		t.Fatalf("SaveSession failed: %v", err)
	}

	if runtime.GOOS != "windows" {
		info, err := os.Stat(sessionPath)
		if err != nil {
			t.Fatalf("stat session file: %v", err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected 0600 file permissions, got %04o", perm)
		}
		dirInfo, err := os.Stat(filepath.Dir(sessionPath))
		if err != nil {
			t.Fatalf("stat session dir: %v", err)
		}
		if perm := dirInfo.Mode().Perm(); perm != 0o700 {
			t.Fatalf("expected 0700 dir permissions, got %04o", perm)
		}
	}

	loaded, err := LoadSession(sessionPath)
	if err != nil {
		t.Fatalf("LoadSession failed: %v", err)
	}
	if loaded.TenantID != orig.TenantID || loaded.AccessToken != orig.AccessToken || loaded.Email != orig.Email {
		t.Fatalf("loaded session mismatch: got %+v, want %+v", loaded, orig)
	}
	if loaded.IsExpired(now) {
		t.Fatalf("expected session not expired")
	}
	if !loaded.IsExpired(now.Add(2 * time.Hour)) {
		t.Fatalf("expected session expired after 2h")
	}
}

func TestLoadSessionMissingFile(t *testing.T) {
	_, err := LoadSession(filepath.Join(t.TempDir(), "does-not-exist.json"))
	if err == nil {
		t.Fatal("expected error when loading missing session file")
	}
}
