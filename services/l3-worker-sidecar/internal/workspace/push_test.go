package workspace

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPushRealBareRepoNoChangesDirtyCommitAndAutoDetect(t *testing.T) {
	ctx := context.Background()
	bareDir, mainSHA := initTestBareRepo(t)
	wsRoot := t.TempDir()

	b := NewBootstrapper(wsRoot)
	if _, err := b.Bootstrap(ctx, BootstrapRequest{
		Repos: []RepoSpec{
			{Alias: "app", CloneURL: bareDir, Branch: "main", MountPath: "app"},
		},
	}); err != nil {
		t.Fatalf("Bootstrap failed: %v", err)
	}

	// 1. Clean repo with no changes -> returns status="no_changes" without pushing.
	resNoChange, err := b.Push(ctx, PushRequest{
		Branch: "exorig/worker-clean",
	})
	if err != nil {
		t.Fatalf("Push (no changes) failed: %v", err)
	}
	if resNoChange.Status != "no_changes" || resNoChange.FilesChanged != 0 || resNoChange.CommitSHA != mainSHA {
		t.Fatalf("expected no_changes, got %+v", resNoChange)
	}

	// 2. Edit files in workspace and push via auto-detected single repo (omitting alias/mount_path).
	if err := os.WriteFile(filepath.Join(wsRoot, "app", "feature.txt"), []byte("new feature\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	resPush, err := b.Push(ctx, PushRequest{
		Branch:        "exorig/worker-feat-1",
		CommitMessage: "feat: implement cloud task",
	})
	if err != nil {
		t.Fatalf("Push (dirty) failed: %v", err)
	}
	if resPush.Status != "pushed" || resPush.Branch != "exorig/worker-feat-1" || resPush.FilesChanged != 1 || resPush.CommitSHA == mainSHA {
		t.Fatalf("unexpected push result: %+v", resPush)
	}

	// Verify bare repo received the branch commit AND `main` was untouched!
	pushedSHA := mustGit(t, bareDir, "rev-parse", "refs/heads/exorig/worker-feat-1")
	if pushedSHA != resPush.CommitSHA {
		t.Fatalf("bare repo branch SHA %s != reported %s", pushedSHA, resPush.CommitSHA)
	}
	if mustGit(t, bareDir, "rev-parse", "refs/heads/main") != mainSHA {
		t.Fatalf("main branch should remain untouched at %s", mainSHA)
	}

	// 3. Path traversal in mount_path MUST be rejected.
	if _, err := b.Push(ctx, PushRequest{
		MountPath: "../escape",
		Branch:    "exorig/bad",
	}); !errors.Is(err, ErrInvalidMountPath) {
		t.Fatalf("expected ErrInvalidMountPath, got %v", err)
	}
}

func TestPushTransientAuthHeaderNoGitConfigLeakAndErrorScrub(t *testing.T) {
	ctx := context.Background()
	bareDir, _ := initTestBareRepo(t)
	wsRoot := t.TempDir()

	tok := "ghs_push_transient_secret_token_888"
	encoded := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + tok))
	wantHeader := "http.extraHeader=AUTHORIZATION: basic " + encoded
	httpsURL := "https://github.com/acme/private-repo.git"

	// Clone from bare repo, then set origin URL to HTTPS to exercise HTTPS transient push header.
	b := NewBootstrapper(wsRoot)
	if _, err := b.Bootstrap(ctx, BootstrapRequest{
		Repos: []RepoSpec{{Alias: "priv", CloneURL: bareDir, Branch: "main", MountPath: "priv"}},
	}); err != nil {
		t.Fatal(err)
	}
	mustGit(t, filepath.Join(wsRoot, "priv"), "remote", "set-url", "origin", httpsURL)
	if err := os.WriteFile(filepath.Join(wsRoot, "priv", "change.txt"), []byte("updated\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	var sawPushAuth bool
	b.GitExec = func(ctx context.Context, workdir string, args ...string) (string, string, error) {
		hasHeader := len(args) >= 3 && args[0] == "-c" && args[1] == wantHeader
		if hasHeader && args[2] == "push" {
			sawPushAuth = true
			// Rewrite push destination to local bare repo so git push executes for real.
			realArgs := []string{"push", "--force-with-lease", bareDir, args[len(args)-1]}
			return b.defaultGitExec(ctx, workdir, realArgs...)
		}
		if hasHeader {
			t.Fatalf("non-push command should not receive auth header: %#v", args)
		}
		return b.defaultGitExec(ctx, workdir, args...)
	}

	res, err := b.Push(ctx, PushRequest{
		Alias:         "priv",
		Branch:        "exorig/priv-branch",
		CommitMessage: "private update",
		AuthToken:     tok,
	})
	if err != nil {
		t.Fatalf("HTTPS Push failed: %v", err)
	}
	if !sawPushAuth || res.Status != "pushed" {
		t.Fatalf("expected transient HTTPS auth push, got res=%+v sawPushAuth=%v", res, sawPushAuth)
	}

	// Verify .git/config has zero token or extraHeader.
	cfgBytes, err := os.ReadFile(filepath.Join(wsRoot, "priv", ".git", "config"))
	if err != nil {
		t.Fatal(err)
	}
	cfgText := string(cfgBytes)
	if strings.Contains(cfgText, tok) || strings.Contains(cfgText, encoded) || strings.Contains(strings.ToLower(cfgText), "extraheader") {
		t.Fatalf("SECURITY VIOLATION: token leaked into .git/config:\n%s", cfgText)
	}

	// Simulate push failure echoing token -> error MUST scrub raw and base64 token!
	if err := os.WriteFile(filepath.Join(wsRoot, "priv", "change2.txt"), []byte("updated 2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	b.GitExec = func(ctx context.Context, workdir string, args ...string) (string, string, error) {
		for _, a := range args {
			if a == "push" {
				return "", "remote: denied AUTHORIZATION: basic " + encoded + " raw=" + tok, errors.New("exit 128 " + tok)
			}
		}
		return b.defaultGitExec(ctx, workdir, args...)
	}
	_, err = b.Push(ctx, PushRequest{
		Alias:     "priv",
		Branch:    "exorig/priv-branch",
		AuthToken: tok,
	})
	if err == nil {
		t.Fatal("expected push error")
	}
	if strings.Contains(err.Error(), tok) || strings.Contains(err.Error(), encoded) {
		t.Fatalf("SECURITY VIOLATION: push error leaked auth token: %s", err.Error())
	}
	if !strings.Contains(err.Error(), "[REDACTED]") {
		t.Fatalf("expected [REDACTED] in scrubbed error: %s", err.Error())
	}
}
