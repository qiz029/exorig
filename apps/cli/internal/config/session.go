package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	// DefaultAPIBaseURL is the production ExoRig Control Plane endpoint.
	DefaultAPIBaseURL = "https://api.exorig.dev"
	// DefaultOIDCAuthority is the production Amazon Cognito custom OAuth domain.
	DefaultOIDCAuthority = "https://auth.exorig.dev"
	// DefaultOIDCClientID is the public PKCE/Device Cognito App Client for exorig CLI.
	DefaultOIDCClientID = "8n5uni9emuim0ahnstue264bv"
	// DefaultWebConsoleURL is the production ExoRig Multi-Tenant Web Console URL.
	DefaultWebConsoleURL = "https://app.exorig.dev"
	// DefaultWorkOSAPIBaseURL is the WorkOS User Management API base URL for native RFC 8628 Device Flow.
	DefaultWorkOSAPIBaseURL = "https://api.workos.com"

	AuthProviderCognito = "cognito"
	AuthProviderWorkOS  = "workos"
)

// ResolveAuthProvider determines the OIDC auth provider ("workos" or "cognito")
// from explicit flag, EXORIG_AUTH_PROVIDER env var, or authority URL auto-detection.
func ResolveAuthProvider(flagOverride, authority string) string {
	v := strings.ToLower(strings.TrimSpace(flagOverride))
	if v == "" {
		v = strings.ToLower(strings.TrimSpace(os.Getenv("EXORIG_AUTH_PROVIDER")))
	}
	if v == AuthProviderWorkOS || v == AuthProviderCognito {
		return v
	}
	lowerAuth := strings.ToLower(authority)
	if strings.Contains(lowerAuth, "authkit.app") || strings.Contains(lowerAuth, "workos.com") {
		return AuthProviderWorkOS
	}
	return AuthProviderCognito
}

// ResolveAPIBaseURL returns flagOverride, EXORIG_API_URL, or DefaultAPIBaseURL.
func ResolveAPIBaseURL(flagOverride string) string {
	if flagOverride != "" {
		return flagOverride
	}
	if v := os.Getenv("EXORIG_API_URL"); v != "" {
		return v
	}
	return DefaultAPIBaseURL
}

// ResolveOIDCAuthority returns flagOverride, EXORIG_OIDC_AUTHORITY, or DefaultOIDCAuthority.
func ResolveOIDCAuthority(flagOverride string) string {
	if flagOverride != "" {
		return flagOverride
	}
	if v := os.Getenv("EXORIG_OIDC_AUTHORITY"); v != "" {
		return v
	}
	return DefaultOIDCAuthority
}

// ResolveOIDCClientID returns flagOverride, EXORIG_OIDC_CLIENT_ID, or DefaultOIDCClientID.
func ResolveOIDCClientID(flagOverride string) string {
	if flagOverride != "" {
		return flagOverride
	}
	if v := os.Getenv("EXORIG_OIDC_CLIENT_ID"); v != "" {
		return v
	}
	return DefaultOIDCClientID
}

// ResolveWebConsoleURL returns flagOverride, EXORIG_WEB_URL, or DefaultWebConsoleURL.
func ResolveWebConsoleURL(flagOverride string) string {
	if flagOverride != "" {
		return flagOverride
	}
	if v := os.Getenv("EXORIG_WEB_URL"); v != "" {
		return v
	}
	return DefaultWebConsoleURL
}

// Session represents the persisted CLI authentication session stored at ~/.exorig/session.json.
type Session struct {
	AccessToken  string    `json:"access_token"`
	IDToken      string    `json:"id_token,omitempty"`
	RefreshToken string    `json:"refresh_token,omitempty"`
	TokenType    string    `json:"token_type"`
	ExpiresAt    time.Time `json:"expires_at"`
	TenantID     string    `json:"tenant_id"`
	OrgID        string    `json:"org_id,omitempty"`
	Subject      string    `json:"sub"`
	Email        string    `json:"email"`
	Name         string    `json:"name,omitempty"`
	Authority    string    `json:"oidc_authority"`
	ClientID     string    `json:"oidc_client_id"`
	APIBaseURL   string    `json:"api_base_url"`
	AuthProvider string    `json:"auth_provider,omitempty"`
	AuthFlow     string    `json:"auth_flow"`
}

// IsExpired reports whether the access token has expired (with a 60-second clock skew margin
// so tokens refresh proactively before mid-request expiry).
func (s *Session) IsExpired(now time.Time) bool {
	if s.ExpiresAt.IsZero() {
		return false
	}
	return !now.Add(60 * time.Second).Before(s.ExpiresAt)
}

// DefaultSessionPath resolves the session file path, respecting EXORIG_SESSION_PATH if set.
func DefaultSessionPath() (string, error) {
	if override := os.Getenv("EXORIG_SESSION_PATH"); override != "" {
		return override, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve user home directory: %w", err)
	}
	return filepath.Join(home, ".exorig", "session.json"), nil
}

// SaveSession atomically writes the session JSON with restrictive permissions (0700 dir, 0600 file).
func SaveSession(path string, sess *Session) error {
	if sess == nil {
		return errors.New("session must not be nil")
	}
	if path == "" {
		var err error
		path, err = DefaultSessionPath()
		if err != nil {
			return err
		}
	}

	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create session directory %s: %w", dir, err)
	}

	data, err := json.MarshalIndent(sess, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal session: %w", err)
	}
	data = append(data, '\n')

	tmpFile, err := os.CreateTemp(dir, ".session-*.tmp")
	if err != nil {
		return fmt.Errorf("create temporary session file: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
	}
	if err := tmpFile.Chmod(0o600); err != nil {
		cleanupTmp()
		return fmt.Errorf("chmod temporary session file: %w", err)
	}
	if _, err := tmpFile.Write(data); err != nil {
		cleanupTmp()
		return fmt.Errorf("write temporary session file: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		cleanupTmp()
		return fmt.Errorf("sync temporary session file: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("close temporary session file: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("commit session file: %w", err)
	}
	return nil
}

// LoadSession loads and parses the session JSON from disk.
func LoadSession(path string) (*Session, error) {
	if path == "" {
		var err error
		path, err = DefaultSessionPath()
		if err != nil {
			return nil, err
		}
	}

	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("not logged in (session file %s not found); run `exorig login` first", path)
		}
		return nil, fmt.Errorf("read session file: %w", err)
	}

	var sess Session
	if err := json.Unmarshal(data, &sess); err != nil {
		return nil, fmt.Errorf("parse session file %s: %w", path, err)
	}
	if sess.AccessToken == "" {
		return nil, fmt.Errorf("invalid session file %s: missing access_token", path)
	}
	if envAPI := os.Getenv("EXORIG_API_URL"); envAPI != "" {
		sess.APIBaseURL = envAPI
	} else if sess.APIBaseURL == "" {
		sess.APIBaseURL = DefaultAPIBaseURL
	}
	return &sess, nil
}
