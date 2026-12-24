package contracts

import (
	"fmt"
	"time"
)

type VcsDriverKind string

const (
	VcsDriverLore   VcsDriverKind = "lore"
	VcsDriverMemory VcsDriverKind = "memory"
)

type TestStatus string

const (
	TestStatusPending TestStatus = "pending"
	TestStatusRunning TestStatus = "running"
	TestStatusPassed  TestStatus = "passed"
	TestStatusFailed  TestStatus = "failed"
	TestStatusSkipped TestStatus = "skipped"
)

type LargeFilePolicy string

const (
	LargeFilePolicyInline          LargeFilePolicy = "inline"
	LargeFilePolicyGitLFS          LargeFilePolicy = "git-lfs"
	LargeFilePolicyManifestPointer LargeFilePolicy = "manifest-pointer"
)

type WorkspaceRepo struct {
	SchemaVersion  string        `json:"schema_version"`
	RepoID         string        `json:"repo_id"`
	TenantID       string        `json:"tenant_id"`
	Name           string        `json:"name"`
	Driver         VcsDriverKind `json:"driver"`
	DefaultBranch  string        `json:"default_branch"`
	EndpointURL    string        `json:"endpoint_url"`
	BlobBucketURI  string        `json:"blob_bucket_uri"`
	ExternalGitURL string        `json:"external_git_url,omitempty"`
	CreatedAt      time.Time     `json:"created_at"`
}

func (r WorkspaceRepo) Validate() error {
	if err := validateSchemaVersion(r.SchemaVersion); err != nil {
		return err
	}
	if err := validateIdentifier("repo_id", r.RepoID); err != nil {
		return err
	}
	if err := validateTenantID(r.TenantID); err != nil {
		return err
	}
	if err := validateNonEmpty("name", r.Name); err != nil {
		return err
	}
	switch r.Driver {
	case VcsDriverLore, VcsDriverMemory:
	default:
		return fmt.Errorf("invalid driver %q", r.Driver)
	}
	if err := validateNonEmpty("default_branch", r.DefaultBranch); err != nil {
		return err
	}
	if err := validateNonEmpty("endpoint_url", r.EndpointURL); err != nil {
		return err
	}
	if err := validateS3URI("blob_bucket_uri", r.BlobBucketURI); err != nil {
		return err
	}
	return validateTimestamp("created_at", r.CreatedAt)
}

type LeaseLock struct {
	SchemaVersion string     `json:"schema_version"`
	LockID        string     `json:"lock_id"`
	TenantID      string     `json:"tenant_id"`
	RepoID        string     `json:"repo_id"`
	Branch        string     `json:"branch"`
	WorkerID      string     `json:"worker_id"`
	TaskID        string     `json:"task_id"`
	Paths         []string   `json:"paths"`
	TTLSeconds    int        `json:"ttl_seconds"`
	AcquiredAt    time.Time  `json:"acquired_at"`
	RenewedAt     *time.Time `json:"renewed_at,omitempty"`
	ExpiresAt     time.Time  `json:"expires_at"`
}

func (l LeaseLock) Validate() error {
	if err := validateSchemaVersion(l.SchemaVersion); err != nil {
		return err
	}
	if err := validateIdentifier("lock_id", l.LockID); err != nil {
		return err
	}
	if err := validateTenantID(l.TenantID); err != nil {
		return err
	}
	if err := validateIdentifier("repo_id", l.RepoID); err != nil {
		return err
	}
	if err := validateNonEmpty("branch", l.Branch); err != nil {
		return err
	}
	if err := validateIdentifier("worker_id", l.WorkerID); err != nil {
		return err
	}
	if err := validateIdentifier("task_id", l.TaskID); err != nil {
		return err
	}
	if len(l.Paths) == 0 {
		return fmt.Errorf("paths must not be empty")
	}
	for i, p := range l.Paths {
		if err := validateNonEmpty(fmt.Sprintf("paths[%d]", i), p); err != nil {
			return err
		}
	}
	if l.TTLSeconds < 1 {
		return fmt.Errorf("ttl_seconds must be >= 1")
	}
	if err := validateTimestamp("acquired_at", l.AcquiredAt); err != nil {
		return err
	}
	return validateTimestamp("expires_at", l.ExpiresAt)
}

type LeaseConflict struct {
	ErrorCode           string    `json:"error_code"`
	RepoID              string    `json:"repo_id"`
	Branch              string    `json:"branch"`
	Path                string    `json:"path"`
	RequestedByWorkerID string    `json:"requested_by_worker_id"`
	HolderWorkerID      string    `json:"holder_worker_id"`
	HolderTaskID        string    `json:"holder_task_id"`
	HolderLockID        string    `json:"holder_lock_id"`
	ExpiresAt           time.Time `json:"expires_at"`
	Message             string    `json:"message"`
}

