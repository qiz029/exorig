package snapshot

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/klauspost/compress/zstd"
)

const (
	// DefaultMaxUntrackedFileBytes caps individual untracked files included in workspace overlays (50 MiB).
	DefaultMaxUntrackedFileBytes int64 = 50 << 20

	bundlePrefixState      = "state/"
	bundlePrefixAgentHomes = "agent_homes/"
	bundlePrefixWorkspace  = "workspace/"
	bundlePrefixGit        = "workspace/git/"
	bundlePrefixRaw        = "workspace/raw/"
)

// BundleOptions configures structured credential-free snapshot packing and restoration
// covering state/, agent_homes/ ($HOME/.claude, $HOME/.codex), and workspace/ overlays.
type BundleOptions struct {
	StateDir                string
	WorkspaceDir            string
	HomeDir                 string
	ExcludedCredentialPaths []string
	MaxUntrackedFileBytes   int64
}

// GitOverlayMeta describes a captured Git repository overlay inside workspace/git/<dir>/meta.json.
type GitOverlayMeta struct {
	Alias          string `json:"alias"`
	Branch         string `json:"branch"`
	HeadSHA        string `json:"head_sha"`
	RemoteHeadSHA  string `json:"remote_head_sha,omitempty"`
	HasBundle      bool   `json:"has_bundle"`
	HasDiff        bool   `json:"has_diff"`
	UntrackedCount int    `json:"untracked_count"`
}

// BundleRestoreResult summarizes what was restored from a snapshot archive.
type BundleRestoreResult struct {
	ExtractedFiles int      `json:"extracted_files"`
	RestoredRepos  []string `json:"restored_repos,omitempty"`
	Warnings       []string `json:"warnings,omitempty"`
}

var excludedCredentialExactNames = map[string]struct{}{
	"auth.json":           {},
	"oauth_creds.json":    {},
	".credentials.json":   {},
	"credentials.json":    {},
	"settings.local.json": {},
	".netrc":              {},
	"id_rsa":              {},
	"id_ed25519":          {},
}

var excludedAgentHomeDirs = map[string]struct{}{
	"cache":        {},
	"caches":       {},
	"debug":        {},
	"downloads":    {},
	"tmp":          {},
	"temp":         {},
	"node_modules": {},
}

var excludedWorkspaceDirs = map[string]struct{}{
	"build":         {},
	"dist":          {},
	"target":        {},
	"node_modules":  {},
	"__pycache__":   {},
	".venv":         {},
	"venv":          {},
	".cache":        {},
	".next":         {},
	".nuxt":         {},
	".pytest_cache": {},
	".mypy_cache":   {},
}

func resolveBundleHomeDir(override string) string {
	if s := strings.TrimSpace(override); s != "" {
		return s
	}
	h, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return h
}

func normalizeExcludedSet(paths []string) map[string]struct{} {
	out := make(map[string]struct{}, len(paths))
	for _, p := range paths {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if abs, err := filepath.Abs(p); err == nil {
			out[filepath.Clean(abs)] = struct{}{}
		}
		out[filepath.Clean(p)] = struct{}{}
	}
	return out
}

func isExcludedByAbsPath(absPath string, excludedSet map[string]struct{}) bool {
	if len(excludedSet) == 0 {
		return false
	}
	clean := filepath.Clean(absPath)
	if _, ok := excludedSet[clean]; ok {
		return true
	}
	if abs, err := filepath.Abs(clean); err == nil {
		if _, ok := excludedSet[filepath.Clean(abs)]; ok {
			return true
		}
	}
	return false
}

// isExcludedAgentCredentialFile enforces strict exclusion of all login credentials,
// tokens, keys, and secrets from ~/.claude and ~/.codex snapshots (and restore targets).
func isExcludedAgentCredentialFile(absPath, relSlash string, excludedSet map[string]struct{}) bool {
	if isExcludedByAbsPath(absPath, excludedSet) {
		return true
	}
	base := strings.ToLower(path.Base(relSlash))
	if _, ok := excludedCredentialExactNames[base]; ok {
		return true
	}
	for _, suffix := range []string{".pem", ".key", ".p12", ".pfx", ".sock", ".lock", ".pid"} {
		if strings.HasSuffix(base, suffix) {
			return true
		}
	}
	if strings.Contains(base, "token") || strings.Contains(base, "secret") || strings.Contains(base, "credential") {
		return true
	}
	return false
}

