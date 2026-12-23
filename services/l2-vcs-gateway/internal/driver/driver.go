package driver

import (
	"context"
	"errors"
	"time"
)

var (
	ErrRepoNotFound     = errors.New("repository not found")
	ErrRepoExists       = errors.New("repository already exists")
	ErrBranchNotFound   = errors.New("branch not found")
	ErrBranchExists     = errors.New("branch already exists")
	ErrRevisionNotFound = errors.New("revision not found")
	ErrInvalidArgument  = errors.New("invalid argument")
)

// InitRepoRequest initializes a tenant-scoped repository.
type InitRepoRequest struct {
	TenantID      string `json:"tenant_id"`
	RepoID        string `json:"repo_id"`
	DefaultBranch string `json:"default_branch,omitempty"`
	Description   string `json:"description,omitempty"`
}

// RepoInfo describes an initialized repository.
type RepoInfo struct {
	TenantID      string    `json:"tenant_id"`
	RepoID        string    `json:"repo_id"`
	DefaultBranch string    `json:"default_branch"`
	HeadRevision  string    `json:"head_revision"`
	CreatedAt     time.Time `json:"created_at"`
}

// CreateBranchRequest creates a new branch from a source branch or revision.
type CreateBranchRequest struct {
	TenantID   string `json:"tenant_id"`
	RepoID     string `json:"repo_id"`
	Branch     string `json:"branch"`
	FromBranch string `json:"from_branch,omitempty"`
	FromRev    string `json:"from_revision,omitempty"`
}

// BranchInfo describes a repository branch.
type BranchInfo struct {
	TenantID     string    `json:"tenant_id"`
	RepoID       string    `json:"repo_id"`
	Branch       string    `json:"branch"`
	HeadRevision string    `json:"head_revision"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// SyncWorkspaceRequest hydrates a local workspace directory, optionally sparsely.
type SyncWorkspaceRequest struct {
	TenantID     string   `json:"tenant_id"`
	RepoID       string   `json:"repo_id"`
	Branch       string   `json:"branch"`
	Revision     string   `json:"revision,omitempty"`
	WorkspaceDir string   `json:"workspace_dir"`
	SparsePaths  []string `json:"sparse_paths,omitempty"`
}

// SyncResult reports hydrated revision and file count.
type SyncResult struct {
	Revision      string   `json:"revision"`
	HydratedPaths []string `json:"hydrated_paths"`
	WorkspaceDir  string   `json:"workspace_dir"`
}

// CommitRevisionRequest creates a new immutable revision on a branch.
// Callers may provide Files (in-memory bytes) and/or WorkspaceDir (filesystem tree).
type CommitRevisionRequest struct {
	TenantID     string            `json:"tenant_id"`
	RepoID       string            `json:"repo_id"`
	Branch       string            `json:"branch"`
	Message      string            `json:"message"`
	Author       string            `json:"author"`
	WorkspaceDir string            `json:"workspace_dir,omitempty"`
	Files        map[string][]byte `json:"files,omitempty"`
	Deletes      []string          `json:"deletes,omitempty"`
	Metadata     map[string]string `json:"metadata,omitempty"`
}

// CommitResult returns details of a newly created revision.
type CommitResult struct {
	Revision      string    `json:"revision"`
	ParentRev     string    `json:"parent_revision,omitempty"`
	Branch        string    `json:"branch"`
	ChangedPaths  []string  `json:"changed_paths"`
	CommittedAt   time.Time `json:"committed_at"`
	TreeDigestHex string    `json:"tree_digest_hex"`
}

// DriverLockRequest requests an underlying VCS lock on a set of paths.
type DriverLockRequest struct {
	TenantID string   `json:"tenant_id"`
	RepoID   string   `json:"repo_id"`
	Branch   string   `json:"branch"`
	Paths    []string `json:"paths"`
	Owner    string   `json:"owner"`
	Reason   string   `json:"reason,omitempty"`
}

// DriverUnlockRequest releases an underlying VCS lock on a set of paths.
type DriverUnlockRequest struct {
	TenantID string   `json:"tenant_id"`
	RepoID   string   `json:"repo_id"`
	Branch   string   `json:"branch"`
	Paths    []string `json:"paths"`
	Owner    string   `json:"owner"`
	Force    bool     `json:"force,omitempty"`
}

// DriverLockStatusRequest queries current underlying VCS locks.
type DriverLockStatusRequest struct {
	TenantID string   `json:"tenant_id"`
	RepoID   string   `json:"repo_id"`
	Branch   string   `json:"branch"`
	Paths    []string `json:"paths,omitempty"`
}

// DriverLockInfo represents an underlying VCS lock record.
type DriverLockInfo struct {
	Branch    string    `json:"branch"`
	Path      string    `json:"path"`
	Owner     string    `json:"owner"`
	Reason    string    `json:"reason,omitempty"`
	Advisory  bool      `json:"advisory"`
	CreatedAt time.Time `json:"created_at"`
}

// ExportTreeRequest materializes a branch or revision tree into DestDir.
type ExportTreeRequest struct {
	TenantID string `json:"tenant_id"`
	RepoID   string `json:"repo_id"`
	Branch   string `json:"branch,omitempty"`
	Revision string `json:"revision,omitempty"`
	DestDir  string `json:"dest_dir"`
}

// ExportTreeResult reports exported revision and materialized relative paths.
type ExportTreeResult struct {
	Revision      string   `json:"revision"`
	DestDir       string   `json:"dest_dir"`
	ExportedPaths []string `json:"exported_paths"`
}

// ImportTreeRequest imports a directory tree as a new revision on a branch.
type ImportTreeRequest struct {
	TenantID  string            `json:"tenant_id"`
	RepoID    string            `json:"repo_id"`
	Branch    string            `json:"branch"`
	SourceDir string            `json:"source_dir"`
	Message   string            `json:"message"`
	Author    string            `json:"author"`
	Replace   bool              `json:"replace,omitempty"`
	Metadata  map[string]string `json:"metadata,omitempty"`
}

// ImportTreeResult reports the revision created by an import.
type ImportTreeResult struct {
	Revision      string   `json:"revision"`
	Branch        string   `json:"branch"`
	ImportedPaths []string `json:"imported_paths"`
}

// VcsDriver defines the pluggable L2 version control backend contract.
// Concrete implementations include LoreDriver (EpicGames/lore) and MemoryDriver (testing).
type VcsDriver interface {
	InitRepo(ctx context.Context, req InitRepoRequest) (*RepoInfo, error)
	CreateBranch(ctx context.Context, req CreateBranchRequest) (*BranchInfo, error)
	SyncWorkspace(ctx context.Context, req SyncWorkspaceRequest) (*SyncResult, error)
	CommitRevision(ctx context.Context, req CommitRevisionRequest) (*CommitResult, error)
	Lock(ctx context.Context, req DriverLockRequest) (*DriverLockInfo, error)
	Unlock(ctx context.Context, req DriverUnlockRequest) error
	LockStatus(ctx context.Context, req DriverLockStatusRequest) ([]DriverLockInfo, error)
	ExportTree(ctx context.Context, req ExportTreeRequest) (*ExportTreeResult, error)
	ImportTree(ctx context.Context, req ImportTreeRequest) (*ImportTreeResult, error)
}
