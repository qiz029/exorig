package gitbridge

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/exorig/l2-vcs-gateway/internal/checkpoint"
	"github.com/exorig/l2-vcs-gateway/internal/driver"
)

func TestGitAuthArgsHTTPSOnly(t *testing.T) {
	tok := "ghs_test_transient_token_987654321"
	wantB64 := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + tok))

	// HTTPS URL gets transient -c http.extraHeader=Authorization: Basic ...
	args := gitAuthArgs("https://github.com/acme/private-repo.git", tok)
	if len(args) != 2 || args[0] != "-c" || args[1] != "http.extraHeader=Authorization: Basic "+wantB64 {
		t.Fatalf("unexpected HTTPS auth args: %#v", args)
	}

	// Non-HTTPS URLs (plain HTTP, SSH, local filesystem) MUST NOT receive auth headers.
	for _, nonHTTPS := range []string{
		"http://example.com/repo.git",
		"git@github.com:acme/private-repo.git",
		"/tmp/local-bare.git",
	} {
		if got := gitAuthArgs(nonHTTPS, tok); len(got) != 0 {
			t.Fatalf("expected no auth args for non-HTTPS URL %q, got %#v", nonHTTPS, got)
		}
	}

	// Empty token produces no auth args.
	if got := gitAuthArgs("https://github.com/acme/private-repo.git", ""); len(got) != 0 {
		t.Fatalf("expected no auth args for empty token, got %#v", got)
	}
}

func TestTransientGitAuthHeaderPassedOnlyToNetworkCommandsAndNotWrittenToGitConfig(t *testing.T) {
	ctx := context.Background()
	bareDir, _ := initBareRepoWithMain(t)

	tok := "ghs_super_secret_install_token_12345"
	wantHeader := "http.extraHeader=Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte("x-access-token:"+tok))
	httpsURL := "https://github.com/example-org/private-app.git"

	vcs := driver.NewMemoryDriver()
	cpMgr := checkpoint.NewManager(checkpoint.NewMemoryStore())
	bridge := NewBridge(vcs, cpMgr, "s3://exorig-artifacts")

	type gitCall struct {
		args []string
	}
	var recorded []gitCall
	var clonedGitConfig string

	// Intercept git calls: inspect transient auth args for HTTPS URL, then rewrite the remote URL
	// to our real local bare repo so git executes for real and we can inspect .git/config!
	bridge.gitExec = func(ctx context.Context, workdir string, args ...string) (string, string, error) {
		recorded = append(recorded, gitCall{args: append([]string(nil), args...)})

		realArgs := make([]string, len(args))
		copy(realArgs, args)
		var cloneDest string
		for i, a := range realArgs {
			if a == httpsURL {
				realArgs[i] = bareDir
				if i+1 < len(realArgs) {
					cloneDest = realArgs[i+1]
				}
			}
		}

		stdout, stderr, err := bridge.defaultGitExec(ctx, workdir, realArgs...)
		if err == nil && cloneDest != "" {
			cfgBytes, readErr := os.ReadFile(filepath.Join(cloneDest, ".git", "config"))
			if readErr == nil {
				clonedGitConfig = string(cfgBytes)
			}
		}
		return stdout, stderr, err
	}

	// 1. Run Import with HTTPS URL + transient AuthToken.
	impRes, err := bridge.Import(ctx, ImportRequest{
		TenantID:  "tenant-sec",
		RepoID:    "private-app",
		Branch:    "main",
		GitURL:    httpsURL,
		Ref:       "main",
		AuthToken: tok,
	})
	if err != nil {
		t.Fatalf("Import failed: %v", err)
	}
	if len(impRes.ImportedPaths) != 2 {
		t.Fatalf("expected 2 imported paths, got %v", impRes.ImportedPaths)
	}

	// Verify .git/config from real `git -c http.extraHeader=... clone` contains ZERO token or extraHeader!
	if clonedGitConfig == "" {
		t.Fatalf("expected to read .git/config from cloned workspace")
	}
	encodedTok := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + tok))
	if strings.Contains(clonedGitConfig, tok) ||
		strings.Contains(clonedGitConfig, encodedTok) ||
		strings.Contains(strings.ToLower(clonedGitConfig), "extraheader") ||
		strings.Contains(clonedGitConfig, "x-access-token") {
		t.Fatalf("SECURITY VIOLATION: transient auth leaked into .git/config:\n%s", clonedGitConfig)
	}

	// 2. Commit change and run ExportCheckpoint with HTTPS URL + transient AuthToken.
	commitRes, err := vcs.CommitRevision(ctx, driver.CommitRevisionRequest{
		TenantID: "tenant-sec",
		RepoID:   "private-app",
		Branch:   "main",
		Message:  "update app",
		Author:   "worker-1",
		Files:    map[string][]byte{"src/app.txt": []byte("v2-private\n")},
	})
	if err != nil {
		t.Fatal(err)
	}
	cp, err := cpMgr.Create(ctx, checkpoint.CreateRequest{
		ID:         "20261223-sec",
		TenantID:   "tenant-sec",
		RepoID:     "private-app",
		Branch:     "main",
		Revision:   commitRes.Revision,
		TaskID:     "task-sec",
		AgentID:    "agent-sec",
		Intent:     "Private repo update",
		Summary:    "Verified transient git auth",
		TestStatus: checkpoint.TestStatusPassed,
	})
	if err != nil {
		t.Fatal(err)
	}

	expRes, err := bridge.ExportCheckpoint(ctx, ExportRequest{
		TenantID:        "tenant-sec",
		CheckpointID:    cp.ID,
		TargetGitURL:    httpsURL,
		BaseBranch:      "main",
		LargeFilePolicy: PolicyInline,
		AuthToken:       tok,
	})
	if err != nil {
		t.Fatalf("ExportCheckpoint failed: %v", err)
	}
	if expRes.PushBranch != "exorig/cp-20261223-sec" {
		t.Fatalf("unexpected export branch: %q", expRes.PushBranch)
	}

	// Verify clone & push received `-c http.extraHeader=Authorization: Basic ...` BEFORE the subcommand,
	// while local commands (checkout, add, commit, rev-parse) did NOT receive the auth header!
	sawCloneAuth := false
	sawPushAuth := false
	for _, call := range recorded {
		hasHeader := len(call.args) >= 3 && call.args[0] == "-c" && call.args[1] == wantHeader
		var subcmd string
		if hasHeader {
			subcmd = call.args[2]
		} else if len(call.args) > 0 {
			subcmd = call.args[0]
		}
		switch subcmd {
		case "clone":
			if !hasHeader {
				t.Fatalf("expected clone to receive transient auth header before subcommand, got: %#v", call.args)
			}
			sawCloneAuth = true
		case "push":
			if !hasHeader {
				t.Fatalf("expected push to receive transient auth header before subcommand, got: %#v", call.args)
			}
			sawPushAuth = true
		default:
			if hasHeader {
				t.Fatalf("local git command %q should NOT receive auth header: %#v", subcmd, call.args)
			}
		}
	}
	if !sawCloneAuth || !sawPushAuth {
		t.Fatalf("expected both clone and push auth calls (clone=%v push=%v)", sawCloneAuth, sawPushAuth)
	}
}

