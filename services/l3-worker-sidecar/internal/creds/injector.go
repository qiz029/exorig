package creds

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

type Provider string

const (
	ProviderAnthropic Provider = "anthropic"
	ProviderOpenAI    Provider = "openai"
	ProviderGoogle    Provider = "google"
)

type AuthMode string

const (
	AuthModeAPIKey            AuthMode = "api_key"
	AuthModeOAuthToken        AuthMode = "oauth_token"
	AuthModeOAuthSubscription AuthMode = "oauth_subscription"
	AuthModeAuthBundle        AuthMode = "auth_bundle"
)

// Payload holds a decrypted tenant credential to materialize into process env
// and/or 0600 files prior to launching an ACP adapter subprocess.
type Payload struct {
	Provider       Provider
	AuthMode       AuthMode
	SecretValue    string
	AuthBundleJSON string
	// HomeDir optionally overrides os.UserHomeDir() for isolated workspaces/tests.
	HomeDir string
}

// String implements fmt.Stringer with strict redaction so secrets are never logged.
func (p Payload) String() string {
	return fmt.Sprintf("creds.Payload{provider=%s, auth_mode=%s, secret=[REDACTED]}", p.Provider, p.AuthMode)
}

// InjectedCredentials contains materialized env vars and 0600 file paths along
// with an idempotent Cleanup hook that securely scrubs and removes created files.
type InjectedCredentials struct {
	Env     []string
	Files   []string
	cleanup func() error
	once    sync.Once
}

// String implements fmt.Stringer with strict redaction so env secrets are never logged.
func (ic *InjectedCredentials) String() string {
	if ic == nil {
		return "creds.InjectedCredentials{nil}"
	}
	return fmt.Sprintf("creds.InjectedCredentials{env_count=%d, files=%d}", len(ic.Env), len(ic.Files))
}

// Cleanup securely overwrites and deletes any materialized credential files.
// Safe to call multiple times.
func (ic *InjectedCredentials) Cleanup() error {
	if ic == nil || ic.cleanup == nil {
		return nil
	}
	var err error
	ic.once.Do(func() {
		err = ic.cleanup()
	})
	return err
}

// EnvKeys returns ONLY the environment variable names (never values) for safe logging/responses.
func (ic *InjectedCredentials) EnvKeys() []string {
	if ic == nil {
		return nil
	}
	keys := make([]string, 0, len(ic.Env))
	for _, kv := range ic.Env {
		if k, _, ok := strings.Cut(kv, "="); ok && k != "" {
			keys = append(keys, k)
		}
	}
	return keys
}

// Inject materializes the credential payload for the target provider/auth mode:
//   - anthropic: api_key -> ANTHROPIC_API_KEY; oauth_token/oauth_subscription -> CLAUDE_CODE_OAUTH_TOKEN
//   - openai: api_key -> OPENAI_API_KEY; oauth_token -> CODEX_OAUTH_TOKEN;
//     auth_bundle -> 0600 ~/.codex/auth.json;
//     oauth_subscription -> auth_bundle if JSON object, else CODEX_OAUTH_TOKEN
//   - google: api_key -> GEMINI_API_KEY + GOOGLE_API_KEY;
//     oauth_token -> ANTIGRAVITY_OAUTH_TOKEN + GEMINI_OAUTH_TOKEN;
//     auth_bundle -> 0600 ~/.gemini/oauth_creds.json + ANTIGRAVITY_AUTH_FILE;
//     oauth_subscription -> auth_bundle if JSON object, else oauth_token
func Inject(p Payload) (*InjectedCredentials, error) {
	p = normalizeAuthMode(p)
	switch p.Provider {
	case ProviderAnthropic:
		return injectAnthropic(p)
	case ProviderOpenAI:
		return injectOpenAI(p)
	case ProviderGoogle:
		return injectGoogle(p)
	default:
		return nil, fmt.Errorf("creds: unsupported provider %q", p.Provider)
	}
}

func normalizeAuthMode(p Payload) Payload {
	if p.AuthMode != AuthModeOAuthSubscription {
		return p
	}
	switch p.Provider {
	case ProviderAnthropic:
		p.AuthMode = AuthModeOAuthToken
	case ProviderOpenAI, ProviderGoogle:
		raw := strings.TrimSpace(p.AuthBundleJSON)
		if raw == "" {
			raw = strings.TrimSpace(p.SecretValue)
		}
		if strings.HasPrefix(raw, "{") {
			p.AuthMode = AuthModeAuthBundle
			p.AuthBundleJSON = raw
		} else {
			p.AuthMode = AuthModeOAuthToken
		}
	}
	return p
}

func injectAnthropic(p Payload) (*InjectedCredentials, error) {
	secret := strings.TrimSpace(p.SecretValue)
	switch p.AuthMode {
	case AuthModeAPIKey:
		if secret == "" {
			return nil, errors.New("creds: anthropic api_key requires SecretValue")
		}
		return &InjectedCredentials{
			Env: []string{"ANTHROPIC_API_KEY=" + secret},
		}, nil
	case AuthModeOAuthToken:
		if secret == "" {
			return nil, errors.New("creds: anthropic oauth_token requires SecretValue")
		}
		return &InjectedCredentials{
			Env: []string{"CLAUDE_CODE_OAUTH_TOKEN=" + secret},
		}, nil
	default:
		return nil, fmt.Errorf("creds: unsupported auth_mode %q for anthropic", p.AuthMode)
	}
}