func isExcludedAgentHomeDirName(name string) bool {
	_, ok := excludedAgentHomeDirs[strings.ToLower(name)]
	return ok
}

func isExcludedWorkspaceRelPath(relSlash string) bool {
	for _, seg := range strings.Split(relSlash, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".git" {
			return true
		}
		if _, ok := excludedWorkspaceDirs[strings.ToLower(seg)]; ok {
			return true
		}
	}
	return false
}

// PackSnapshotBundle streams a structured credential-free tar.zst archive containing:
//   - state/*       : agent state dir (including agent-sessions.json)
//   - agent_homes/* : $HOME/.claude and $HOME/.codex conversation histories (strictly credential-free)
//   - workspace/*   : compact Git repo overlays (meta.json, unpushed.bundle, working.patch, untracked/*) + non-git raw files
func PackSnapshotBundle(ctx context.Context, opts BundleOptions, dst io.Writer) ([]string, error) {
	if strings.TrimSpace(opts.StateDir) == "" && strings.TrimSpace(opts.WorkspaceDir) == "" {
		return nil, errors.New("snapshot: at least one of state_dir or workspace_dir is required")
	}
	maxUntracked := opts.MaxUntrackedFileBytes
	if maxUntracked <= 0 {
		maxUntracked = DefaultMaxUntrackedFileBytes
	}
	excludedSet := normalizeExcludedSet(opts.ExcludedCredentialPaths)

	enc, err := zstd.NewWriter(dst, zstd.WithEncoderLevel(zstd.SpeedDefault))
	if err != nil {
		return nil, fmt.Errorf("zstd writer: %w", err)
	}
	tw := tar.NewWriter(enc)

	var warnings []string

	packErr := func() error {
		// 1. Pack state/*
		if stateDir := strings.TrimSpace(opts.StateDir); stateDir != "" {
			if err := os.MkdirAll(stateDir, 0o755); err != nil {
				return fmt.Errorf("ensure state_dir: %w", err)
			}
			if err := packDirectoryIntoTar(tw, stateDir, bundlePrefixState, func(absPath, relSlash string, d fs.DirEntry) (bool, error) {
				if d.IsDir() {
					return false, nil
				}
				if isExcludedByAbsPath(absPath, excludedSet) {
					return true, nil
				}
				base := strings.ToLower(path.Base(relSlash))
				if strings.HasSuffix(base, ".sock") || strings.HasSuffix(base, ".lock") || strings.HasSuffix(base, ".tmp") {
					return true, nil
				}
				return false, nil
			}); err != nil {
				return fmt.Errorf("pack state: %w", err)
			}
		}

		// 2. Pack agent_homes/.claude/* and agent_homes/.codex/* (strictly credential-free)
		if homeDir := resolveBundleHomeDir(opts.HomeDir); homeDir != "" {
			for _, subdir := range []string{".claude", ".codex"} {
				srcDir := filepath.Join(homeDir, subdir)
				info, err := os.Stat(srcDir)
				if err != nil || !info.IsDir() {
					continue
				}
				prefix := bundlePrefixAgentHomes + subdir + "/"
				if err := packDirectoryIntoTar(tw, srcDir, prefix, func(absPath, relSlash string, d fs.DirEntry) (bool, error) {
					if d.IsDir() {
						if isExcludedAgentHomeDirName(d.Name()) {
							return true, filepath.SkipDir
						}
						return false, nil
					}
					if isExcludedAgentCredentialFile(absPath, relSlash, excludedSet) {
						return true, nil
					}
					return false, nil
				}); err != nil {
					return fmt.Errorf("pack agent home %s: %w", subdir, err)
				}
			}
		}

		// 3. Pack workspace/* (Git repo overlays + non-git raw files)
		if wsDir := strings.TrimSpace(opts.WorkspaceDir); wsDir != "" {
			if info, err := os.Stat(wsDir); err == nil && info.IsDir() {
				wsWarnings, err := packWorkspaceIntoTar(ctx, tw, wsDir, excludedSet, maxUntracked)
				if err != nil {
					return fmt.Errorf("pack workspace: %w", err)
				}
				warnings = append(warnings, wsWarnings...)
			}
		}
		return nil
	}()

	twErr := tw.Close()
	encErr := enc.Close()
	if packErr != nil {
		return warnings, packErr
	}
	if twErr != nil {
		return warnings, twErr
	}
	if encErr != nil {
		return warnings, encErr
	}
	return warnings, nil
}