func (c LeaseConflict) Validate() error {
	if c.ErrorCode != "LEASE_CONFLICT" {
		return fmt.Errorf("invalid error_code %q", c.ErrorCode)
	}
	if err := validateIdentifier("repo_id", c.RepoID); err != nil {
		return err
	}
	if err := validateNonEmpty("branch", c.Branch); err != nil {
		return err
	}
	if err := validateNonEmpty("path", c.Path); err != nil {
		return err
	}
	if err := validateIdentifier("requested_by_worker_id", c.RequestedByWorkerID); err != nil {
		return err
	}
	if err := validateIdentifier("holder_worker_id", c.HolderWorkerID); err != nil {
		return err
	}
	if err := validateIdentifier("holder_task_id", c.HolderTaskID); err != nil {
		return err
	}
	if err := validateIdentifier("holder_lock_id", c.HolderLockID); err != nil {
		return err
	}
	if err := validateTimestamp("expires_at", c.ExpiresAt); err != nil {
		return err
	}
	return validateNonEmpty("message", c.Message)
}

type SemanticCheckpoint struct {
	SchemaVersion string     `json:"schema_version"`
	CheckpointID  string     `json:"checkpoint_id"`
	TenantID      string     `json:"tenant_id"`
	RepoID        string     `json:"repo_id"`
	Branch        string     `json:"branch"`
	Revision      string     `json:"revision"`
	TaskID        string     `json:"task_id"`
	WorkerID      string     `json:"worker_id,omitempty"`
	Intent        string     `json:"intent,omitempty"`
	Summary       string     `json:"summary"`
	TestStatus    TestStatus `json:"test_status"`
	PreviewURLs   []string   `json:"preview_urls"`
	ArtifactURIs  []string   `json:"artifact_uris,omitempty"`
	CreatedAt     time.Time  `json:"created_at"`
}

func (c SemanticCheckpoint) Validate() error {
	if err := validateSchemaVersion(c.SchemaVersion); err != nil {
		return err
	}
	if err := validateIdentifier("checkpoint_id", c.CheckpointID); err != nil {
		return err
	}
	if err := validateTenantID(c.TenantID); err != nil {
		return err
	}
	if err := validateIdentifier("repo_id", c.RepoID); err != nil {
		return err
	}
	if err := validateNonEmpty("branch", c.Branch); err != nil {
		return err
	}
	if err := validateNonEmpty("revision", c.Revision); err != nil {
		return err
	}
	if err := validateIdentifier("task_id", c.TaskID); err != nil {
		return err
	}
	if err := validateNonEmpty("summary", c.Summary); err != nil {
		return err
	}
	switch c.TestStatus {
	case TestStatusPending, TestStatusRunning, TestStatusPassed, TestStatusFailed, TestStatusSkipped:
	default:
		return fmt.Errorf("invalid test_status %q", c.TestStatus)
	}
	return validateTimestamp("created_at", c.CreatedAt)
}

type GitBridgeImportRequest struct {
	SchemaVersion string `json:"schema_version"`
	TenantID      string `json:"tenant_id"`
	RepoID        string `json:"repo_id"`
	GitURL        string `json:"git_url"`
	Ref           string `json:"ref"`
	TargetBranch  string `json:"target_branch,omitempty"`
	RequestedBy   string `json:"requested_by,omitempty"`
}

func (r GitBridgeImportRequest) Validate() error {
	if err := validateSchemaVersion(r.SchemaVersion); err != nil {
		return err
	}
	if err := validateTenantID(r.TenantID); err != nil {
		return err
	}
	if err := validateIdentifier("repo_id", r.RepoID); err != nil {
		return err
	}
	if err := validateNonEmpty("git_url", r.GitURL); err != nil {
		return err
	}
	return validateNonEmpty("ref", r.Ref)
}

type GitBridgeImportResult struct {
	ImportID           string    `json:"import_id"`
	RepoID             string    `json:"repo_id"`
	TargetBranch       string    `json:"target_branch"`
	Revision           string    `json:"revision"`
	ImportedFilesCount int       `json:"imported_files_count"`
	CompletedAt        time.Time `json:"completed_at"`
}

type GitBridgeExportRequest struct {
	SchemaVersion     string          `json:"schema_version"`
	TenantID          string          `json:"tenant_id"`
	RepoID            string          `json:"repo_id"`
	CheckpointID      string          `json:"checkpoint_id"`
	TargetGitURL      string          `json:"target_git_url"`
	BaseBranch        string          `json:"base_branch,omitempty"`
	ExportBranch      string          `json:"export_branch,omitempty"`
	LargeFilePolicy   LargeFilePolicy `json:"large_file_policy"`
	PRTitle           string          `json:"pr_title,omitempty"`
	PRBody            string          `json:"pr_body,omitempty"`
	CreatePullRequest bool            `json:"create_pull_request,omitempty"`
}

