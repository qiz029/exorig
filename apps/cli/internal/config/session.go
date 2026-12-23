package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// Session represents the persisted CLI authentication session stored at ~/.exorig/session.json.
type Session struct {
	AccessToken  string    `json:"access_token"`
	IDToken      string    `json:"id_token,omitempty"`
	RefreshToken string    `json:"refresh_token,omitempty"`
	TokenType    string    `json:"token_type"`
	ExpiresAt    time.Time `json:"expires_at"`
	TenantID     string    `json:"tenant_id"`
	Subject      string    `json:"sub"`
	Email        string    `json:"email"`
	Name         string    `json:"name,omitempty"`
	Authority    string    `json:"oidc_authority"`
	ClientID     string    `json:"oidc_client_id"`
	APIBaseURL   string    `json:"api_base_url"`
	AuthFlow     string    `json:"auth_flow"`
}

// IsExpired reports whether the access token has expired (with a 30-second clock skew margin).
func (s *Session) IsExpired(now time.Time) bool {
	if s.ExpiresAt.IsZero() {
		return false
	}
	return !now.Add(30 * time.Second).Before(s.ExpiresAt)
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

	tmpPath := path + ".tmp"
	if err := os.WriteFile(tmpPath, data, 0o600); err != nil {
		return fmt.Errorf("write temporary session file: %w", err)
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("chmod temporary session file: %w", err)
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
	}
	return &sess, nil
}