func packDirectoryIntoTar(
	tw *tar.Writer,
	sourceDir string,
	tarPrefix string,
	shouldSkip func(absPath, relSlash string, d fs.DirEntry) (bool, error),
) error {
	absRoot, err := filepath.Abs(sourceDir)
	if err != nil {
		return err
	}
	return filepath.WalkDir(absRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, os.ErrNotExist) || errors.Is(err, os.ErrPermission) {
				return nil
			}
			return err
		}
		rel, err := filepath.Rel(absRoot, p)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		if shouldSkip != nil {
			skip, skipErr := shouldSkip(p, relSlash, d)
			if skipErr != nil {
				return skipErr
			}
			if skip {
				return nil
			}
		}
		info, err := d.Info()
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		if !info.Mode().IsRegular() && !info.IsDir() {
			return nil
		}
		return writeEntryToTar(tw, p, tarPrefix+relSlash, info)
	})
}

func writeEntryToTar(tw *tar.Writer, srcPath, tarName string, info fs.FileInfo) error {
	hdr, err := tar.FileInfoHeader(info, "")
	if err != nil {
		return err
	}
	hdr.Name = tarName
	if err := tw.WriteHeader(hdr); err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return nil
	}
	f, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(tw, f)
	closeErr := f.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}

func writeBytesToTar(tw *tar.Writer, tarName string, data []byte, mode int64) error {
	hdr := &tar.Header{
		Name:     tarName,
		Mode:     mode,
		Size:     int64(len(data)),
		Typeflag: tar.TypeReg,
	}
	if err := tw.WriteHeader(hdr); err != nil {
		return err
	}
	_, err := tw.Write(data)
	return err
}

type discoveredGitRepo struct {
	alias   string
	dirName string // single-segment directory name inside workspace/git/<dirName>/
	absPath string
}

func discoverWorkspaceGitRepos(wsAbs string) ([]discoveredGitRepo, error) {
	var repos []discoveredGitRepo

	// Check if workspace root itself is a git repo.
	if hasGitDir(wsAbs) {
		return []discoveredGitRepo{{alias: ".", dirName: "_root", absPath: wsAbs}}, nil
	}

	err := filepath.WalkDir(wsAbs, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if !d.IsDir() {
			return nil
		}
		if p == wsAbs {
			return nil
		}
		rel, err := filepath.Rel(wsAbs, p)
		if err != nil {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		if isExcludedWorkspaceRelPath(relSlash) {
			return filepath.SkipDir
		}
		if hasGitDir(p) {
			dirName := encodeRepoDirName(relSlash)
			repos = append(repos, discoveredGitRepo{
				alias:   relSlash,
				dirName: dirName,
				absPath: p,
			})
			return filepath.SkipDir
		}
		// Avoid deep traversal outside top 3 levels when discovering repos.
		if strings.Count(relSlash, "/") >= 3 {
			return filepath.SkipDir
		}
		return nil
	})
	sort.Slice(repos, func(i, j int) bool { return repos[i].alias < repos[j].alias })
	return repos, err
}

func hasGitDir(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, ".git"))
	return err == nil
}

func encodeRepoDirName(alias string) string {
	if alias == "." || alias == "" {
		return "_root"
	}
	return strings.ReplaceAll(alias, "/", "__")
}

