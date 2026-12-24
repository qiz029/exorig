package upgrade

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

var (
	ErrChecksumMismatch = errors.New("downloaded binary SHA-256 checksum mismatch")
	ErrPlatformNotFound = errors.New("release manifest has no artifact for platform")
)

// Options configures a manifest-driven CLI self-upgrade operation.
type Options struct {
	CurrentVersion string
	TargetVersion  string
	CheckOnly      bool
	ReleaseBaseURL string
	Platform       string // defaults to runtime.GOOS + "/" + runtime.GOARCH
	ExecutablePath string // defaults to resolved os.Executable()
	HTTPClient     *http.Client
	RunSkillSync   func(ctx context.Context, exePath string) ([]byte, error)
}

// Result reports the outcome of a check or self-upgrade run.
type Result struct {
	CurrentVersion  string `json:"current_version"`
	LatestVersion   string `json:"latest_version"`
	UpdateAvailable bool   `json:"update_available"`
	Upgraded        bool   `json:"upgraded"`
	CheckOnly       bool   `json:"check_only,omitempty"`
	Platform        string `json:"platform"`
	ExecutablePath  string `json:"executable_path,omitempty"`
	ArtifactURL     string `json:"artifact_url,omitempty"`
	SHA256          string `json:"sha256,omitempty"`
	SkillSynced     bool   `json:"skill_synced,omitempty"`
	SkillSyncError  string `json:"skill_sync_error,omitempty"`
	Notes           string `json:"notes,omitempty"`
}