func injectOpenAI(p Payload) (*InjectedCredentials, error) {
	switch p.AuthMode {
	case AuthModeAPIKey:
		secret := strings.TrimSpace(p.SecretValue)
		if secret == "" {
			return nil, errors.New("creds: openai api_key requires SecretValue")
		}
		return &InjectedCredentials{
			Env: []string{"OPENAI_API_KEY=" + secret},
		}, nil
	case AuthModeOAuthToken:
		secret := strings.TrimSpace(p.SecretValue)
		if secret == "" {
			return nil, errors.New("creds: openai oauth_token requires SecretValue")
		}
		return &InjectedCredentials{
			Env: []string{"CODEX_OAUTH_TOKEN=" + secret},
		}, nil
	case AuthModeAuthBundle:
		rawBundle, err := validateJSONBundle(p.AuthBundleJSON, p.SecretValue)
		if err != nil {
			return nil, fmt.Errorf("creds: openai auth_bundle: %w", err)
		}
		home, err := resolveHomeDir(p.HomeDir)
		if err != nil {
			return nil, err
		}
		codexDir := filepath.Join(home, ".codex")
		authPath := filepath.Join(codexDir, "auth.json")
		if err := writeSecureFile(authPath, []byte(rawBundle)); err != nil {
			return nil, err
		}
		env := []string{}
		if p.HomeDir != "" {
			env = append(env, "CODEX_HOME="+codexDir)
		}
		return &InjectedCredentials{
			Env:     env,
			Files:   []string{authPath},
			cleanup: func() error { return scrubAndRemoveFiles([]string{authPath}) },
		}, nil
	default:
		return nil, fmt.Errorf("creds: unsupported auth_mode %q for openai", p.AuthMode)
	}
}

func injectGoogle(p Payload) (*InjectedCredentials, error) {
	switch p.AuthMode {
	case AuthModeAPIKey:
		secret := strings.TrimSpace(p.SecretValue)
		if secret == "" {
			return nil, errors.New("creds: google api_key requires SecretValue")
		}
		return &InjectedCredentials{
			Env: []string{
				"GEMINI_API_KEY=" + secret,
				"GOOGLE_API_KEY=" + secret,
			},
		}, nil
	case AuthModeOAuthToken:
		secret := strings.TrimSpace(p.SecretValue)
		if secret == "" {
			return nil, errors.New("creds: google oauth_token requires SecretValue")
		}
		return &InjectedCredentials{
			Env: []string{
				"ANTIGRAVITY_OAUTH_TOKEN=" + secret,
				"GEMINI_OAUTH_TOKEN=" + secret,
			},
		}, nil
	case AuthModeAuthBundle:
		rawBundle, err := validateJSONBundle(p.AuthBundleJSON, p.SecretValue)
		if err != nil {
			return nil, fmt.Errorf("creds: google auth_bundle: %w", err)
		}
		home, err := resolveHomeDir(p.HomeDir)
		if err != nil {
			return nil, err
		}
		geminiDir := filepath.Join(home, ".gemini")
		credsPath := filepath.Join(geminiDir, "oauth_creds.json")
		if err := writeSecureFile(credsPath, []byte(rawBundle)); err != nil {
			return nil, err
		}
		return &InjectedCredentials{
			Env:     []string{"ANTIGRAVITY_AUTH_FILE=" + credsPath},
			Files:   []string{credsPath},
			cleanup: func() error { return scrubAndRemoveFiles([]string{credsPath}) },
		}, nil
	default:
		return nil, fmt.Errorf("creds: unsupported auth_mode %q for google", p.AuthMode)
	}
}

func validateJSONBundle(bundleJSON, fallback string) (string, error) {
	raw := strings.TrimSpace(bundleJSON)
	if raw == "" {
		raw = strings.TrimSpace(fallback)
	}
	if raw == "" {
		return "", errors.New("empty auth bundle JSON")
	}
	var obj map[string]any
	if err := json.Unmarshal([]byte(raw), &obj); err != nil {
		return "", errors.New("invalid auth bundle JSON object")
	}
	if obj == nil {
		return "", errors.New("auth bundle JSON must be a non-null object")
	}
	return raw, nil
}

func resolveHomeDir(override string) (string, error) {
	if strings.TrimSpace(override) != "" {
		return override, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("creds: resolve home dir: %w", err)
	}
	return home, nil
}

func writeSecureFile(path string, content []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("creds: mkdir %s: %w", dir, err)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return fmt.Errorf("creds: open %s: %w", path, err)
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		return fmt.Errorf("creds: chmod %s: %w", path, err)
	}
	if _, err := f.Write(content); err != nil {
		_ = f.Close()
		return fmt.Errorf("creds: write %s: %w", path, err)
	}
	return f.Close()
}

func scrubAndRemoveFiles(paths []string) error {
	var firstErr error
	for _, p := range paths {
		info, err := os.Stat(p)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if info.Size() > 0 {
			zeros := make([]byte, info.Size())
			if f, oErr := os.OpenFile(p, os.O_WRONLY, 0o600); oErr == nil {
				_, _ = f.Write(zeros)
				_ = f.Sync()
				_ = f.Close()
			}
		}
		if rErr := os.Remove(p); rErr != nil && !os.IsNotExist(rErr) && firstErr == nil {
			firstErr = rErr
		}
	}
	return firstErr
}