func (r GitBridgeExportRequest) Validate() error {
	if err := validateSchemaVersion(r.SchemaVersion); err != nil {
		return err
	}
	if err := validateTenantID(r.TenantID); err != nil {
		return err
	}
	if err := validateIdentifier("repo_id", r.RepoID); err != nil {
		return err
	}
	if err := validateIdentifier("checkpoint_id", r.CheckpointID); err != nil {
		return err
	}
	if err := validateNonEmpty("target_git_url", r.TargetGitURL); err != nil {
		return err
	}
	if r.ExportBranch != "" && !exportBranchRegexp.MatchString(r.ExportBranch) {
		return fmt.Errorf("invalid export_branch %q: must use dedicated exorig/cp-* prefix", r.ExportBranch)
	}
	switch r.LargeFilePolicy {
	case LargeFilePolicyInline, LargeFilePolicyGitLFS, LargeFilePolicyManifestPointer:
	default:
		return fmt.Errorf("invalid large_file_policy %q", r.LargeFilePolicy)
	}
	return nil
}

type GitBridgeExportResult struct {
	ExportID        string          `json:"export_id"`
	CheckpointID    string          `json:"checkpoint_id"`
	ExportBranch    string          `json:"export_branch"`
	CommitSHA       string          `json:"commit_sha"`
	LargeFilePolicy LargeFilePolicy `json:"large_file_policy"`
	ManifestURI     string          `json:"manifest_uri,omitempty"`
	PullRequestURL  string          `json:"pull_request_url,omitempty"`
	CompletedAt     time.Time       `json:"completed_at"`
}

type ProjectRepoMount struct {
	RepoID          string          `json:"repo_id"`
	Alias           string          `json:"alias"`
	GitURL          string          `json:"git_url"`
	DefaultBranch   string          `json:"default_branch"`
	MountPath       string          `json:"mount_path"`
	LargeFilePolicy LargeFilePolicy `json:"large_file_policy"`
	LastSyncedAt    *time.Time      `json:"last_synced_at,omitempty"`
	LastSyncedSHA   string          `json:"last_synced_sha,omitempty"`
}

func (m ProjectRepoMount) Validate() error {
	if err := validateIdentifier("repo_id", m.RepoID); err != nil {
		return err
	}
	if !repoAliasRegexp.MatchString(m.Alias) {
		return fmt.Errorf("invalid alias %q", m.Alias)
	}
	if err := validateNonEmpty("git_url", m.GitURL); err != nil {
		return err
	}
	if err := validateNonEmpty("default_branch", m.DefaultBranch); err != nil {
		return err
	}
	if err := validateMountPath("mount_path", m.MountPath); err != nil {
		return err
	}
	switch m.LargeFilePolicy {
	case LargeFilePolicyInline, LargeFilePolicyGitLFS, LargeFilePolicyManifestPointer:
	default:
		return fmt.Errorf("invalid large_file_policy %q", m.LargeFilePolicy)
	}
	if m.LastSyncedSHA != "" && (len(m.LastSyncedSHA) < 7 || len(m.LastSyncedSHA) > 64) {
		return fmt.Errorf("invalid last_synced_sha %q", m.LastSyncedSHA)
	}
	return nil
}

type MultiRepoExportItem struct {
	RepoID          string          `json:"repo_id"`
	Alias           string          `json:"alias"`
	GitURL          string          `json:"git_url"`
	MountPath       string          `json:"mount_path"`
	Skipped         bool            `json:"skipped"`
	Reason          string          `json:"reason,omitempty"`
	Branch          string          `json:"branch,omitempty"`
	CommitSHA       string          `json:"commit_sha,omitempty"`
	LargeFilePolicy LargeFilePolicy `json:"large_file_policy,omitempty"`
	ChangedFiles    []string        `json:"changed_files,omitempty"`
	PRTitle         string          `json:"pr_title,omitempty"`
	PRBody          string          `json:"pr_body,omitempty"`
	PullRequestURL  string          `json:"pull_request_url,omitempty"`
}

func (item MultiRepoExportItem) Validate() error {
	if err := validateIdentifier("repo_id", item.RepoID); err != nil {
		return err
	}
	if err := validateNonEmpty("alias", item.Alias); err != nil {
		return err
	}
	if err := validateNonEmpty("git_url", item.GitURL); err != nil {
		return err
	}
	if err := validateMountPath("mount_path", item.MountPath); err != nil {
		return err
	}
	if item.Branch != "" && !exportBranchRegexp.MatchString(item.Branch) {
		return fmt.Errorf("invalid branch %q: must use dedicated exorig/cp-* prefix", item.Branch)
	}
	if item.LargeFilePolicy != "" {
		switch item.LargeFilePolicy {
		case LargeFilePolicyInline, LargeFilePolicyGitLFS, LargeFilePolicyManifestPointer:
		default:
			return fmt.Errorf("invalid large_file_policy %q", item.LargeFilePolicy)
		}
	}
	return nil
}