// Run executes a check or SHA-256-verified atomic self-upgrade of the CLI binary.
func Run(ctx context.Context, opts Options) (*Result, error) {
	platform := opts.Platform
	if platform == "" {
		platform = runtime.GOOS + "/" + runtime.GOARCH
	}
	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 60 * time.Second}
	}

	manifest, err := FetchManifest(ctx, client, opts.ReleaseBaseURL, opts.TargetVersion)
	if err != nil {
		return nil, err
	}

	updateAvailable := IsNewer(manifest.Version, opts.CurrentVersion)
	if opts.TargetVersion != "" && CompareSemver(manifest.Version, opts.CurrentVersion) != 0 {
		updateAvailable = true
	}

	artifact, hasPlatform := manifest.Artifacts[platform]
	var artifactURL string
	if hasPlatform {
		artifactURL = resolveArtifactURL(opts.ReleaseBaseURL, artifact.URL)
	}

	res := &Result{
		CurrentVersion:  opts.CurrentVersion,
		LatestVersion:   manifest.Version,
		UpdateAvailable: updateAvailable,
		CheckOnly:       opts.CheckOnly,
		Platform:        platform,
		ArtifactURL:     artifactURL,
		SHA256:          strings.ToLower(strings.TrimSpace(artifact.SHA256)),
		Notes:           manifest.Notes,
	}

	if opts.CheckOnly {
		return res, nil
	}

	// Already on latest (or requested) version.
	if !updateAvailable {
		return res, nil
	}

	if !hasPlatform || strings.TrimSpace(artifact.URL) == "" {
		return nil, fmt.Errorf("%w: %s", ErrPlatformNotFound, platform)
	}
	expectedHash := strings.ToLower(strings.TrimSpace(artifact.SHA256))
	if len(expectedHash) != 64 {
		return nil, fmt.Errorf("release manifest artifact for %s has invalid sha256", platform)
	}

	exePath, err := resolveExecutablePath(opts.ExecutablePath)
	if err != nil {
		return nil, err
	}
	res.ExecutablePath = exePath

	// Download to a temp file in the SAME directory as the target executable so rename is atomic.
	tmpPath, actualHash, err := downloadAndVerify(ctx, client, artifactURL, filepath.Dir(exePath), expectedHash, artifact.Size)
	if err != nil {
		return nil, err
	}
	defer func() {
		if tmpPath != "" {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := os.Chmod(tmpPath, 0o755); err != nil {
		return nil, fmt.Errorf("chmod downloaded binary: %w", err)
	}

	if err := replaceExecutable(tmpPath, exePath); err != nil {
		return nil, err
	}
	tmpPath = "" // ownership transferred to exePath
	res.Upgraded = true
	res.SHA256 = actualHash

	// Invoke newly swapped binary to synchronize the embedded onboarding Skill.
	syncFn := opts.RunSkillSync
	if syncFn == nil {
		syncFn = func(ctx context.Context, path string) ([]byte, error) {
			return exec.CommandContext(ctx, path, "skill", "install", "--json").CombinedOutput()
		}
	}
	if _, syncErr := syncFn(ctx, exePath); syncErr != nil {
		res.SkillSynced = false
		res.SkillSyncError = syncErr.Error()
	} else {
		res.SkillSynced = true
	}

	return res, nil
}

func resolveArtifactURL(releaseBaseURL, rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	if strings.HasPrefix(trimmed, "http://") || strings.HasPrefix(trimmed, "https://") {
		return trimmed
	}
	base := strings.TrimRight(strings.TrimSpace(releaseBaseURL), "/")
	if strings.HasPrefix(trimmed, "/") {
		return base + trimmed
	}
	return base + "/" + trimmed
}

func resolveExecutablePath(override string) (string, error) {
	path := strings.TrimSpace(override)
	if path == "" {
		var err error
		path, err = os.Executable()
		if err != nil {
			return "", fmt.Errorf("resolve current executable path: %w", err)
		}
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		// Fall back to cleaned path if symlink evaluation fails (e.g. target not created yet in tests).
		return filepath.Clean(path), nil
	}
	return resolved, nil
}

func downloadAndVerify(ctx context.Context, client *http.Client, artifactURL, dir, expectedHash string, expectedSize int64) (string, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, artifactURL, nil)
	if err != nil {
		return "", "", fmt.Errorf("build download request: %w", err)
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", "", fmt.Errorf("download binary %s: %w", artifactURL, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return "", "", fmt.Errorf("download binary %s: HTTP %d (%s)", artifactURL, resp.StatusCode, strings.TrimSpace(string(body)))
	}

	tmp, err := os.CreateTemp(dir, ".exorig-upgrade-*")
	if err != nil {
		return "", "", fmt.Errorf("create temp file in %s: %w", dir, err)
	}
	tmpPath := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}

	hasher := sha256.New()
	written, err := io.Copy(io.MultiWriter(tmp, hasher), resp.Body)
	if err != nil {
		cleanup()
		return "", "", fmt.Errorf("download binary stream: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return "", "", fmt.Errorf("fsync downloaded binary: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return "", "", fmt.Errorf("close downloaded binary: %w", err)
	}

	if expectedSize > 0 && written != expectedSize {
		_ = os.Remove(tmpPath)
		return "", "", fmt.Errorf("downloaded binary size mismatch: got %d bytes, expected %d", written, expectedSize)
	}

	actualHash := hex.EncodeToString(hasher.Sum(nil))
	if !strings.EqualFold(actualHash, expectedHash) {
		_ = os.Remove(tmpPath)
		return "", "", fmt.Errorf("%w: got %s, expected %s", ErrChecksumMismatch, actualHash, expectedHash)
	}

	return tmpPath, actualHash, nil
}

// replaceExecutable atomically swaps tmpPath into exePath.
// On POSIX, os.Rename atomically replaces the target even while running.
// On Windows (or if direct rename fails), moves the current binary to .old first,
// then moves the new binary into place (rolling back on error).
func replaceExecutable(tmpPath, exePath string) error {
	if runtime.GOOS != "windows" {
		if err := os.Rename(tmpPath, exePath); err == nil {
			return nil
		}
	}

	backupPath := exePath + ".old"
	_ = os.Remove(backupPath)
	if err := os.Rename(exePath, backupPath); err != nil {
		return fmt.Errorf("stage existing executable backup %s: %w", backupPath, err)
	}
	if err := os.Rename(tmpPath, exePath); err != nil {
		// Best-effort rollback so the user never loses their working binary.
		_ = os.Rename(backupPath, exePath)
		return fmt.Errorf("install upgraded executable %s: %w", exePath, err)
	}
	// On POSIX clean up backup immediately; on Windows it may still be locked until process exit.
	if runtime.GOOS != "windows" {
		_ = os.Remove(backupPath)
	}
	return nil
}