func packWorkspaceIntoTar(
	ctx context.Context,
	tw *tar.Writer,
	wsDir string,
	excludedSet map[string]struct{},
	maxUntrackedBytes int64,
) ([]string, error) {
	wsAbs, err := filepath.Abs(wsDir)
	if err != nil {
		return nil, err
	}

	repos, err := discoverWorkspaceGitRepos(wsAbs)
	if err != nil {
		return nil, err
	}

	var warnings []string
	repoRoots := make(map[string]struct{}, len(repos))
	for _, repo := range repos {
		repoRoots[filepath.Clean(repo.absPath)] = struct{}{}
		repoWarnings, err := packGitRepoOverlay(ctx, tw, repo, excludedSet, maxUntrackedBytes)
		if err != nil {
			return warnings, fmt.Errorf("git overlay %s: %w", repo.alias, err)
		}
		warnings = append(warnings, repoWarnings...)
	}

	// If workspace root itself is a git repo, all files were handled by the overlay.
	if _, rootIsRepo := repoRoots[filepath.Clean(wsAbs)]; rootIsRepo {
		return warnings, nil
	}

	// Pack non-git files directly under workspace into workspace/raw/.
	err = filepath.WalkDir(wsAbs, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if p == wsAbs {
			return nil
		}
		cleanP := filepath.Clean(p)
		if _, isRepo := repoRoots[cleanP]; isRepo {
			return filepath.SkipDir
		}
		rel, err := filepath.Rel(wsAbs, p)
		if err != nil {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		if d.IsDir() {
			if isExcludedWorkspaceRelPath(relSlash) {
				return filepath.SkipDir
			}
			return nil
		}
		if isExcludedByAbsPath(p, excludedSet) || isExcludedWorkspaceRelPath(relSlash) {
			return nil
		}
		info, err := d.Info()
		if err != nil || !info.Mode().IsRegular() {
			return nil
		}
		if info.Size() > maxUntrackedBytes {
			warnings = append(warnings, fmt.Sprintf("skipped oversized workspace file %s (%d bytes > %d limit)", relSlash, info.Size(), maxUntrackedBytes))
			return nil
		}
		return writeEntryToTar(tw, p, bundlePrefixRaw+relSlash, info)
	})
	return warnings, err
}