type MultiRepoExportRequest struct {
	SchemaVersion     string             `json:"schema_version,omitempty"`
	TenantID          string             `json:"tenant_id"`
	ProjectID         string             `json:"project_id"`
	CheckpointID      string             `json:"checkpoint_id"`
	Repos             []ProjectRepoMount `json:"repos"`
	CreatePullRequest bool               `json:"create_pull_request,omitempty"`
}

func (r MultiRepoExportRequest) Validate() error {
	if r.SchemaVersion != "" {
		if err := validateSchemaVersion(r.SchemaVersion); err != nil {
			return err
		}
	}
	if err := validateTenantID(r.TenantID); err != nil {
		return err
	}
	if err := validateIdentifier("project_id", r.ProjectID); err != nil {
		return err
	}
	if err := validateIdentifier("checkpoint_id", r.CheckpointID); err != nil {
		return err
	}
	if len(r.Repos) == 0 {
		return fmt.Errorf("repos must not be empty")
	}
	for i, m := range r.Repos {
		if err := m.Validate(); err != nil {
			return fmt.Errorf("repos[%d]: %w", i, err)
		}
	}
	return nil
}

type MultiRepoExportResult struct {
	SchemaVersion string                `json:"schema_version,omitempty"`
	ExportID      string                `json:"export_id"`
	ProjectID     string                `json:"project_id"`
	CheckpointID  string                `json:"checkpoint_id"`
	Exports       []MultiRepoExportItem `json:"exports"`
	CompletedAt   time.Time             `json:"completed_at"`
}

func (r MultiRepoExportResult) Validate() error {
	if r.SchemaVersion != "" {
		if err := validateSchemaVersion(r.SchemaVersion); err != nil {
			return err
		}
	}
	if err := validateIdentifier("export_id", r.ExportID); err != nil {
		return err
	}
	if err := validateIdentifier("project_id", r.ProjectID); err != nil {
		return err
	}
	if err := validateIdentifier("checkpoint_id", r.CheckpointID); err != nil {
		return err
	}
	for i, item := range r.Exports {
		if err := item.Validate(); err != nil {
			return fmt.Errorf("exports[%d]: %w", i, err)
		}
	}
	return validateTimestamp("completed_at", r.CompletedAt)
}

type GitHubAccessibleRepo struct {
	ID            int64  `json:"id"`
	FullName      string `json:"full_name"`
	Name          string `json:"name"`
	Owner         string `json:"owner"`
	Private       bool   `json:"private"`
	DefaultBranch string `json:"default_branch"`
	CloneURL      string `json:"clone_url"`
	HTMLURL       string `json:"html_url"`
}

func (r GitHubAccessibleRepo) Validate() error {
	if r.ID < 1 {
		return fmt.Errorf("id must be >= 1")
	}
	for field, val := range map[string]string{
		"full_name":      r.FullName,
		"name":           r.Name,
		"owner":          r.Owner,
		"default_branch": r.DefaultBranch,
		"clone_url":      r.CloneURL,
		"html_url":       r.HTMLURL,
	} {
		if err := validateNonEmpty(field, val); err != nil {
			return err
		}
	}
	return nil
}

type GitHubPullRequestResult struct {
	RepoID   string `json:"repo_id"`
	Alias    string `json:"alias"`
	Branch   string `json:"branch"`
	PRNumber int    `json:"pr_number,omitempty"`
	PRURL    string `json:"pr_url,omitempty"`
	Title    string `json:"title,omitempty"`
	Skipped  bool   `json:"skipped"`
	Reason   string `json:"reason,omitempty"`
}

func (r GitHubPullRequestResult) Validate() error {
	if err := validateIdentifier("repo_id", r.RepoID); err != nil {
		return err
	}
	if err := validateNonEmpty("alias", r.Alias); err != nil {
		return err
	}
	if !r.Skipped && r.Branch == "" {
		return fmt.Errorf("branch is required when skipped is false")
	}
	if r.Branch != "" && !exportBranchRegexp.MatchString(r.Branch) {
		return fmt.Errorf("invalid branch %q: must use dedicated exorig/cp-* prefix", r.Branch)
	}
	if r.PRNumber < 0 {
		return fmt.Errorf("pr_number must be >= 0")
	}
	return nil
}
