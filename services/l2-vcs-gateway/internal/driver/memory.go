package driver

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

type memoryRevision struct {
	ID        string
	ParentID  string
	Branch    string
	Message   string
	Author    string
	Files     map[string][]byte
	Metadata  map[string]string
	CreatedAt time.Time
	DigestHex string
}

type memoryRepo struct {
	Info      RepoInfo
	Branches  map[string]string          // branch -> head revision ID
	Revisions map[string]*memoryRevision // revID -> revision
	Locks     map[string]DriverLockInfo  // "branch::path" -> advisory lock
	RevSeq    int64
}

// MemoryDriver is a thread-safe in-memory + filesystem-exportable VcsDriver for
// deterministic unit and integration testing without requiring a live Lore server.
type MemoryDriver struct {
	mu    sync.RWMutex
	repos map[string]*memoryRepo // "tenant::repo" -> repo
	now   func() time.Time
}

// NewMemoryDriver creates an empty MemoryDriver.
func NewMemoryDriver() *MemoryDriver {
	return &MemoryDriver{
		repos: make(map[string]*memoryRepo),
		now:   func() time.Time { return time.Now().UTC() },
	}
}

func repoKey(tenantID, repoID string) string {
	return tenantID + "::" + repoID
}

func lockKey(branch, path string) string {
	return branch + "::" + cleanRelPath(path)
}

func (m *MemoryDriver) InitRepo(_ context.Context, req InitRepoRequest) (*RepoInfo, error) {
	if req.TenantID == "" || req.RepoID == "" {
		return nil, fmt.Errorf("%w: tenant_id and repo_id are required", ErrInvalidArgument)
	}
	branch := req.DefaultBranch
	if branch == "" {
		branch = "main"
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	key := repoKey(req.TenantID, req.RepoID)
	if _, exists := m.repos[key]; exists {
		return nil, fmt.Errorf("%w: %s/%s", ErrRepoExists, req.TenantID, req.RepoID)
	}

	now := m.now()
	initRev := &memoryRevision{
		ID:        "rev-000001",
		Branch:    branch,
		Message:   "initial empty revision",
		Author:    "system",
		Files:     make(map[string][]byte),
		Metadata:  map[string]string{},
		CreatedAt: now,
		DigestHex: computeTreeDigest(nil),
	}

	info := RepoInfo{
		TenantID:      req.TenantID,
		RepoID:        req.RepoID,
		DefaultBranch: branch,
		HeadRevision:  initRev.ID,
		CreatedAt:     now,
	}
	m.repos[key] = &memoryRepo{
		Info:      info,
		Branches:  map[string]string{branch: initRev.ID},
		Revisions: map[string]*memoryRevision{initRev.ID: initRev},
		Locks:     make(map[string]DriverLockInfo),
		RevSeq:    1,
	}
	cp := info
	return &cp, nil
}

func (m *MemoryDriver) CreateBranch(_ context.Context, req CreateBranchRequest) (*BranchInfo, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, and branch are required", ErrInvalidArgument)
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	repo, ok := m.repos[repoKey(req.TenantID, req.RepoID)]
	if !ok {
		return nil, fmt.Errorf("%w: %s/%s", ErrRepoNotFound, req.TenantID, req.RepoID)
	}
	if _, exists := repo.Branches[req.Branch]; exists {
		return nil, fmt.Errorf("%w: %s", ErrBranchExists, req.Branch)
	}

	var baseRevID string
	if req.FromRev != "" {
		if _, exists := repo.Revisions[req.FromRev]; !exists {
			return nil, fmt.Errorf("%w: %s", ErrRevisionNotFound, req.FromRev)
		}
		baseRevID = req.FromRev
	} else {
		fromBranch := req.FromBranch
		if fromBranch == "" {
			fromBranch = repo.Info.DefaultBranch
		}
		revID, exists := repo.Branches[fromBranch]
		if !exists {
			return nil, fmt.Errorf("%w: %s", ErrBranchNotFound, fromBranch)
		}
		baseRevID = revID
	}

	repo.Branches[req.Branch] = baseRevID
	return &BranchInfo{
		TenantID:     req.TenantID,
		RepoID:       req.RepoID,
		Branch:       req.Branch,
		HeadRevision: baseRevID,
		UpdatedAt:    m.now(),
	}, nil
}

func (m *MemoryDriver) SyncWorkspace(_ context.Context, req SyncWorkspaceRequest) (*SyncResult, error) {
	if req.TenantID == "" || req.RepoID == "" || req.WorkspaceDir == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, and workspace_dir are required", ErrInvalidArgument)
	}

	m.mu.RLock()
	rev, err := m.resolveRevisionLocked(req.TenantID, req.RepoID, req.Branch, req.Revision)
	if err != nil {
		m.mu.RUnlock()
		return nil, err
	}
	filesCopy := cloneFiles(rev.Files)
	revID := rev.ID
	m.mu.RUnlock()

	if err := os.MkdirAll(req.WorkspaceDir, 0o755); err != nil {
		return nil, err
	}

	var hydrated []string
	for rel, content := range filesCopy {
		if !matchesSparse(rel, req.SparsePaths) {
			continue
		}
		full := filepath.Join(req.WorkspaceDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			return nil, err
		}
		if err := os.WriteFile(full, content, 0o644); err != nil {
			return nil, err
		}
		hydrated = append(hydrated, rel)
	}
	sort.Strings(hydrated)
	return &SyncResult{
		Revision:      revID,
		HydratedPaths: hydrated,
		WorkspaceDir:  req.WorkspaceDir,
	}, nil
}

