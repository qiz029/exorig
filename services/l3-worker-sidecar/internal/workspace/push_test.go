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
		IncludeDirty:  true,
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
			for _, a := range args {
				if a == "--force" || a == "--force-with-lease" || a == "-f" || strings.HasPrefix(a, "+") {
					t.Fatalf("SECURITY VIOLATION: force push flag/refspec forbidden in sidecar push: %#v", args)
				}
			}
			// Rewrite push destination to local bare repo so git push executes for real.
			realArgs := []string{"push", bareDir, args[len(args)-1]}
			return b.defaultGitExec(ctx, workdir, realArgs...)
		}
		if hasHeader && args[2] == "ls-remote" {
			// Rewrite remote name "origin" to local bare repo for ls-remote check.
			realArgs := append([]string{}, args[2:]...)
			for i, a := range realArgs {
				if a == "origin" {
					realArgs[i] = bareDir
				}
			}
			return b.defaultGitExec(ctx, workdir, realArgs...)
		}
		if hasHeader {
			t.Fatalf("local non-remote command should not receive auth header: %#v", args)
		}
		return b.defaultGitExec(ctx, workdir, args...)
	}

	res, err := b.Push(ctx, PushRequest{
		Alias:         "priv",
		Branch:        "exorig/priv-branch",
		CommitMessage: "private update",
		AuthToken:     tok,
		IncludeDirty:  true,
	})
	if err != nil {
		t.Fatalf("HTTPS Push failed: %v", err)
	}
	if !sawPushAuth || res.Status != "pushed" {
		t.Fatalf("expected transient HTTPS auth push, got res=%+v sawPushAuth=%v", res, sawPushAuth)
	}

	// Verify .git/config has zero token or extraHeader AND configures zero-leak exorig git-credential helper!
	cfgBytes, err := os.ReadFile(filepath.Join(wsRoot, "priv", ".git", "config"))
	if err != nil {
		t.Fatal(err)
	}
	cfgText := string(cfgBytes)
	if strings.Contains(cfgText, tok) || strings.Contains(cfgText, encoded) || strings.Contains(strings.ToLower(cfgText), "extraheader") {
		t.Fatalf("SECURITY VIOLATION: token leaked into .git/config:\n%s", cfgText)
	}
	if !strings.Contains(cfgText, "helper = !exorig git-credential") || !strings.Contains(cfgText, "useHttpPath = true") {
		t.Fatalf("expected zero-leak git credential helper in .git/config:\n%s", cfgText)
	}

	// Verify Push rejects protected branches, force push, and + / : refspecs
	for _, badReq := range []PushRequest{
		{Alias: "priv", Branch: "main"},
		{Alias: "priv", Branch: "master"},
		{Alias: "priv", Branch: "release/v1"},
		{Alias: "priv", Branch: "+exorig/feat"},
		{Alias: "priv", Branch: "HEAD:refs/heads/main"},
		{Alias: "priv", Branch: "exorig/feat", Force: true},
	} {
		if _, err := b.Push(ctx, badReq); !errors.Is(err, ErrInvalidRepo) {
			t.Fatalf("expected ErrInvalidRepo for %+v, got %v", badReq, err)
		}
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
		Alias:        "priv",
		Branch:       "exorig/priv-branch",
		AuthToken:    tok,
		IncludeDirty: true,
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

func TestPushCommittedOnlyLeavesDirtyAndUntrackedFilesUntouched(t *testing.T) {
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

	repoDir := filepath.Join(wsRoot, "app")
	mustGit(t, repoDir, "config", "user.name", "Agent")
	mustGit(t, repoDir, "config", "user.email", "agent@exorig.dev")

	// 1. Only dirty tracked edit + untracked file (ZERO local commits!) -> committed_only returns no_changes
	//    and leaves both dirty and untracked files untouched!
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("unstaged dirty edit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "scratch.tmp"), []byte("untracked file\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Default PushRequest (CommittedOnly omitted, IncludeDirty=false) MUST default to committed-only!
	resNoCommit, err := b.Push(ctx, PushRequest{
		Alias:  "app",
		Branch: "exorig/committed-only-1",
	})
	if err != nil {
		t.Fatalf("default committed_only push (no commits) failed: %v", err)
	}
	if resNoCommit.Status != "no_changes" || resNoCommit.CommitSHA != mainSHA || resNoCommit.UncommittedFilesCount != 2 || resNoCommit.IncludeDirty {
		t.Fatalf("expected no_changes with 2 uncommitted files, got %+v", resNoCommit)
	}
	statusAfter1 := mustGit(t, repoDir, "status", "--porcelain")
	if !strings.Contains(statusAfter1, "README.md") || !strings.Contains(statusAfter1, "scratch.tmp") {
		t.Fatalf("expected dirty and untracked files untouched, got status:\n%s", statusAfter1)
	}

	// 2. Switch to a feature branch and make a real local commit while keeping dirty files untouched.
	mustGit(t, repoDir, "checkout", "-b", "feat/auto-detected-branch")
	if err := os.WriteFile(filepath.Join(repoDir, "committed.txt"), []byte("committed feature\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, repoDir, "add", "committed.txt")
	mustGit(t, repoDir, "commit", "-m", "feat: real committed change")
	committedSHA := mustGit(t, repoDir, "rev-parse", "HEAD")

	// DryRun with omitted Branch MUST resolve current checked-out non-protected branch & NOT push!
	dryRes, err := b.Push(ctx, PushRequest{
		Alias:          "app",
		FallbackBranch: "exorig/fallback-unused",
		DryRun:         true,
	})
	if err != nil {
		t.Fatalf("dry_run push failed: %v", err)
	}
	if dryRes.Status != "dry_run" || !dryRes.DryRun || dryRes.TargetBranch != "feat/auto-detected-branch" || dryRes.CommitsToPush != 1 || dryRes.UncommittedFilesCount != 2 || dryRes.IncludeDirty {
		t.Fatalf("unexpected dry_run result: %+v", dryRes)
	}
	if _, err := b.runGit(ctx, bareDir, "rev-parse", "--verify", "refs/heads/feat/auto-detected-branch"); err == nil {
		t.Fatalf("dry_run MUST NOT push branch to remote")
	}

	// Real push with omitted Branch pushes to checked-out feature branch (committed-only by default)!
	resPush, err := b.Push(ctx, PushRequest{
		Alias:          "app",
		FallbackBranch: "exorig/fallback-unused",
	})
	if err != nil {
		t.Fatalf("default committed_only push failed: %v", err)
	}
	if resPush.Status != "pushed" || resPush.TargetBranch != "feat/auto-detected-branch" || resPush.CommitSHA != committedSHA || resPush.FilesChanged != 1 || resPush.CommitsToPush != 1 || resPush.UncommittedFilesCount != 2 {
		t.Fatalf("unexpected default push result: %+v", resPush)
	}

	// Verify bare repo received committed.txt ONLY (NOT dirty README.md, NOT untracked scratch.tmp).
	remoteSHA := mustGit(t, bareDir, "rev-parse", "refs/heads/feat/auto-detected-branch")
	if remoteSHA != committedSHA {
		t.Fatalf("bare repo SHA %s != committedSHA %s", remoteSHA, committedSHA)
	}
	remoteTree := mustGit(t, bareDir, "ls-tree", "--name-only", "refs/heads/feat/auto-detected-branch")
	if !strings.Contains(remoteTree, "committed.txt") || strings.Contains(remoteTree, "scratch.tmp") {
		t.Fatalf("unexpected remote tree:\n%s", remoteTree)
	}
	remoteReadme := mustGit(t, bareDir, "show", "refs/heads/feat/auto-detected-branch:README.md")
	if strings.Contains(remoteReadme, "unstaged dirty edit") {
		t.Fatalf("dirty unstaged edit should NOT have been pushed: %q", remoteReadme)
	}

	// Local working tree STILL has dirty README.md and untracked scratch.tmp untouched!
	statusAfter2 := mustGit(t, repoDir, "status", "--porcelain")
	if !strings.Contains(statusAfter2, "README.md") || !strings.Contains(statusAfter2, "scratch.tmp") {
		t.Fatalf("expected dirty and untracked files still untouched after push, got:\n%s", statusAfter2)
	}

	// 3. Second push with no new commits -> remote already matches HEAD -> no_changes!
	resAgain, err := b.Push(ctx, PushRequest{
		Alias:          "app",
		FallbackBranch: "exorig/fallback-unused",
	})
	if err != nil {
		t.Fatalf("second committed_only push failed: %v", err)
	}
	if resAgain.Status != "no_changes" || resAgain.CommitSHA != committedSHA {
		t.Fatalf("expected no_changes when remote matches HEAD, got %+v", resAgain)
	}
}

func TestInspectUnpushedAndDryRunCommits(t *testing.T) {
	ctx := context.Background()

	// Non-git workspace returns empty Count=0 cleanly
	emptyDir := t.TempDir()
	emptyRes, err := InspectUnpushed(ctx, emptyDir, "main")
	if err != nil {
		t.Fatalf("InspectUnpushed on non-git dir failed: %v", err)
	}
	if emptyRes.Count != 0 || emptyRes.UncommittedFilesCount != 0 || len(emptyRes.Commits) != 0 {
		t.Fatalf("expected empty summary on non-git dir, got %+v", emptyRes)
	}

	bareDir, _ := initTestBareRepo(t)
	wsRoot := t.TempDir()
	b := NewBootstrapper(wsRoot)
	if _, err := b.Bootstrap(ctx, BootstrapRequest{
		Repos: []RepoSpec{{Alias: "app", CloneURL: bareDir, Branch: "main", MountPath: "app"}},
	}); err != nil {
		t.Fatal(err)
	}

	repoDir := filepath.Join(wsRoot, "app")
	mustGit(t, repoDir, "config", "user.name", "Agent")
	mustGit(t, repoDir, "config", "user.email", "agent@exorig.dev")
	// Clean repo has 0 unpushed commits
	cleanRes, err := InspectUnpushed(ctx, wsRoot, "main")
	if err != nil {
		t.Fatalf("InspectUnpushed clean failed: %v", err)
	}
	if cleanRes.Count != 0 || cleanRes.Branch != "main" || cleanRes.UncommittedFilesCount != 0 {
		t.Fatalf("unexpected clean unpushed summary: %+v", cleanRes)
	}

	// Create feature branch with 2 local commits and 1 uncommitted file
	mustGit(t, repoDir, "checkout", "-b", "feat/p27-unpushed")
	if err := os.WriteFile(filepath.Join(repoDir, "c1.txt"), []byte("one\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, repoDir, "add", "c1.txt")
	mustGit(t, repoDir, "commit", "-m", "feat: first unpushed commit")

	if err := os.WriteFile(filepath.Join(repoDir, "c2.txt"), []byte("two\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, repoDir, "add", "c2.txt")
	mustGit(t, repoDir, "commit", "-m", "fix: second unpushed commit")

	if err := os.WriteFile(filepath.Join(repoDir, "dirty.txt"), []byte("wip\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	unpushed, err := InspectUnpushed(ctx, wsRoot, "main")
	if err != nil {
		t.Fatalf("InspectUnpushed with commits failed: %v", err)
	}
	if unpushed.Branch != "feat/p27-unpushed" || unpushed.Count != 2 || unpushed.UncommittedFilesCount != 1 || len(unpushed.Commits) != 2 {
		t.Fatalf("unexpected unpushed summary: %+v", unpushed)
	}
	if unpushed.Commits[0].Subject != "fix: second unpushed commit" || unpushed.Commits[0].Hash == "" || unpushed.Commits[0].ShortHash == "" {
		t.Fatalf("unexpected commit[0]: %+v", unpushed.Commits[0])
	}
	if unpushed.Commits[1].Subject != "feat: first unpushed commit" {
		t.Fatalf("unexpected commit[1]: %+v", unpushed.Commits[1])
	}

	// Push dry_run also populates unpushed_commits without mutating repo
	dryRes, err := b.Push(ctx, PushRequest{Alias: "app", DryRun: true})
	if err != nil {
		t.Fatalf("dry_run push failed: %v", err)
	}
	if len(dryRes.UnpushedCommits) != 2 || dryRes.UnpushedCommits[0].Subject != "fix: second unpushed commit" {
		t.Fatalf("expected dry_run unpushed_commits populated, got %+v", dryRes)
	}

	// Push commits, then fetch remote tracking ref -> unpushed count drops to 0!
	if _, err := b.Push(ctx, PushRequest{Alias: "app"}); err != nil {
		t.Fatalf("push failed: %v", err)
	}
	mustGit(t, repoDir, "fetch", "origin", "feat/p27-unpushed")
	afterPush, err := InspectUnpushed(ctx, wsRoot, "main")
	if err != nil {
		t.Fatalf("InspectUnpushed after push failed: %v", err)
	}
	if afterPush.Count != 0 || afterPush.UncommittedFilesCount != 1 {
		t.Fatalf("expected count=0 after push (dirty still 1), got %+v", afterPush)
	}
}
