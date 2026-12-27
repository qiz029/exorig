package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/exorig/cli/internal/skill"
	"github.com/exorig/cli/internal/upgrade"
	"github.com/exorig/cli/internal/version"
)

func TestCLIVersionSkillAndUpgradeCommands(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".claude", "skills"), 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. `exorig version --json`
	var outBuf, errBuf bytes.Buffer
	err := Execute(context.Background(), []string{"version", "--json"}, Dependencies{
		Out:     &outBuf,
		ErrOut:  &errBuf,
		HomeDir: func() (string, error) { return home, nil },
		Getenv:  func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("exorig version --json failed: %v", err)
	}
	var verInfo version.Info
	if err := json.Unmarshal(outBuf.Bytes(), &verInfo); err != nil {
		t.Fatalf("invalid version json %q: %v", outBuf.String(), err)
	}
	if verInfo.SkillSHA256 != skill.SHA256() || verInfo.Platform == "" {
		t.Fatalf("unexpected version info: %+v", verInfo)
	}

	// 2. `exorig skill install --json` and `exorig skill status --json`
	outBuf.Reset()
	errBuf.Reset()
	err = Execute(context.Background(), []string{"skill", "install", "--json"}, Dependencies{
		Out:     &outBuf,
		ErrOut:  &errBuf,
		HomeDir: func() (string, error) { return home, nil },
		Getenv:  func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("exorig skill install --json failed: %v", err)
	}
	var instRes skill.InstallResult
	if err := json.Unmarshal(outBuf.Bytes(), &instRes); err != nil {
		t.Fatalf("decode skill install json: %v", err)
	}
	if len(instRes.Targets) != 2 {
		t.Fatalf("expected canonical + .claude targets, got %+v", instRes.Targets)
	}

	outBuf.Reset()
	err = Execute(context.Background(), []string{"skill", "status", "--json"}, Dependencies{
		Out:     &outBuf,
		ErrOut:  &errBuf,
		HomeDir: func() (string, error) { return home, nil },
		Getenv:  func(string) string { return "" },
	})
	if err != nil {
		t.Fatalf("exorig skill status --json failed: %v", err)
	}
	var stRes skill.StatusResult
	if err := json.Unmarshal(outBuf.Bytes(), &stRes); err != nil || !stRes.InSync {
		t.Fatalf("expected InSync=true status, got %+v err=%v", stRes, err)
	}

	// 3. `exorig upgrade --check --json` and `exorig upgrade --yes --json` against mock release server.
	newBin := []byte("#!/bin/sh\necho exorig-0.9.0\n")
	sum := sha256.Sum256(newBin)
	newHash := hex.EncodeToString(sum[:])

	var relSrv *httptest.Server
	relSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest.json":
			_ = json.NewEncoder(w).Encode(upgrade.Manifest{
				Version: "0.9.0",
				Notes:   "Release 0.9.0",
				Artifacts: map[string]upgrade.Artifact{
					"darwin/arm64": {
						URL:    relSrv.URL + "/releases/v0.9.0/exorig-darwin-arm64",
						SHA256: newHash,
						Size:   int64(len(newBin)),
					},
				},
			})
		case "/releases/v0.9.0/exorig-darwin-arm64":
			_, _ = w.Write(newBin)
		default:
			http.NotFound(w, r)
		}
	}))
	defer relSrv.Close()

	fakeExe := filepath.Join(t.TempDir(), "exorig")
	if err := os.WriteFile(fakeExe, []byte("old-binary"), 0o755); err != nil {
		t.Fatal(err)
	}

	envFn := func(k string) string {
		if k == "EXORIG_RELEASE_BASE_URL" {
			return relSrv.URL
		}
		return ""
	}

	outBuf.Reset()
	errBuf.Reset()
	err = Execute(context.Background(), []string{"upgrade", "--check", "--json"}, Dependencies{
		Out:            &outBuf,
		ErrOut:         &errBuf,
		HTTPClient:     relSrv.Client(),
		HomeDir:        func() (string, error) { return home, nil },
		Getenv:         envFn,
		ExecutablePath: fakeExe,
		Platform:       "darwin/arm64",
	})
	if err != nil {
		t.Fatalf("exorig upgrade --check --json failed: %v", err)
	}
	var chk upgrade.Result
	if err := json.Unmarshal(outBuf.Bytes(), &chk); err != nil || !chk.UpdateAvailable || chk.Upgraded {
		t.Fatalf("unexpected upgrade --check json: %+v err=%v", chk, err)
	}

	outBuf.Reset()
	errBuf.Reset()
	skillSynced := false
	err = Execute(context.Background(), []string{"upgrade", "--yes", "--json"}, Dependencies{
		Out:            &outBuf,
		ErrOut:         &errBuf,
		HTTPClient:     relSrv.Client(),
		HomeDir:        func() (string, error) { return home, nil },
		Getenv:         envFn,
		ExecutablePath: fakeExe,
		Platform:       "darwin/arm64",
		RunSkillSync: func(_ context.Context, _ string) ([]byte, error) {
			skillSynced = true
			return []byte(`{"skill_name":"exorig-setup"}`), nil
		},
	})
	if err != nil {
		t.Fatalf("exorig upgrade --yes --json failed: %v", err)
	}
	var up upgrade.Result
	if err := json.Unmarshal(outBuf.Bytes(), &up); err != nil || !up.Upgraded || !up.SkillSynced || !skillSynced {
		t.Fatalf("unexpected upgrade --yes result: %+v err=%v synced=%v", up, err, skillSynced)
	}

	// 4. Verify --json / non-TTY invocations stay 100% silent on stderr (Wave 27 anti-spam fix),
	// while an interactive non-JSON TTY prints the hint once and throttles for 24h!
	outBuf.Reset()
	errBuf.Reset()
	err = Execute(context.Background(), []string{"skill", "status", "--json"}, Dependencies{
		Out:         &outBuf,
		ErrOut:      &errBuf,
		HTTPClient:  relSrv.Client(),
		SessionPath: filepath.Join(home, ".exorig", "session.json"),
		HomeDir:     func() (string, error) { return home, nil },
		Getenv:      envFn,
		IsTTY:       func(io.Writer) bool { return true },
		Now:         func() time.Time { return time.Date(2026, 12, 23, 22, 30, 0, 0, time.UTC) },
	})
	if err != nil {
		t.Fatalf("skill status --json failed: %v", err)
	}
	var pureJSON skill.StatusResult
	if err := json.Unmarshal(outBuf.Bytes(), &pureJSON); err != nil {
		t.Fatalf("stdout was polluted! stdout=%q err=%v", outBuf.String(), err)
	}
	if errBuf.Len() != 0 {
		t.Fatalf("expected --json invocation to suppress update notice on stderr, got %q", errBuf.String())
	}

	// Interactive TTY without --json prints once, then stays silent on second invocation within 24h.
	outBuf.Reset()
	errBuf.Reset()
	ttyDeps := Dependencies{
		Out:         &outBuf,
		ErrOut:      &errBuf,
		HTTPClient:  relSrv.Client(),
		SessionPath: filepath.Join(home, ".exorig", "session.json"),
		HomeDir:     func() (string, error) { return home, nil },
		Getenv:      envFn,
		IsTTY:       func(io.Writer) bool { return true },
		Now:         func() time.Time { return time.Date(2026, 12, 23, 22, 30, 0, 0, time.UTC) },
	}
	if err := Execute(context.Background(), []string{"skill", "status"}, ttyDeps); err != nil {
		t.Fatalf("skill status (TTY) failed: %v", err)
	}
	if !strings.Contains(errBuf.String(), "0.9.0") {
		t.Fatalf("expected update hint on interactive TTY stderr, got %q", errBuf.String())
	}
	errBuf.Reset()
	if err := Execute(context.Background(), []string{"skill", "status"}, ttyDeps); err != nil {
		t.Fatalf("second skill status (TTY) failed: %v", err)
	}
	if errBuf.Len() != 0 {
		t.Fatalf("expected second TTY call within 24h to stay silent, got %q", errBuf.String())
	}
}
