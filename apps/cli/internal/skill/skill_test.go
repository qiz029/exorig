package skill

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestEmbeddedSkillParityWithRepoSkill(t *testing.T) {
	repoSkillPath := filepath.Join("..", "..", "..", "..", "skills", "exorig-setup", "SKILL.md")
	repoBytes, err := os.ReadFile(repoSkillPath)
	if err != nil {
		t.Fatalf("read repo SKILL.md at %s: %v", repoSkillPath, err)
	}
	if !bytes.Equal(Content, repoBytes) {
		t.Fatalf("apps/cli/internal/skill/SKILL.md is out of sync with skills/exorig-setup/SKILL.md — copy skills/exorig-setup/SKILL.md to keep embedded skill byte-for-byte identical")
	}
	if len(Content) == 0 || len(SHA256()) != 64 {
		t.Fatalf("invalid embedded skill content or SHA256")
	}
}

func TestSkillInstallIdempotencyMultiDirAndStatus(t *testing.T) {
	home := t.TempDir()

	// Pre-create two existing agent skill directories; leave the other two absent.
	claudeDir := filepath.Join(home, ".claude", "skills")
	codexDir := filepath.Join(home, ".codex", "skills")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(codexDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Status before install: not in sync, 3 missing targets (canonical + claude + codex).
	stBefore, err := Status(home)
	if err != nil {
		t.Fatalf("Status before install: %v", err)
	}
	if stBefore.InSync || len(stBefore.Targets) != 3 {
		t.Fatalf("expected not in sync with 3 targets, got %+v", stBefore)
	}

	// 1. First install -> installs canonical + existing claude + existing codex; does NOT create absent gemini dirs.
	res1, err := Install(InstallOptions{HomeDir: home})
	if err != nil {
		t.Fatalf("first Install failed: %v", err)
	}
	if len(res1.Targets) != 3 {
		t.Fatalf("expected 3 installed targets, got %+v", res1.Targets)
	}
	for _, tr := range res1.Targets {
		if tr.Status != "installed" || tr.SHA256 != SHA256() {
			t.Fatalf("expected status=installed with matching sha, got %+v", tr)
		}
	}
	if _, err := os.Stat(filepath.Join(home, ".gemini", "antigravity", "skills")); !os.IsNotExist(err) {
		t.Fatalf("absent agent skill dir should NOT be created without --all")
	}

	// 2. Second install -> idempotent (all 3 report unchanged).
	res2, err := Install(InstallOptions{HomeDir: home})
	if err != nil {
		t.Fatalf("second Install failed: %v", err)
	}
	for _, tr := range res2.Targets {
		if tr.Status != "unchanged" {
			t.Fatalf("expected idempotent status=unchanged, got %+v", tr)
		}
	}

	// Status should now be fully in sync.
	stAfter, err := Status(home)
	if err != nil || !stAfter.InSync {
		t.Fatalf("expected Status InSync=true, got %+v err=%v", stAfter, err)
	}

	// 3. Modify one installed file -> Status reports outdated, Install updates ONLY that file.
	codexFile := filepath.Join(codexDir, SkillName, SkillFileName)
	if err := os.WriteFile(codexFile, []byte("stale skill content\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	stOutdated, err := Status(home)
	if err != nil || stOutdated.InSync {
		t.Fatalf("expected Status InSync=false after tamper, got %+v err=%v", stOutdated, err)
	}
	res3, err := Install(InstallOptions{HomeDir: home})
	if err != nil {
		t.Fatalf("third Install failed: %v", err)
	}
	var updatedCount, unchangedCount int
	for _, tr := range res3.Targets {
		switch tr.Status {
		case "updated":
			updatedCount++
		case "unchanged":
			unchangedCount++
		}
	}
	if updatedCount != 1 || unchangedCount != 2 {
		t.Fatalf("expected 1 updated and 2 unchanged, got %+v", res3.Targets)
	}

	// 4. Install with All=true installs into canonical + all 4 known agent dirs (5 total).
	resAll, err := Install(InstallOptions{HomeDir: home, All: true})
	if err != nil {
		t.Fatalf("Install(All=true) failed: %v", err)
	}
	if len(resAll.Targets) != 5 {
		t.Fatalf("expected 5 targets with All=true, got %+v", resAll.Targets)
	}

	// 5. Custom --target installs strictly to that directory.
	customDir := filepath.Join(t.TempDir(), "custom-skills")
	resCustom, err := Install(InstallOptions{HomeDir: home, TargetDir: customDir})
	if err != nil {
		t.Fatalf("Install(TargetDir) failed: %v", err)
	}
	wantCustom := filepath.Join(customDir, SkillName, SkillFileName)
	if len(resCustom.Targets) != 1 || resCustom.Targets[0].Path != wantCustom || resCustom.Targets[0].Status != "installed" {
		t.Fatalf("unexpected custom target result: %+v", resCustom.Targets)
	}
}
