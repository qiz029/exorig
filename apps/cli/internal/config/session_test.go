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

func TestDefaultProductionEndpoints(t *testing.T) {
	t.Setenv("EXORIG_API_URL", "")
	t.Setenv("EXORIG_OIDC_AUTHORITY", "")
	t.Setenv("EXORIG_OIDC_CLIENT_ID", "")
	t.Setenv("EXORIG_WEB_URL", "")

	if got := ResolveAPIBaseURL(""); got != "https://api.exorig.dev" {
		t.Fatalf("unexpected default API URL: %q", got)
	}
	if got := ResolveOIDCAuthority(""); got != "https://auth.exorig.dev" {
		t.Fatalf("unexpected default OIDC authority: %q", got)
	}
	if got := ResolveOIDCClientID(""); got != "8n5uni9emuim0ahnstue264bv" {
		t.Fatalf("unexpected default CLI client ID: %q", got)
	}
	if got := ResolveWebConsoleURL(""); got != "https://app.exorig.dev" {
		t.Fatalf("unexpected default Web URL: %q", got)
	}
	if got := ResolveAPIBaseURL("https://custom.example.com"); got != "https://custom.example.com" {
		t.Fatalf("flag override failed: %q", got)
	}
}

func TestResolveAuthProvider(t *testing.T) {
	t.Setenv("EXORIG_AUTH_PROVIDER", "")

	if got := ResolveAuthProvider("", "https://example.authkit.app"); got != AuthProviderWorkOS {
		t.Fatalf("expected workos auto-detect for authkit.app, got %q", got)
	}
	if got := ResolveAuthProvider("", "https://api.workos.com"); got != AuthProviderWorkOS {
		t.Fatalf("expected workos auto-detect for workos.com, got %q", got)
	}
	if got := ResolveAuthProvider("", "https://auth.exorig.dev"); got != AuthProviderCognito {
		t.Fatalf("expected cognito default for auth.exorig.dev, got %q", got)
	}
	if got := ResolveAuthProvider("workos", "https://auth.exorig.dev"); got != AuthProviderWorkOS {
		t.Fatalf("expected explicit flag override to workos, got %q", got)
	}

	t.Setenv("EXORIG_AUTH_PROVIDER", "workos")
	if got := ResolveAuthProvider("", "https://auth.exorig.dev"); got != AuthProviderWorkOS {
		t.Fatalf("expected EXORIG_AUTH_PROVIDER env override to workos, got %q", got)
	}
}