func (m *MemoryDriver) CommitRevision(_ context.Context, req CommitRevisionRequest) (*CommitResult, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, and branch are required", ErrInvalidArgument)
	}

	// Read workspace files outside lock if provided.
	diskFiles := make(map[string][]byte)
	if req.WorkspaceDir != "" {
		if err := readDirFiles(req.WorkspaceDir, diskFiles); err != nil {
			return nil, err
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	repo, ok := m.repos[repoKey(req.TenantID, req.RepoID)]
	if !ok {
		return nil, fmt.Errorf("%w: %s/%s", ErrRepoNotFound, req.TenantID, req.RepoID)
	}
	parentID, exists := repo.Branches[req.Branch]
	if !exists {
		return nil, fmt.Errorf("%w: %s", ErrBranchNotFound, req.Branch)
	}
	parentRev := repo.Revisions[parentID]
	nextFiles := cloneFiles(parentRev.Files)

	changedSet := make(map[string]struct{})
	for rel, content := range diskFiles {
		clean := cleanRelPath(rel)
		if clean == "" {
			continue
		}
		nextFiles[clean] = append([]byte(nil), content...)
		changedSet[clean] = struct{}{}
	}
	for rel, content := range req.Files {
		clean := cleanRelPath(rel)
		if clean == "" {
			return nil, fmt.Errorf("%w: invalid path %q", ErrInvalidArgument, rel)
		}
		nextFiles[clean] = append([]byte(nil), content...)
		changedSet[clean] = struct{}{}
	}
	for _, rel := range req.Deletes {
		clean := cleanRelPath(rel)
		if clean == "" {
			continue
		}
		delete(nextFiles, clean)
		changedSet[clean] = struct{}{}
	}

	repo.RevSeq++
	revID := fmt.Sprintf("rev-%06d", repo.RevSeq)
	digest := computeTreeDigest(nextFiles)
	now := m.now()

	meta := make(map[string]string, len(req.Metadata))
	for k, v := range req.Metadata {
		meta[k] = v
	}

	newRev := &memoryRevision{
		ID:        revID,
		ParentID:  parentID,
		Branch:    req.Branch,
		Message:   req.Message,
		Author:    req.Author,
		Files:     nextFiles,
		Metadata:  meta,
		CreatedAt: now,
		DigestHex: digest,
	}
	repo.Revisions[revID] = newRev
	repo.Branches[req.Branch] = revID
	if req.Branch == repo.Info.DefaultBranch {
		repo.Info.HeadRevision = revID
	}

	changed := make([]string, 0, len(changedSet))
	for p := range changedSet {
		changed = append(changed, p)
	}
	sort.Strings(changed)

	return &CommitResult{
		Revision:      revID,
		ParentRev:     parentID,
		Branch:        req.Branch,
		ChangedPaths:  changed,
		CommittedAt:   now,
		TreeDigestHex: digest,
	}, nil
}

// Lock records an advisory lock (matching Lore's advisory behavior; hard enforcement lives in LeaseManager).
func (m *MemoryDriver) Lock(_ context.Context, req DriverLockRequest) (*DriverLockInfo, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" || len(req.Paths) == 0 {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, branch, and paths are required", ErrInvalidArgument)
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	repo, ok := m.repos[repoKey(req.TenantID, req.RepoID)]
	if !ok {
		return nil, fmt.Errorf("%w: %s/%s", ErrRepoNotFound, req.TenantID, req.RepoID)
	}
	now := m.now()
	var first DriverLockInfo
	for i, raw := range req.Paths {
		p := cleanRelPath(raw)
		if p == "" {
			return nil, fmt.Errorf("%w: invalid lock path %q", ErrInvalidArgument, raw)
		}
		info := DriverLockInfo{
			Branch:    req.Branch,
			Path:      p,
			Owner:     req.Owner,
			Reason:    req.Reason,
			Advisory:  true,
			CreatedAt: now,
		}
		repo.Locks[lockKey(req.Branch, p)] = info
		if i == 0 {
			first = info
		}
	}
	return &first, nil
}

