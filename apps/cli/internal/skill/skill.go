package skill

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	// SkillName is the directory name under each agent skills root.
	SkillName = "exorig-setup"
	// SkillFileName is the canonical skill markdown file name.
	SkillFileName = "SKILL.md"
)

//go:embed SKILL.md
var Content []byte

// SHA256 returns the lowercase hex SHA-256 checksum of the embedded SKILL.md bytes.
func SHA256() string {
	sum := sha256.Sum256(Content)
	return hex.EncodeToString(sum[:])
}

// CanonicalSkillsRoot returns ~/.agents/skills.
func CanonicalSkillsRoot(homeDir string) string {
	return filepath.Join(homeDir, ".agents", "skills")
}

// KnownAgentSkillsRoots returns the standard agent CLI skill directories to keep in sync.
func KnownAgentSkillsRoots(homeDir string) []string {
	return []string{
		filepath.Join(homeDir, ".claude", "skills"),
		filepath.Join(homeDir, ".codex", "skills"),
		filepath.Join(homeDir, ".gemini", "antigravity", "skills"),
		filepath.Join(homeDir, ".gemini", "antigravity-cli", "skills"),
	}
}

// InstallOptions controls where the embedded onboarding Skill is installed.
type InstallOptions struct {
	HomeDir   string
	TargetDir string
	All       bool
}

// TargetResult reports the outcome of installing/checking a single skill target file.
type TargetResult struct {
	Path      string `json:"path"`
	Status    string `json:"status"` // "installed" | "updated" | "unchanged" | "outdated" | "missing"
	SHA256    string `json:"sha256,omitempty"`
	Canonical bool   `json:"canonical,omitempty"`
}

// InstallResult summarizes a skill install operation.
type InstallResult struct {
	SkillName      string         `json:"skill_name"`
	EmbeddedSHA256 string         `json:"embedded_sha256"`
	Targets        []TargetResult `json:"targets"`
}

// StatusResult summarizes current installed skill parity across canonical and known agent directories.
type StatusResult struct {
	SkillName      string         `json:"skill_name"`
	EmbeddedSHA256 string         `json:"embedded_sha256"`
	InSync         bool           `json:"in_sync"`
	Targets        []TargetResult `json:"targets"`
}

// Install writes the embedded SKILL.md idempotently (comparing SHA-256 before writing):
//   - When TargetDir is set: installs strictly to <TargetDir>/exorig-setup/SKILL.md.
//   - Otherwise: always installs to ~/.agents/skills/exorig-setup/SKILL.md AND
//     automatically updates any existing ~/.claude/skills, ~/.codex/skills,
//     ~/.gemini/antigravity/skills, or ~/.gemini/antigravity-cli/skills directory
//     (or all of them when All is true).
func Install(opts InstallOptions) (*InstallResult, error) {
	home := opts.HomeDir
	if home == "" {
		var err error
		home, err = os.UserHomeDir()
		if err != nil {
			return nil, fmt.Errorf("resolve user home directory: %w", err)
		}
	}

	embeddedHash := SHA256()
	var targets []TargetResult

	if strings.TrimSpace(opts.TargetDir) != "" {
		filePath := skillFilePathForTarget(opts.TargetDir)
		res, err := installSingle(filePath, embeddedHash, false)
		if err != nil {
			return nil, err
		}
		targets = append(targets, res)
		return &InstallResult{
			SkillName:      SkillName,
			EmbeddedSHA256: embeddedHash,
			Targets:        targets,
		}, nil
	}

	// 1. Always install/sync canonical ~/.agents/skills/exorig-setup/SKILL.md.
	canonicalPath := filepath.Join(CanonicalSkillsRoot(home), SkillName, SkillFileName)
	canonRes, err := installSingle(canonicalPath, embeddedHash, true)
	if err != nil {
		return nil, err
	}
	targets = append(targets, canonRes)

	// 2. Automatically sync any existing known agent skill directories (or all when --all).
	for _, root := range KnownAgentSkillsRoots(home) {
		if !opts.All && !dirExists(root) {
			continue
		}
		filePath := filepath.Join(root, SkillName, SkillFileName)
		res, err := installSingle(filePath, embeddedHash, false)
		if err != nil {
			return nil, err
		}
		targets = append(targets, res)
	}

	return &InstallResult{
		SkillName:      SkillName,
		EmbeddedSHA256: embeddedHash,
		Targets:        targets,
	}, nil
}