func TestGitErrorScrubsAuthToken(t *testing.T) {
	ctx := context.Background()
	tok := "ghs_DO_NOT_LEAK_THIS_TOKEN_999"
	encoded := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + tok))

	vcs := driver.NewMemoryDriver()
	cpMgr := checkpoint.NewManager(checkpoint.NewMemoryStore())
	bridge := NewBridge(vcs, cpMgr, "s3://exorig-artifacts")

	// Simulate git failing with stderr and error strings echoing both raw token and Basic auth header.
	bridge.gitExec = func(_ context.Context, _ string, _ ...string) (string, string, error) {
		return "",
			"fatal: Authentication failed for 'https://x-access-token:" + tok + "@github.com/acme/repo.git'\nAuthorization: Basic " + encoded,
			errors.New("exit status 128: token=" + tok)
	}

	_, err := bridge.Import(ctx, ImportRequest{
		TenantID:  "tenant-1",
		RepoID:    "repo-1",
		Branch:    "main",
		GitURL:    "https://github.com/acme/repo.git",
		AuthToken: tok,
	})
	if err == nil {
		t.Fatalf("expected Import to fail on simulated git error")
	}
	errStr := err.Error()
	if strings.Contains(errStr, tok) {
		t.Fatalf("SECURITY VIOLATION: raw auth token leaked in error message: %s", errStr)
	}
	if strings.Contains(errStr, encoded) {
		t.Fatalf("SECURITY VIOLATION: base64 auth token leaked in error message: %s", errStr)
	}
	if !strings.Contains(errStr, "[REDACTED]") {
		t.Fatalf("expected [REDACTED] placeholder in scrubbed error: %s", errStr)
	}
}

func TestMultiRepoImportAndExportScrubTokenOnFailure(t *testing.T) {
	ctx := context.Background()
	tok := "ghs_MULTI_REPO_SECRET_777"
	encoded := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + tok))

	vcs := driver.NewMemoryDriver()
	cpMgr := checkpoint.NewManager(checkpoint.NewMemoryStore())
	bridge := NewBridge(vcs, cpMgr, "s3://exorig-artifacts")

	var capturedArgs []string
	bridge.gitExec = func(_ context.Context, _ string, args ...string) (string, string, error) {
		capturedArgs = append([]string(nil), args...)
		return "", "remote: Invalid token " + tok + " (Authorization: Basic " + encoded + ")", errors.New("exit status 128")
	}

	_, err := bridge.ImportProjectRepos(ctx, ImportProjectReposRequest{
		TenantID:  "tenant-1",
		ProjectID: "proj-1",
		Branch:    "main",
		AuthToken: tok,
		Repos: []ProjectRepoMount{
			{RepoID: "r1", Alias: "app", GitURL: "https://github.com/acme/app.git", MountPath: "app"},
		},
	})
	if err == nil {
		t.Fatalf("expected multi-repo import error")
	}
	if len(capturedArgs) < 3 || capturedArgs[0] != "-c" || capturedArgs[1] != "http.extraHeader=Authorization: Basic "+encoded || capturedArgs[2] != "clone" {
		t.Fatalf("expected transient auth header before clone, got %#v", capturedArgs)
	}
	if strings.Contains(err.Error(), tok) || strings.Contains(err.Error(), encoded) {
		t.Fatalf("SECURITY VIOLATION: multi-repo error leaked auth token: %s", err.Error())
	}
}