func packGitRepoOverlay(
	ctx context.Context,
	tw *tar.Writer,
	repo discoveredGitRepo,
	excludedSet map[string]struct{},
	maxUntrackedBytes int64,
) ([]string, error) {
	var warnings []string
	prefix := bundlePrefixGit + repo.dirName + "/"

	branch, _ := gitOutput(ctx, repo.absPath, "symbolic-ref", "--short", "HEAD")
	branch = strings.TrimSpace(branch)

	headSHA, headErr := gitOutput(ctx, repo.absPath, "rev-parse", "--verify", "HEAD")
	headSHA = strings.TrimSpace(headSHA)
	hasHead := headErr == nil && headSHA != ""

	var remoteHeadSHA string
	if branch != "" {
		if rsha, err := gitOutput(ctx, repo.absPath, "rev-parse", "--verify", "refs/remotes/origin/"+branch); err == nil {
			remoteHeadSHA = strings.TrimSpace(rsha)
		}
	}

	meta := GitOverlayMeta{
		Alias:         repo.alias,
		Branch:        branch,
		HeadSHA:       headSHA,
		RemoteHeadSHA: remoteHeadSHA,
	}

	// 1. unpushed.bundle (only when HEAD has commits not reachable from any remote ref, or repo has no remotes).
	if hasHead {
		remoteRefs, _ := gitOutput(ctx, repo.absPath, "for-each-ref", "--format=%(refname)", "refs/remotes/")
		hasRemotes := strings.TrimSpace(remoteRefs) != ""

		needBundle := false
		var bundleArgs []string
		if hasRemotes {
			unpushed, err := gitOutput(ctx, repo.absPath, "rev-list", "HEAD", "--not", "--remotes")
			if err == nil && strings.TrimSpace(unpushed) != "" {
				needBundle = true
				bundleArgs = []string{"bundle", "create", "", "HEAD", "--not", "--remotes"}
			}
		} else {
			needBundle = true
			bundleArgs = []string{"bundle", "create", "", "HEAD"}
		}

		if needBundle {
			tmpBundle, err := os.CreateTemp("", "exorig-git-bundle-*.bundle")
			if err != nil {
				return warnings, err
			}
			tmpBundlePath := tmpBundle.Name()
			_ = tmpBundle.Close()
			_ = os.Remove(tmpBundlePath)
			defer os.Remove(tmpBundlePath)

			bundleArgs[2] = tmpBundlePath
			if _, err := gitOutput(ctx, repo.absPath, bundleArgs...); err != nil {
				return warnings, fmt.Errorf("git bundle create: %w", err)
			}
			bInfo, err := os.Stat(tmpBundlePath)
			if err != nil {
				return warnings, err
			}
			if err := writeEntryToTar(tw, tmpBundlePath, prefix+"unpushed.bundle", bInfo); err != nil {
				return warnings, err
			}
			meta.HasBundle = true
		}
	}

	// 2. working.patch (`git diff --binary HEAD` captures staged + unstaged tracked changes including binaries).
	if hasHead {
		diffBytes, err := gitOutputBytes(ctx, repo.absPath, "diff", "--binary", "HEAD")
		if err != nil {
			return warnings, fmt.Errorf("git diff --binary HEAD: %w", err)
		}
		if len(diffBytes) > 0 {
			if err := writeBytesToTar(tw, prefix+"working.patch", diffBytes, 0o644); err != nil {
				return warnings, err
			}
			meta.HasDiff = true
		}
	}

	// 3. untracked/<relpath> (`git ls-files --others --exclude-standard -z`).
	untrackedRaw, err := gitOutputBytes(ctx, repo.absPath, "ls-files", "--others", "--exclude-standard", "-z")
	if err != nil {
		return warnings, fmt.Errorf("git ls-files untracked: %w", err)
	}
	for _, entry := range bytes.Split(untrackedRaw, []byte{0}) {
		if len(entry) == 0 {
			continue
		}
		relSlash := filepath.ToSlash(strings.TrimSpace(string(entry)))
		if relSlash == "" || strings.HasPrefix(relSlash, "..") || path.IsAbs(relSlash) {
			continue
		}
		if isExcludedWorkspaceRelPath(relSlash) {
			continue
		}
		fullPath := filepath.Join(repo.absPath, filepath.FromSlash(relSlash))
		if isExcludedByAbsPath(fullPath, excludedSet) {
			continue
		}
		info, err := os.Lstat(fullPath)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		if info.Size() > maxUntrackedBytes {
			warnings = append(warnings, fmt.Sprintf("skipped oversized untracked file %s/%s (%d bytes > %d limit)", repo.alias, relSlash, info.Size(), maxUntrackedBytes))
			continue
		}
		if err := writeEntryToTar(tw, fullPath, prefix+"untracked/"+relSlash, info); err != nil {
			return warnings, err
		}
		meta.UntrackedCount++
	}

	// 4. meta.json
	metaBytes, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return warnings, err
	}
	if err := writeBytesToTar(tw, prefix+"meta.json", metaBytes, 0o644); err != nil {
		return warnings, err
	}
	return warnings, nil
}

