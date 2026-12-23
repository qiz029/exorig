package gitbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/exorig/l2-vcs-gateway/internal/checkpoint"
	"github.com/exorig/l2-vcs-gateway/internal/driver"
)

func mustGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	var out, errOut bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errOut
	if err := cmd.Run(); err != nil {
		t.Fatalf("git %v in %s failed: %v\nstderr: %s", args, dir, err, errOut.String())
	}
	return strings.TrimSpace(out.String())
}

// initBareRepoWithMain creates a real bare Git repository seeded with an initial commit on `main`.
func initBareRepoWithMain(t *testing.T) (bareDir string, mainSHA string) {
	t.Helper()
	root := t.TempDir()
	bareDir = filepath.Join(root, "remote.git")
	if err := os.MkdirAll(bareDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mustGit(t, bareDir, "init", "--bare", "--initial-branch=main")

	seedDir := filepath.Join(root, "seed")
	mustGit(t, root, "clone", bareDir, seedDir)
	if err := os.WriteFile(filepath.Join(seedDir, "README.md"), []byte("# Seed Repo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(seedDir, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(seedDir, "src/app.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(t, seedDir, "add", "--all")
	mustGit(t, seedDir, "-c", "user.name=Tester", "-c", "user.email=test@exorig.internal", "commit", "-m", "initial seed")
	mustGit(t, seedDir, "push", "origin", "HEAD:refs/heads/main")
	mainSHA = mustGit(t, bareDir, "rev-parse", "refs/heads/main")
	return bareDir, mainSHA
}

func TestGitBridgeImportAndExportPoliciesAgainstRealBareRepos(t *testing.T) {
	ctx := context.Background()
	bareDir, initialMainSHA := initBareRepoWithMain(t)

	vcs := driver.NewMemoryDriver()
	cpMgr := checkpoint.NewManager(checkpoint.NewMemoryStore())
	bridge := NewBridge(vcs, cpMgr, "s3://exorig-artifacts")

	// 1. Import from real bare Git repo into internal VCS branch.
	impRes, err := bridge.Import(ctx, ImportRequest{
		TenantID: "tenant-alpha",
		RepoID:   "project-1",
		Branch:   "main",
		GitURL:   bareDir,
		Ref:      "main",
		Author:   "bridge-test",
	})
	if err != nil {
		t.Fatalf("Import failed: %v", err)
	}
	if impRes.SourceCommitSHA != initialMainSHA {
		t.Fatalf("expected SourceCommitSHA=%s, got %s", initialMainSHA, impRes.SourceCommitSHA)
	}
	if len(impRes.ImportedPaths) != 2 {
		t.Fatalf("expected 2 imported files, got %v", impRes.ImportedPaths)
	}

	// 2. Make an internal commit including a code change AND an oversized binary (> 1024 bytes threshold).
	largeBinary := bytes.Repeat([]byte{0xAB, 0xCD}, 1024) // 2048 bytes
	commitRes, err := vcs.CommitRevision(ctx, driver.CommitRevisionRequest{
		TenantID: "tenant-alpha",
		RepoID:   "project-1",
		Branch:   "main",
		Message:  "add updated logic and large binary artifact",
		Author:   "worker-1",
		Files: map[string][]byte{
			"src/app.txt":         []byte("v2-improved\n"),
			"assets/payload.bin":  largeBinary,
		},
	})
	if err != nil {
		t.Fatalf("CommitRevision failed: %v", err)
	}

	// 3. Test all 3 LargeFilePolicies against the real bare Git repository.
	policies := []struct {
		id     string
		policy LargeFilePolicy
	}{
		{id: "20261223-inline", policy: PolicyInline},
		{id: "20261223-lfs", policy: PolicyGitLFS},
		{id: "20261223-manifest", policy: PolicyManifestPointer},
	}

	for _, tc := range policies {
		t.Run(string(tc.policy), func(t *testing.T) {
			cp, err := cpMgr.Create(ctx, checkpoint.CreateRequest{
				ID:          tc.id,
				TenantID:    "tenant-alpha",
				RepoID:      "project-1",
				Branch:      "main",
				Revision:    commitRes.Revision,
				TaskID:      "task-77",
				AgentID:     "agent-1",
				Intent:      "Ship v2 module and binary bundle",
				Summary:     "Validated all unit checks and captured visual artifacts",
				TestStatus:  checkpoint.TestStatusPassed,
				PreviewURLs: []string{"https://artifacts.exorig.internal/tenant-alpha/preview-1.png"},
			})
			if err != nil {
				t.Fatalf("Create checkpoint failed: %v", err)
			}

			expRes, err := bridge.ExportCheckpoint(ctx, ExportRequest{
				TenantID:                "tenant-alpha",
				CheckpointID:            cp.ID,
				TargetGitURL:            bareDir,
				BaseBranch:              "main",
				LargeFilePolicy:         tc.policy,
				LargeFileThresholdBytes: 1024,
			})
			if err != nil {
				t.Fatalf("ExportCheckpoint(%s) failed: %v", tc.policy, err)
			}

			wantBranch := "exorig/cp-" + tc.id
			if expRes.PushBranch != wantBranch {
				t.Fatalf("expected push branch %q, got %q", wantBranch, expRes.PushBranch)
			}
			if expRes.PR.HeadBranch != wantBranch || expRes.PR.BaseBranch != "main" {
				t.Fatalf("unexpected PR branch metadata: %+v", expRes.PR)
			}
			if len(expRes.LargeFilesHandled) != 1 || expRes.LargeFilesHandled[0].Path != "assets/payload.bin" {
				t.Fatalf("expected 1 handled large file, got %+v", expRes.LargeFilesHandled)
			}

			// CRITICAL SAFETY INVARIANT: `main` in bare repo MUST remain untouched!
			currentMainSHA := mustGit(t, bareDir, "rev-parse", "refs/heads/main")
			if currentMainSHA != initialMainSHA {
				t.Fatalf("SECURITY VIOLATION: main branch moved from %s to %s!", initialMainSHA, currentMainSHA)
			}

			// Verify pushed branch exists in bare repo and inspect exact committed tree!
			verifyDir := filepath.Join(t.TempDir(), "verify")
			mustGit(t, t.TempDir(), "clone", "--branch", wantBranch, bareDir, verifyDir)

			appBytes, err := os.ReadFile(filepath.Join(verifyDir, "src/app.txt"))
			if err != nil || string(appBytes) != "v2-improved\n" {
				t.Fatalf("expected updated src/app.txt on %s, got %q err=%v", wantBranch, string(appBytes), err)
			}

			switch tc.policy {
			case PolicyInline:
				binBytes, err := os.ReadFile(filepath.Join(verifyDir, "assets/payload.bin"))
				if err != nil || !bytes.Equal(binBytes, largeBinary) {
					t.Fatalf("inline policy should preserve binary intact; err=%v len=%d", err, len(binBytes))
				}
			case PolicyGitLFS:
				attrBytes, err := os.ReadFile(filepath.Join(verifyDir, ".gitattributes"))
				if err != nil || !strings.Contains(string(attrBytes), "assets/payload.bin filter=lfs") {
					t.Fatalf("git-lfs policy should write .gitattributes LFS rule; got %q err=%v", string(attrBytes), err)
				}
			case PolicyManifestPointer:
				if _, err := os.Stat(filepath.Join(verifyDir, "assets/payload.bin")); !os.IsNotExist(err) {
					t.Fatalf("manifest-pointer policy must exclude oversized binary from git tree")
				}
				manifestBytes, err := os.ReadFile(filepath.Join(verifyDir, ManifestRelPath))
				if err != nil {
					t.Fatalf("manifest-pointer policy missing manifest file: %v", err)
				}
				var manifest AssetManifest
				if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
					t.Fatalf("invalid manifest json: %v", err)
				}
				if len(manifest.Artifacts) != 1 || manifest.Artifacts[0].Path != "assets/payload.bin" || !strings.HasPrefix(manifest.Artifacts[0].ArtifactURI, "s3://exorig-artifacts/tenant-alpha/") {
					t.Fatalf("unexpected manifest content: %+v", manifest)
				}
			}
		})
	}
}