func (m *MemoryDriver) Unlock(_ context.Context, req DriverUnlockRequest) error {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" || len(req.Paths) == 0 {
		return fmt.Errorf("%w: tenant_id, repo_id, branch, and paths are required", ErrInvalidArgument)
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	repo, ok := m.repos[repoKey(req.TenantID, req.RepoID)]
	if !ok {
		return fmt.Errorf("%w: %s/%s", ErrRepoNotFound, req.TenantID, req.RepoID)
	}
	for _, raw := range req.Paths {
		delete(repo.Locks, lockKey(req.Branch, raw))
	}
	return nil
}

func (m *MemoryDriver) LockStatus(_ context.Context, req DriverLockStatusRequest) ([]DriverLockInfo, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, and branch are required", ErrInvalidArgument)
	}
	m.mu.RLock()
	defer m.mu.RUnlock()

	repo, ok := m.repos[repoKey(req.TenantID, req.RepoID)]
	if !ok {
		return nil, fmt.Errorf("%w: %s/%s", ErrRepoNotFound, req.TenantID, req.RepoID)
	}
	filter := make(map[string]struct{}, len(req.Paths))
	for _, p := range req.Paths {
		filter[cleanRelPath(p)] = struct{}{}
	}
	var res []DriverLockInfo
	for _, l := range repo.Locks {
		if l.Branch != req.Branch {
			continue
		}
		if len(filter) > 0 {
			if _, ok := filter[l.Path]; !ok {
				continue
			}
		}
		res = append(res, l)
	}
	sort.Slice(res, func(i, j int) bool { return res[i].Path < res[j].Path })
	return res, nil
}

func (m *MemoryDriver) ExportTree(_ context.Context, req ExportTreeRequest) (*ExportTreeResult, error) {
	if req.TenantID == "" || req.RepoID == "" || req.DestDir == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, and dest_dir are required", ErrInvalidArgument)
	}
	m.mu.RLock()
	rev, err := m.resolveRevisionLocked(req.TenantID, req.RepoID, req.Branch, req.Revision)
	if err != nil {
		m.mu.RUnlock()
		return nil, err
	}
	filesCopy := cloneFiles(rev.Files)
	revID := rev.ID
	m.mu.RUnlock()

	if err := os.MkdirAll(req.DestDir, 0o755); err != nil {
		return nil, err
	}
	var exported []string
	for rel, content := range filesCopy {
		full := filepath.Join(req.DestDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			return nil, err
		}
		if err := os.WriteFile(full, content, 0o644); err != nil {
			return nil, err
		}
		exported = append(exported, rel)
	}
	sort.Strings(exported)
	return &ExportTreeResult{
		Revision:      revID,
		DestDir:       req.DestDir,
		ExportedPaths: exported,
	}, nil
}