// RestoreSnapshotBundle extracts a structured tar.zst bundle (or legacy flat state tar.zst) cleanly:
//   - state/*       -> opts.StateDir
//   - agent_homes/* -> $HOME/.claude and $HOME/.codex (NEVER overwriting credential files)
//   - workspace/git/<dir>/* -> applied onto freshly bootstrapped Git repos in opts.WorkspaceDir
//   - workspace/raw/* -> opts.WorkspaceDir
//   - legacy entries (no structured prefix) -> opts.StateDir
func RestoreSnapshotBundle(ctx context.Context, src io.Reader, opts BundleOptions) (BundleRestoreResult, error) {
	var res BundleRestoreResult

	stateDir := strings.TrimSpace(opts.StateDir)
	wsDir := strings.TrimSpace(opts.WorkspaceDir)
	homeDir := resolveBundleHomeDir(opts.HomeDir)
	excludedSet := normalizeExcludedSet(opts.ExcludedCredentialPaths)

	var stateAbs, wsAbs, homeAbs string
	var err error
	if stateDir != "" {
		if err := os.MkdirAll(stateDir, 0o755); err != nil {
			return res, fmt.Errorf("ensure state_dir: %w", err)
		}
		stateAbs, err = filepath.Abs(stateDir)
		if err != nil {
			return res, err
		}
	}
	if wsDir != "" {
		if err := os.MkdirAll(wsDir, 0o755); err != nil {
			return res, fmt.Errorf("ensure workspace_dir: %w", err)
		}
		wsAbs, err = filepath.Abs(wsDir)
		if err != nil {
			return res, err
		}
	}
	if homeDir != "" {
		homeAbs, err = filepath.Abs(homeDir)
		if err != nil {
			return res, err
		}
	}

	overlayStageDir, err := os.MkdirTemp("", "exorig-git-overlay-*")
	if err != nil {
		return res, fmt.Errorf("create overlay staging dir: %w", err)
	}
	defer os.RemoveAll(overlayStageDir)

	dec, err := zstd.NewReader(src)
	if err != nil {
		return res, fmt.Errorf("zstd reader: %w", err)
	}
	defer dec.Close()

	tr := tar.NewReader(dec)
	stagedRepos := make(map[string]struct{})

	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return res, fmt.Errorf("read tar header: %w", err)
		}

		name := strings.TrimPrefix(filepath.ToSlash(hdr.Name), "./")
		if name == "" || name == "." {
			continue
		}

		switch {
		case strings.HasPrefix(name, bundlePrefixState):
			rel := strings.TrimPrefix(name, bundlePrefixState)
			if rel == "" || stateAbs == "" {
				continue
			}
			written, err := extractSingleEntry(tr, hdr, stateAbs, rel, nil)
			if err != nil {
				return res, err
			}
			res.ExtractedFiles += written

		case strings.HasPrefix(name, bundlePrefixAgentHomes):
			rel := strings.TrimPrefix(name, bundlePrefixAgentHomes)
			if rel == "" || homeAbs == "" {
				continue
			}
			// Strict allowlist: only .claude/ and .codex/ subtrees may be written into $HOME.
			if !strings.HasPrefix(rel, ".claude/") && !strings.HasPrefix(rel, ".codex/") && rel != ".claude" && rel != ".codex" {
				res.Warnings = append(res.Warnings, fmt.Sprintf("skipped disallowed agent_homes path: %s", rel))
				continue
			}
			written, err := extractSingleEntry(tr, hdr, homeAbs, rel, func(destAbs, relSlash string) bool {
				return isExcludedAgentCredentialFile(destAbs, relSlash, excludedSet)
			})
			if err != nil {
				return res, err
			}
			res.ExtractedFiles += written

		case strings.HasPrefix(name, bundlePrefixGit):
			rel := strings.TrimPrefix(name, bundlePrefixGit)
			if rel == "" {
				continue
			}
			parts := strings.SplitN(rel, "/", 2)
			if len(parts) > 0 && parts[0] != "" && parts[0] != "." && parts[0] != ".." {
				stagedRepos[parts[0]] = struct{}{}
			}
			if _, err := extractSingleEntry(tr, hdr, overlayStageDir, rel, nil); err != nil {
				return res, err
			}

		case strings.HasPrefix(name, bundlePrefixRaw):
			rel := strings.TrimPrefix(name, bundlePrefixRaw)
			if rel == "" || wsAbs == "" {
				continue
			}
			written, err := extractSingleEntry(tr, hdr, wsAbs, rel, func(destAbs, _ string) bool {
				return isExcludedByAbsPath(destAbs, excludedSet)
			})
			if err != nil {
				return res, err
			}
			res.ExtractedFiles += written

		default:
			// Legacy flat archive compatibility: extract straight into stateDir.
			if stateAbs == "" {
				continue
			}
			written, err := extractSingleEntry(tr, hdr, stateAbs, name, nil)
			if err != nil {
				return res, err
			}
			res.ExtractedFiles += written
		}
	}

	// Apply staged Git overlays onto freshly bootstrapped workspace repos.
	if len(stagedRepos) > 0 && wsAbs != "" {
		repoDirNames := make([]string, 0, len(stagedRepos))
		for k := range stagedRepos {
			repoDirNames = append(repoDirNames, k)
		}
		sort.Strings(repoDirNames)

		for _, dirName := range repoDirNames {
			stageRepoDir := filepath.Join(overlayStageDir, dirName)
			appliedFiles, repoAlias, repoWarnings, err := applyGitRepoOverlay(ctx, wsAbs, stageRepoDir, dirName)
			res.Warnings = append(res.Warnings, repoWarnings...)
			if err != nil {
				return res, fmt.Errorf("apply git overlay %s: %w", dirName, err)
			}
			res.ExtractedFiles += appliedFiles
			if repoAlias != "" {
				res.RestoredRepos = append(res.RestoredRepos, repoAlias)
			}
		}
	}

	return res, nil
}

