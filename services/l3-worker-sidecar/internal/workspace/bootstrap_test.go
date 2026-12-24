package workspace

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func mustGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, stderr.String())
	}
	return strings.TrimSpace(stdout.String())
}

func initTestBareRepo(t *testing.T) (bareDir string, headSHA string) {
	t.Helper()
	root := t.TempDir()
	bareDir = filepath.Join(root, "origin.git")
	if err := os.MkdirAll(bareDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mustGit(t, bareDir, "init", "--bare", "--initial-branch=main")

	seed := filepath.Join(root, "seed")
	mustGit(t, root, "clone", bareDir, seed)
	if err := os.WriteFile(filepath.Join(seed, "README.md"), []byte("# Worker Repo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, seed, "add", "--all")
	mustGit(t, seed, "-c", "user.name=Seed", "-c", "user.email=seed@exorig.dev", "commit", "-m", "initial")
	mustGit(t, seed, "push", "origin", "HEAD:refs/heads/main")
	headSHA = mustGit(t, bareDir, "rev-parse", "refs/heads/main")
	return bareDir, headSHA
}

func TestResolveMountPathRejectsTraversal(t *testing.T) {
	ws := t.TempDir()

	// Valid relative and inside-workspace paths.
	got, err := ResolveMountPath(ws, "app", "")
	if err != nil || got != filepath.Join(ws, "app") {
		t.Fatalf("expected %s, got %q err=%v", filepath.Join(ws, "app"), got, err)
	}
	got2, err := ResolveMountPath(ws, "app", filepath.Join(ws, "services", "api"))
	if err != nil || got2 != filepath.Join(ws, "services", "api") {
		t.Fatalf("expected nested inside workspace, got %q err=%v", got2, err)
	}

	// Forbidden traversal / escape / root paths.
	for _, bad := range []string{
		"../escape",
		"sub/../../escape",
		"/etc/passwd",
		ws,
		".git",
		".git/hooks",
	} {
		if _, err := ResolveMountPath(ws, "app", bad); !errors.Is(err, ErrInvalidMountPath) {
			t.Fatalf("expected ErrInvalidMountPath for %q, got %v", bad, err)
		}
	}
}

func TestBootstrapRealBareRepoTransientAuthAndNoGitConfigLeak(t *testing.T) {
	ctx := context.Background()
	bareDir, headSHA := initTestBareRepo(t)
	wsRoot := t.TempDir()

	tok := "ghs_worker_sidecar_secret_token_42"
	encoded := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + tok))
	wantHeader := "http.extraHeader=AUTHORIZATION: basic " + encoded
	httpsURL := "https://github.com/acme/private-project.git"

	b := NewBootstrapper(wsRoot)
	var sawCloneHeader, sawFetchHeader bool

	// Intercept git calls to assert transient header on HTTPS network commands, then map httpsURL -> local bare repo.
	b.GitExec = func(ctx context.Context, workdir string, args ...string) (string, string, error) {
		hasHeader := len(args) >= 3 && args[0] == "-c" && args[1] == wantHeader
		var subcmd string
		if hasHeader {
			subcmd = args[2]
		} else if len(args) > 0 {
			subcmd = args[0]
		}
		switch subcmd {
		case "clone":
			if !hasHeader {
				t.Fatalf("expected clone to receive transient auth header before subcommand, got %#v", args)
			}
			sawCloneHeader = true
		case "fetch":
			if !hasHeader {
				t.Fatalf("expected fetch to receive transient auth header before subcommand, got %#v", args)
			}
			sawFetchHeader = true
		default:
			if hasHeader {
				t.Fatalf("local git command %q must NOT receive auth header: %#v", subcmd, args)
			}
		}

		realArgs := make([]string, len(args))
		copy(realArgs, args)
		for i, a := range realArgs {
			if a == httpsURL {
				realArgs[i] = bareDir
			}
		}
		return b.defaultGitExec(ctx, workdir, realArgs...)
	}

	// 1. Initial clone.
	res1, err := b.Bootstrap(ctx, BootstrapRequest{
		GitUserName:  "ExoRig Agent",
		GitUserEmail: "agent@exorig.dev",
		Repos: []RepoSpec{
			{
				Alias:     "app",
				CloneURL:  httpsURL,
				Branch:    "main",
				MountPath: "app",
				AuthToken: tok,
			},
		},
	})
	if err != nil {
		t.Fatalf("Bootstrap clone failed: %v", err)
	}
	if !sawCloneHeader || len(res1.Repos) != 1 || res1.Repos[0].Action != "cloned" || res1.Repos[0].HeadSHA != headSHA {
		t.Fatalf("unexpected clone result: %+v sawCloneHeader=%v", res1, sawCloneHeader)
	}

	// Verify .git/config contains ZERO token, base64, or extraHeader!
	cfgBytes, err := os.ReadFile(filepath.Join(wsRoot, "app", ".git", "config"))
	if err != nil {
		t.Fatalf("read .git/config: %v", err)
	}
	cfgText := string(cfgBytes)
	if strings.Contains(cfgText, tok) ||
		strings.Contains(cfgText, encoded) ||
		strings.Contains(strings.ToLower(cfgText), "extraheader") ||
		strings.Contains(cfgText, "x-access-token") {
		t.Fatalf("SECURITY VIOLATION: auth token leaked into .git/config:\n%s", cfgText)
	}

	// 2. Re-run Bootstrap on existing repo -> fetches + updates cleanly with transient header.
	res2, err := b.Bootstrap(ctx, BootstrapRequest{
		Repos: []RepoSpec{
			{
				Alias:     "app",
				CloneURL:  httpsURL,
				Branch:    "main",
				MountPath: "app",
				AuthToken: tok,
			},
		},
	})
	if err != nil {
		t.Fatalf("Bootstrap update failed: %v", err)
	}
	if !sawFetchHeader || res2.Repos[0].Action != "updated" {
		t.Fatalf("expected updated repo with transient fetch header: %+v sawFetchHeader=%v", res2, sawFetchHeader)
	}
}

func TestBootstrapScrubsAuthTokenOnError(t *testing.T) {
	tok := "ghs_NEVER_PRINT_THIS_SECRET_999"
	encoded := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + tok))

	b := NewBootstrapper(t.TempDir())
	b.GitExec = func(_ context.Context, _ string, _ ...string) (string, string, error) {
		return "",
			"fatal: Authentication failed with AUTHORIZATION: basic " + encoded + " token=" + tok,
			errors.New("exit status 128 (" + tok + ")")
	}

	_, err := b.Bootstrap(context.Background(), BootstrapRequest{
		Repos: []RepoSpec{
			{
				Alias:     "priv",
				CloneURL:  "https://github.com/acme/priv.git",
				Branch:    "main",
				AuthToken: tok,
			},
		},
	})
	if err == nil {
		t.Fatal("expected bootstrap error")
	}
	if strings.Contains(err.Error(), tok) || strings.Contains(err.Error(), encoded) {
		t.Fatalf("SECURITY VIOLATION: auth token leaked in bootstrap error: %s", err.Error())
	}
	if !strings.Contains(err.Error(), "[REDACTED]") {
		t.Fatalf("expected [REDACTED] in scrubbed error: %s", err.Error())
	}
}
