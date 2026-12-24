package creds

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestInjectEnvProvidersAndRedaction(t *testing.T) {
	cases := []struct {
		name        string
		payload     Payload
		expectedEnv []string
	}{
		{
			name: "anthropic api_key",
			payload: Payload{
				Provider:    ProviderAnthropic,
				AuthMode:    AuthModeAPIKey,
				SecretValue: "sk-ant-test-key-1234",
			},
			expectedEnv: []string{"ANTHROPIC_API_KEY=sk-ant-test-key-1234"},
		},
		{
			name: "anthropic oauth_token",
			payload: Payload{
				Provider:    ProviderAnthropic,
				AuthMode:    AuthModeOAuthToken,
				SecretValue: "sk-ant-oat01-token-5678",
			},
			expectedEnv: []string{"CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-token-5678"},
		},
		{
			name: "openai api_key",
			payload: Payload{
				Provider:    ProviderOpenAI,
				AuthMode:    AuthModeAPIKey,
				SecretValue: "sk-openai-key-1111",
			},
			expectedEnv: []string{"OPENAI_API_KEY=sk-openai-key-1111"},
		},
		{
			name: "openai oauth_token",
			payload: Payload{
				Provider:    ProviderOpenAI,
				AuthMode:    AuthModeOAuthToken,
				SecretValue: "codex-oauth-2222",
			},
			expectedEnv: []string{"CODEX_OAUTH_TOKEN=codex-oauth-2222"},
		},
		{
			name: "google api_key",
			payload: Payload{
				Provider:    ProviderGoogle,
				AuthMode:    AuthModeAPIKey,
				SecretValue: "AIza-test-3333",
			},
			expectedEnv: []string{
				"GEMINI_API_KEY=AIza-test-3333",
				"GOOGLE_API_KEY=AIza-test-3333",
			},
		},
		{
			name: "google oauth_token",
			payload: Payload{
				Provider:    ProviderGoogle,
				AuthMode:    AuthModeOAuthToken,
				SecretValue: "ya29.test-4444",
			},
			expectedEnv: []string{
				"ANTIGRAVITY_OAUTH_TOKEN=ya29.test-4444",
				"GEMINI_OAUTH_TOKEN=ya29.test-4444",
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// Verify String() redacts secret value
			if strings.Contains(tc.payload.String(), tc.payload.SecretValue) {
				t.Fatalf("Payload.String() leaked secret: %s", tc.payload.String())
			}

			inj, err := Inject(tc.payload)
			if err != nil {
				t.Fatalf("Inject failed: %v", err)
			}
			if strings.Contains(inj.String(), tc.payload.SecretValue) {
				t.Fatalf("InjectedCredentials.String() leaked secret: %s", inj.String())
			}
			if len(inj.Env) != len(tc.expectedEnv) {
				t.Fatalf("env count mismatch: got %d want %d", len(inj.Env), len(tc.expectedEnv))
			}
			for i, want := range tc.expectedEnv {
				if inj.Env[i] != want {
					t.Fatalf("env[%d] mismatch: got %q want %q", i, inj.Env[i], want)
				}
			}
			if err := inj.Cleanup(); err != nil {
				t.Fatalf("Cleanup failed: %v", err)
			}
		})
	}
}