func extractSingleEntry(
	tr *tar.Reader,
	hdr *tar.Header,
	rootAbs string,
	relSlash string,
	shouldSkip func(destAbs, relSlash string) bool,
) (int, error) {
	rel := filepath.Clean(filepath.FromSlash(relSlash))
	if rel == "." || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return 0, fmt.Errorf("unsafe tar entry path: %q", hdr.Name)
	}
	destPath := filepath.Join(rootAbs, rel)
	if !strings.HasPrefix(destPath, rootAbs+string(filepath.Separator)) && destPath != rootAbs {
		return 0, fmt.Errorf("tar entry escapes target dir: %q", hdr.Name)
	}

	if shouldSkip != nil && shouldSkip(destPath, filepath.ToSlash(rel)) {
		return 0, nil
	}

	switch hdr.Typeflag {
	case tar.TypeDir:
		if err := os.MkdirAll(destPath, 0o755); err != nil {
			return 0, err
		}
		return 0, nil
	case tar.TypeReg:
		if err := os.MkdirAll(filepath.Dir(destPath), 0o755); err != nil {
			return 0, err
		}
		mode := fs.FileMode(hdr.Mode) & 0o777
		if mode == 0 {
			mode = 0o644
		}
		f, err := os.OpenFile(destPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
		if err != nil {
			return 0, err
		}
		_, copyErr := io.Copy(f, tr)
		closeErr := f.Close()
		if copyErr != nil {
			return 0, copyErr
		}
		if closeErr != nil {
			return 0, closeErr
		}
		return 1, nil
	default:
		return 0, nil
	}
}