// Status inspects the canonical ~/.agents/skills target and all existing known agent skill directories.
func Status(homeDir string) (*StatusResult, error) {
	if homeDir == "" {
		var err error
		homeDir, err = os.UserHomeDir()
		if err != nil {
			return nil, fmt.Errorf("resolve user home directory: %w", err)
		}
	}

	embeddedHash := SHA256()
	inSync := true
	var targets []TargetResult

	canonicalPath := filepath.Join(CanonicalSkillsRoot(homeDir), SkillName, SkillFileName)
	canonRes := inspectSingle(canonicalPath, embeddedHash, true)
	if canonRes.Status != "installed" {
		inSync = false
	}
	targets = append(targets, canonRes)

	for _, root := range KnownAgentSkillsRoots(homeDir) {
		if !dirExists(root) {
			continue
		}
		filePath := filepath.Join(root, SkillName, SkillFileName)
		res := inspectSingle(filePath, embeddedHash, false)
		if res.Status != "installed" {
			inSync = false
		}
		targets = append(targets, res)
	}

	return &StatusResult{
		SkillName:      SkillName,
		EmbeddedSHA256: embeddedHash,
		InSync:         inSync,
		Targets:        targets,
	}, nil
}

func skillFilePathForTarget(targetDir string) string {
	clean := filepath.Clean(targetDir)
	base := filepath.Base(clean)
	if base == SkillFileName {
		return clean
	}
	if base == SkillName {
		return filepath.Join(clean, SkillFileName)
	}
	return filepath.Join(clean, SkillName, SkillFileName)
}

func installSingle(filePath, embeddedHash string, canonical bool) (TargetResult, error) {
	existingHash, exists, err := hashFileIfExists(filePath)
	if err != nil {
		return TargetResult{}, fmt.Errorf("inspect %s: %w", filePath, err)
	}
	if exists && existingHash == embeddedHash {
		return TargetResult{
			Path:      filePath,
			Status:    "unchanged",
			SHA256:    existingHash,
			Canonical: canonical,
		}, nil
	}

	dir := filepath.Dir(filePath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return TargetResult{}, fmt.Errorf("create skill directory %s: %w", dir, err)
	}

	tmp, err := os.CreateTemp(dir, ".skill-*.tmp")
	if err != nil {
		return TargetResult{}, fmt.Errorf("create temp skill file in %s: %w", dir, err)
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(Content); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return TargetResult{}, fmt.Errorf("write skill content: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return TargetResult{}, fmt.Errorf("close temp skill file: %w", err)
	}
	if err := os.Chmod(tmpPath, 0o644); err != nil {
		_ = os.Remove(tmpPath)
		return TargetResult{}, fmt.Errorf("chmod temp skill file: %w", err)
	}
	if err := os.Rename(tmpPath, filePath); err != nil {
		_ = os.Remove(tmpPath)
		return TargetResult{}, fmt.Errorf("install skill to %s: %w", filePath, err)
	}

	status := "installed"
	if exists {
		status = "updated"
	}
	return TargetResult{
		Path:      filePath,
		Status:    status,
		SHA256:    embeddedHash,
		Canonical: canonical,
	}, nil
}

func inspectSingle(filePath, embeddedHash string, canonical bool) TargetResult {
	existingHash, exists, err := hashFileIfExists(filePath)
	if err != nil || !exists {
		return TargetResult{
			Path:      filePath,
			Status:    "missing",
			Canonical: canonical,
		}
	}
	status := "outdated"
	if existingHash == embeddedHash {
		status = "installed"
	}
	return TargetResult{
		Path:      filePath,
		Status:    status,
		SHA256:    existingHash,
		Canonical: canonical,
	}
}

func hashFileIfExists(path string) (string, bool, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", false, nil
		}
		return "", false, err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), true, nil
}

func dirExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}