func TestInjectAuthBundleFilePermissionsAndCleanup(t *testing.T) {
	home := t.TempDir()

	// 1. OpenAI auth_bundle -> 0600 ~/.codex/auth.json
	codexJSON := `{"access_token":"codex-bundle-secret","refresh_token":"codex-ref"}`
	codexInj, err := Inject(Payload{
		Provider:       ProviderOpenAI,
		AuthMode:       AuthModeAuthBundle,
		AuthBundleJSON: codexJSON,
		HomeDir:        home,
	})
	if err != nil {
		t.Fatalf("Inject openai auth_bundle failed: %v", err)
	}
	codexFile := filepath.Join(home, ".codex", "auth.json")
	info, err := os.Stat(codexFile)
	if err != nil {
		t.Fatalf("expected %s to exist: %v", codexFile, err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 perms on %s, got %o", codexFile, info.Mode().Perm())
	}
	data, err := os.ReadFile(codexFile)
	if err != nil || string(data) != codexJSON {
		t.Fatalf("codex auth.json content mismatch: %q err=%v", string(data), err)
	}
	if err := codexInj.Cleanup(); err != nil {
		t.Fatalf("codex Cleanup failed: %v", err)
	}
	if _, err := os.Stat(codexFile); !os.IsNotExist(err) {
		t.Fatalf("expected %s to be deleted after Cleanup", codexFile)
	}
	// Idempotent second cleanup
	if err := codexInj.Cleanup(); err != nil {
		t.Fatalf("idempotent Cleanup failed: %v", err)
	}

	// 2. Google auth_bundle -> 0600 ~/.gemini/oauth_creds.json + ANTIGRAVITY_AUTH_FILE
	googleJSON := `{"access_token":"google-bundle-secret","token_type":"Bearer"}`
	googleInj, err := Inject(Payload{
		Provider:       ProviderGoogle,
		AuthMode:       AuthModeAuthBundle,
		AuthBundleJSON: googleJSON,
		HomeDir:        home,
	})
	if err != nil {
		t.Fatalf("Inject google auth_bundle failed: %v", err)
	}
	googleFile := filepath.Join(home, ".gemini", "oauth_creds.json")
	gInfo, err := os.Stat(googleFile)
	if err != nil {
		t.Fatalf("expected %s to exist: %v", googleFile, err)
	}
	if runtime.GOOS != "windows" && gInfo.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 perms on %s, got %o", googleFile, gInfo.Mode().Perm())
	}
	foundAuthFileEnv := false
	for _, kv := range googleInj.Env {
		if kv == "ANTIGRAVITY_AUTH_FILE="+googleFile {
			foundAuthFileEnv = true
		}
	}
	if !foundAuthFileEnv {
		t.Fatalf("expected ANTIGRAVITY_AUTH_FILE=%s in Env, got %v", googleFile, googleInj.Env)
	}
	if err := googleInj.Cleanup(); err != nil {
		t.Fatalf("google Cleanup failed: %v", err)
	}
	if _, err := os.Stat(googleFile); !os.IsNotExist(err) {
		t.Fatalf("expected %s to be deleted after Cleanup", googleFile)
	}

	// 3. Invalid JSON rejected
	if _, err := Inject(Payload{
		Provider:       ProviderOpenAI,
		AuthMode:       AuthModeAuthBundle,
		AuthBundleJSON: "{invalid-json",
		HomeDir:        home,
	}); err == nil {
		t.Fatal("expected invalid JSON auth_bundle to fail")
	}
}

func TestInjectUsesNonRootHomeDirFromEnv(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX HOME env behavior verified on unix")
	}
	nonRootHome := filepath.Join(t.TempDir(), "home", "exorig")
	if err := os.MkdirAll(nonRootHome, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", nonRootHome)

	// OpenAI bundle without explicit HomeDir must resolve to $HOME/.codex/auth.json (never /root).
	codexInj, err := Inject(Payload{
		Provider:       ProviderOpenAI,
		AuthMode:       AuthModeAuthBundle,
		AuthBundleJSON: `{"access_token":"nonroot-codex"}`,
	})
	if err != nil {
		t.Fatalf("Inject openai under non-root HOME failed: %v", err)
	}
	defer codexInj.Cleanup()

	codexPath := filepath.Join(nonRootHome, ".codex", "auth.json")
	info, err := os.Stat(codexPath)
	if err != nil {
		t.Fatalf("expected %s to exist: %v", codexPath, err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 perms on %s, got %o", codexPath, info.Mode().Perm())
	}

	// Google bundle without explicit HomeDir must resolve to $HOME/.gemini/oauth_creds.json.
	googleInj, err := Inject(Payload{
		Provider:       ProviderGoogle,
		AuthMode:       AuthModeAuthBundle,
		AuthBundleJSON: `{"access_token":"nonroot-gemini"}`,
	})
	if err != nil {
		t.Fatalf("Inject google under non-root HOME failed: %v", err)
	}
	defer googleInj.Cleanup()

	googlePath := filepath.Join(nonRootHome, ".gemini", "oauth_creds.json")
	gInfo, err := os.Stat(googlePath)
	if err != nil {
		t.Fatalf("expected %s to exist: %v", googlePath, err)
	}
	if gInfo.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 perms on %s, got %o", googlePath, gInfo.Mode().Perm())
	}
}