func applyGitRepoOverlay(ctx context.Context, wsAbs, stageRepoDir, fallbackDirName string) (int, string, []string, error) {
	var warnings []string

	metaPath := filepath.Join(stageRepoDir, "meta.json")
	metaBytes, err := os.ReadFile(metaPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, "", []string{fmt.Sprintf("skipped git overlay %s: missing meta.json", fallbackDirName)}, nil
		}
		return 0, "", warnings, err
	}
	var meta GitOverlayMeta
	if err := json.Unmarshal(metaBytes, &meta); err != nil {
		return 0, "", warnings, fmt.Errorf("decode meta.json: %w", err)
	}

	alias := strings.TrimSpace(meta.Alias)
	if alias == "" {
		alias = fallbackDirName
	}

	var repoDir string
	if alias == "." {
		repoDir = wsAbs
	} else {
		cleanAlias := filepath.Clean(filepath.FromSlash(alias))
		if cleanAlias == "." || strings.HasPrefix(cleanAlias, "..") || filepath.IsAbs(cleanAlias) {
			return 0, "", warnings, fmt.Errorf("unsafe repo alias in meta.json: %q", alias)
		}
		repoDir = filepath.Join(wsAbs, cleanAlias)
		if !strings.HasPrefix(repoDir, wsAbs+string(filepath.Separator)) {
			return 0, "", warnings, fmt.Errorf("repo alias escapes workspace: %q", alias)
		}
	}

	bundlePath := filepath.Join(stageRepoDir, "unpushed.bundle")
	_, bundleStatErr := os.Stat(bundlePath)
	hasBundleFile := bundleStatErr == nil

	if !hasGitDir(repoDir) {
		if hasBundleFile {
			if err := os.MkdirAll(repoDir, 0o755); err != nil {
				return 0, "", warnings, err
			}
			if _, err := gitOutput(ctx, repoDir, "init"); err != nil {
				return 0, "", warnings, fmt.Errorf("git init for standalone overlay %s: %w", alias, err)
			}
		} else {
			warnings = append(warnings, fmt.Sprintf("workspace repo %s not present for overlay restore; skipping", alias))
			return 0, "", warnings, nil
		}
	}

	// 1. Apply unpushed commits bundle and checkout branch.
	if hasBundleFile {
		if _, err := gitOutput(ctx, repoDir, "fetch", bundlePath, "HEAD"); err != nil {
			return 0, alias, warnings, fmt.Errorf("git fetch unpushed.bundle: %w", err)
		}
		if meta.Branch != "" {
			if _, err := gitOutput(ctx, repoDir, "checkout", "-B", meta.Branch, "FETCH_HEAD"); err != nil {
				return 0, alias, warnings, fmt.Errorf("git checkout -B %s FETCH_HEAD: %w", meta.Branch, err)
			}
		} else {
			if _, err := gitOutput(ctx, repoDir, "checkout", "--detach", "FETCH_HEAD"); err != nil {
				return 0, alias, warnings, fmt.Errorf("git checkout --detach FETCH_HEAD: %w", err)
			}
		}
	} else if meta.Branch != "" {
		if meta.HeadSHA != "" {
			if _, err := gitOutput(ctx, repoDir, "cat-file", "-e", meta.HeadSHA+"^{commit}"); err == nil {
				if _, err := gitOutput(ctx, repoDir, "checkout", "-B", meta.Branch, meta.HeadSHA); err != nil {
					return 0, alias, warnings, fmt.Errorf("git checkout -B %s %s: %w", meta.Branch, meta.HeadSHA, err)
				}
			} else {
				if _, err := gitOutput(ctx, repoDir, "checkout", "-B", meta.Branch); err != nil {
					return 0, alias, warnings, fmt.Errorf("git checkout -B %s: %w", meta.Branch, err)
				}
			}
		} else {
			if _, err := gitOutput(ctx, repoDir, "checkout", "-B", meta.Branch); err != nil {
				return 0, alias, warnings, fmt.Errorf("git checkout -B %s: %w", meta.Branch, err)
			}
		}
	}

	// 2. Apply working.patch (`git apply --binary`, fallback `--3way`).
	patchPath := filepath.Join(stageRepoDir, "working.patch")
	if patchInfo, err := os.Stat(patchPath); err == nil && patchInfo.Size() > 0 {
		if _, err := gitOutput(ctx, repoDir, "apply", "--binary", "--whitespace=nowarn", patchPath); err != nil {
			if _, fallbackErr := gitOutput(ctx, repoDir, "apply", "--3way", "--whitespace=nowarn", patchPath); fallbackErr != nil {
				return 0, alias, warnings, fmt.Errorf("git apply working.patch failed (%v; 3way: %w)", err, fallbackErr)
			}
		}
	}

	// 3. Copy untracked/* files into repoDir preserving permissions.
	copied := 0
	untrackedRoot := filepath.Join(stageRepoDir, "untracked")
	if info, err := os.Stat(untrackedRoot); err == nil && info.IsDir() {
		err := filepath.WalkDir(untrackedRoot, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			rel, err := filepath.Rel(untrackedRoot, p)
			if err != nil || rel == "." {
				return err
			}
			dest := filepath.Join(repoDir, rel)
			if !strings.HasPrefix(dest, repoDir+string(filepath.Separator)) {
				return fmt.Errorf("untracked path escapes repo dir: %q", rel)
			}
			if d.IsDir() {
				return os.MkdirAll(dest, 0o755)
			}
			srcInfo, err := d.Info()
			if err != nil || !srcInfo.Mode().IsRegular() {
				return nil
			}
			if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
				return err
			}
			data, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			mode := srcInfo.Mode().Perm()
			if mode == 0 {
				mode = 0o644
			}
			if err := os.WriteFile(dest, data, mode); err != nil {
				return err
			}
			copied++
			return nil
		})
		if err != nil {
			return copied, alias, warnings, fmt.Errorf("copy untracked files: %w", err)
		}
	}

	return copied, alias, warnings, nil
}

func gitOutput(ctx context.Context, dir string, args ...string) (string, error) {
	b, err := gitOutputBytes(ctx, dir, args...)
	return string(b), err
}

func gitOutputBytes(ctx context.Context, dir string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		detail := strings.TrimSpace(stderr.String())
		if detail == "" {
			detail = strings.TrimSpace(stdout.String())
		}
		if detail != "" {
			return nil, fmt.Errorf("git %s: %w (%s)", strings.Join(args, " "), err, detail)
		}
		return nil, fmt.Errorf("git %s: %w", strings.Join(args, " "), err)
	}
	return stdout.Bytes(), nil
}