func (m *MemoryDriver) ImportTree(ctx context.Context, req ImportTreeRequest) (*ImportTreeResult, error) {
	if req.TenantID == "" || req.RepoID == "" || req.Branch == "" || req.SourceDir == "" {
		return nil, fmt.Errorf("%w: tenant_id, repo_id, branch, and source_dir are required", ErrInvalidArgument)
	}
	files := make(map[string][]byte)
	if err := readDirFiles(req.SourceDir, files); err != nil {
		return nil, err
	}

	m.mu.Lock()
	repo, ok := m.repos[repoKey(req.TenantID, req.RepoID)]
	if !ok {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: %s/%s", ErrRepoNotFound, req.TenantID, req.RepoID)
	}
	var deletes []string
	if req.Replace {
		if headID, exists := repo.Branches[req.Branch]; exists {
			if headRev, ok := repo.Revisions[headID]; ok {
				for existing := range headRev.Files {
					if _, keep := files[existing]; !keep {
						deletes = append(deletes, existing)
					}
				}
			}
		}
	}
	if _, exists := repo.Branches[req.Branch]; !exists {
		defaultHead := repo.Branches[repo.Info.DefaultBranch]
		repo.Branches[req.Branch] = defaultHead
	}
	m.mu.Unlock()

	commitRes, err := m.CommitRevision(ctx, CommitRevisionRequest{
		TenantID: req.TenantID,
		RepoID:   req.RepoID,
		Branch:   req.Branch,
		Message:  req.Message,
		Author:   req.Author,
		Files:    files,
		Deletes:  deletes,
		Metadata: req.Metadata,
	})
	if err != nil {
		return nil, err
	}
	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	return &ImportTreeResult{
		Revision:      commitRes.Revision,
		Branch:        req.Branch,
		ImportedPaths: paths,
	}, nil
}

func (m *MemoryDriver) resolveRevisionLocked(tenantID, repoID, branch, revID string) (*memoryRevision, error) {
	repo, ok := m.repos[repoKey(tenantID, repoID)]
	if !ok {
		return nil, fmt.Errorf("%w: %s/%s", ErrRepoNotFound, tenantID, repoID)
	}
	if revID != "" {
		rev, exists := repo.Revisions[revID]
		if !exists {
			return nil, fmt.Errorf("%w: %s", ErrRevisionNotFound, revID)
		}
		return rev, nil
	}
	if branch == "" {
		branch = repo.Info.DefaultBranch
	}
	headID, exists := repo.Branches[branch]
	if !exists {
		return nil, fmt.Errorf("%w: %s", ErrBranchNotFound, branch)
	}
	return repo.Revisions[headID], nil
}

func cloneFiles(in map[string][]byte) map[string][]byte {
	out := make(map[string][]byte, len(in))
	for k, v := range in {
		out[k] = append([]byte(nil), v...)
	}
	return out
}

func matchesSparse(path string, sparsePaths []string) bool {
	if len(sparsePaths) == 0 {
		return true
	}
	for _, prefix := range sparsePaths {
		clean := strings.TrimSuffix(cleanRelPath(prefix), "/")
		if clean == "" {
			continue
		}
		if path == clean || strings.HasPrefix(path, clean+"/") {
			return true
		}
	}
	return false
}

func computeTreeDigest(files map[string][]byte) string {
	h := sha256.New()
	keys := make([]string, 0, len(files))
	for k := range files {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		h.Write([]byte(k))
		h.Write([]byte{0})
		h.Write(files[k])
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}

func readDirFiles(root string, dst map[string][]byte) error {
	return filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == ".git" || d.Name() == ".lore" {
				return filepath.SkipDir
			}
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		dst[filepath.ToSlash(rel)] = data
		return nil
	})
}
