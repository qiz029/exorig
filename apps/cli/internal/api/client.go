package api

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/exorig/cli/internal/version"
)

type httpStatusError struct {
	Method     string
	Path       string
	StatusCode int
	Body       string
}

func (e *httpStatusError) Error() string {
	return fmt.Sprintf("%s %s returned %d: %s", e.Method, e.Path, e.StatusCode, e.Body)
}

func isHTTPStatus(err error, code int) bool {
	var se *httpStatusError
	return errors.As(err, &se) && se.StatusCode == code
}

// IsNotFound reports whether err represents an HTTP 404 response from the Control Plane API.
func IsNotFound(err error) bool {
	return isHTTPStatus(err, http.StatusNotFound)
}

// Client communicates with the ExoRig Multi-Tenant Control Plane API.
type Client struct {
	BaseURL     string
	AccessToken string
	TenantID    string
	HTTPClient  *http.Client
}

// NewClient constructs an authenticated tenant-scoped Control Plane client.
func NewClient(baseURL, accessToken, tenantID string) *Client {
	return &Client{
		BaseURL:     strings.TrimRight(baseURL, "/"),
		AccessToken: accessToken,
		TenantID:    tenantID,
		HTTPClient:  &http.Client{Timeout: 120 * time.Second},
	}
}

func (c *Client) httpClientWithMinTimeout(minTimeout time.Duration) *http.Client {
	base := c.HTTPClient
	if base == nil {
		return &http.Client{Timeout: minTimeout}
	}
	if base.Timeout == 0 || base.Timeout >= minTimeout {
		return base
	}
	cloned := *base
	cloned.Timeout = minTimeout
	return &cloned
}

func generateIdempotentWorkerID() string {
	var buf [4]byte
	if _, err := rand.Read(buf[:]); err == nil {
		return "wrk-" + hex.EncodeToString(buf[:])
	}
	return fmt.Sprintf("wrk-%d", time.Now().UnixNano()%1_000_000_000)
}

type BudgetSummary struct {
	TenantID              string  `json:"tenant_id"`
	BillingPeriod         string  `json:"billing_period"`
	BudgetUSDMonthly      float64 `json:"budget_usd_monthly"`
	SpentUSD              float64 `json:"spent_usd"`
	RunningMachines       int     `json:"running_machines"`
	MaxConcurrentMachines int     `json:"max_concurrent_machines"`
	HardStopTriggered     bool    `json:"hard_stop_triggered"`
}

type MachineSpec struct {
	OS             string `json:"os"`
	Compute        string `json:"compute"`
	Display        string `json:"display"`
	Provider       string `json:"provider,omitempty"`
	ScratchNVMe    bool   `json:"scratch_nvme"`
	Pricing        string `json:"pricing"`
	ImageID        string `json:"image_id,omitempty"`
	VCPU           int    `json:"vcpu,omitempty"`
	MemoryGB       int    `json:"memory_gb,omitempty"`
	RootDiskGB     int    `json:"root_disk_gb,omitempty"`
	DataDiskGB     int    `json:"data_disk_gb,omitempty"`
	DataDiskType   string `json:"data_disk_type,omitempty"`
	TTLIdleMinutes int    `json:"ttl_idle_minutes"`
	TTLMaxMinutes  int    `json:"ttl_max_minutes"`
}

type Worker struct {
	WorkerID        string      `json:"worker_id"`
	Name            string      `json:"name"`
	TenantID        string      `json:"tenant_id"`
	Agent           string      `json:"agent"`
	Role            string      `json:"role,omitempty"`
	CredentialID    string      `json:"credential_id,omitempty"`
	CredentialLabel string      `json:"credential_label,omitempty"`
	ActualProvider  string      `json:"actual_provider,omitempty"`
	RoutingReason   string      `json:"routing_reason,omitempty"`
	State           string      `json:"state"`
	BootPhase       string      `json:"boot_phase,omitempty"`
	ErrorMessage    string      `json:"error_message,omitempty"`
	MachineID               string         `json:"machine_id,omitempty"`
	InstanceType            string         `json:"instance_type,omitempty"`
	HourlyRateUSD           float64        `json:"hourly_rate_usd,omitempty"`
	Spec                    MachineSpec    `json:"spec"`
	SnapshotSeq             int            `json:"snapshot_seq"`
	LastSnapshotSaved       *bool          `json:"last_snapshot_saved,omitempty"`
	LastSnapshotError       string         `json:"last_snapshot_error,omitempty"`
	TotalBilledSeconds      float64        `json:"total_billed_seconds,omitempty"`
	EstimatedCostUSD        float64        `json:"estimated_cost_usd,omitempty"`
	ToolCostUSD             float64        `json:"tool_cost_usd,omitempty"`
	LastPushedBranch        string         `json:"last_pushed_branch,omitempty"`
	LastPRURL               string         `json:"last_pr_url,omitempty"`
	LastPushStatus          string         `json:"last_push_status,omitempty"`
	LastPushAt              string         `json:"last_push_at,omitempty"`
	LastPushError           string         `json:"last_push_error,omitempty"`
	Model                   string         `json:"model,omitempty"`
	Effort                  string         `json:"effort,omitempty"`
	AutoPushBranch          string         `json:"auto_push_branch,omitempty"`
	AutoPushCommittedOnly   bool           `json:"auto_push_committed_only,omitempty"`
	AutoPushCreatePR        bool           `json:"auto_push_create_pr,omitempty"`
	AutoPushIntervalMinutes *int           `json:"auto_push_interval_minutes,omitempty"`
	AutoCollectArtifactsDir string         `json:"auto_collect_artifacts_dir,omitempty"`
	Round                   int            `json:"round,omitempty"`
	DeadlineAt              string         `json:"deadline_at,omitempty"`
	TTLWarningSentAt        string         `json:"ttl_warning_sent_at,omitempty"`
	PromptQueue             []QueuedPrompt `json:"prompt_queue,omitempty"`
	GPUPaused               bool           `json:"gpu_paused"`
}

type WorkerActiveTaskLease struct {
	TaskID           string `json:"task_id"`
	Title            string `json:"title,omitempty"`
	Round            int    `json:"round,omitempty"`
	LeaseExpiresAt   string `json:"lease_expires_at"`
	RemainingSeconds int    `json:"remaining_seconds"`
}

type WorkerTTLResponse struct {
	WorkerID         string                  `json:"worker_id"`
	DeadlineAt       string                  `json:"deadline_at,omitempty"`
	TTLMaxMinutes    int                     `json:"ttl_max_minutes"`
	TTLIdleMinutes   int                     `json:"ttl_idle_minutes"`
	RemainingSeconds int                     `json:"remaining_seconds"`
	RemainingMinutes int                     `json:"remaining_minutes"`
	WarningSent      bool                    `json:"warning_sent"`
	ActiveTaskLeases []WorkerActiveTaskLease `json:"active_task_leases,omitempty"`
}

type ExtendWorkerTTLRequest struct {
	AddMinutes    int `json:"add_minutes,omitempty"`
	TTLMaxMinutes int `json:"ttl_max_minutes,omitempty"`
}

type ExtendWorkerTTLResponse struct {
	WorkerID         string                  `json:"worker_id"`
	DeadlineAt       string                  `json:"deadline_at,omitempty"`
	TTLMaxMinutes    int                     `json:"ttl_max_minutes"`
	TTLIdleMinutes   int                     `json:"ttl_idle_minutes"`
	RemainingSeconds int                     `json:"remaining_seconds"`
	RemainingMinutes int                     `json:"remaining_minutes"`
	WarningSent      bool                    `json:"warning_sent"`
	ActiveTaskLeases []WorkerActiveTaskLease `json:"active_task_leases,omitempty"`
	Worker           *Worker                 `json:"worker,omitempty"`
}

type QueuedPrompt struct {
	ID       string `json:"id"`
	Prompt   string `json:"prompt"`
	Model    string `json:"model,omitempty"`
	Effort   string `json:"effort,omitempty"`
	QueuedAt string `json:"queued_at,omitempty"`
}

type QueuePromptInput struct {
	Prompt string `json:"prompt"`
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
}

type QueueAddRequest struct {
	Prompts []QueuePromptInput `json:"prompts"`
}

type QueueAddResponse struct {
	WorkerID string         `json:"worker_id"`
	Queued   int            `json:"queued"`
	Queue    []QueuedPrompt `json:"queue"`
}

type ActivePromptInfo struct {
	Prompt     string  `json:"prompt"`
	Preview    string  `json:"preview,omitempty"`
	StartedAt  string  `json:"started_at,omitempty"`
	ElapsedSec float64 `json:"elapsed_sec,omitempty"`
}

type QueueStatusResponse struct {
	WorkerID     string            `json:"worker_id"`
	ActiveTurn   bool              `json:"active_turn"`
	ActivePrompt *ActivePromptInfo `json:"active_prompt,omitempty"`
	Pending      []QueuedPrompt    `json:"pending,omitempty"`
	Queue        []QueuedPrompt    `json:"queue"`
}

type InterruptWorkerResponse struct {
	WorkerID    string `json:"worker_id"`
	Interrupted bool   `json:"interrupted"`
	ActiveTurn  bool   `json:"active_turn"`
	QueueDepth  int    `json:"queue_depth"`
}

type SteerWorkerRequest struct {
	Prompt string `json:"prompt"`
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
}

type SteerWorkerResponse struct {
	WorkerID            string `json:"worker_id"`
	Steered             bool   `json:"steered"`
	Mode                string `json:"mode,omitempty"`
	Interrupted         bool   `json:"interrupted,omitempty"`
	InterruptedPrevious bool   `json:"interrupted_previous,omitempty"`
	QueuedNext          bool   `json:"queued_next,omitempty"`
	StopReason          string `json:"stop_reason,omitempty"`
	Output              string `json:"output,omitempty"`
	Summary             string `json:"summary,omitempty"`
	QueueDepth          int    `json:"queue_depth,omitempty"`
}

type WaitWorkerResponse struct {
	WorkerID          string `json:"worker_id"`
	State             string `json:"state"`
	ActiveTurn        bool   `json:"active_turn"`
	QueueDepth        int    `json:"queue_depth"`
	TimedOut          bool   `json:"timed_out"`
	LastTurnStatus    string `json:"last_turn_status,omitempty"`
	LastResultSummary string `json:"last_result_summary,omitempty"`
	LastPushedBranch  string `json:"last_pushed_branch,omitempty"`
	LastPRURL         string `json:"last_pr_url,omitempty"`
	ElapsedMS         int64  `json:"elapsed_ms,omitempty"`
}

type SSEEvent struct {
	Event string          `json:"event,omitempty"`
	ID    string          `json:"id,omitempty"`
	Data  json.RawMessage `json:"data"`
}

type QueueClearResponse struct {
	WorkerID string         `json:"worker_id"`
	Cleared  int            `json:"cleared"`
	Queue    []QueuedPrompt `json:"queue"`
}

type WorkerArtifact struct {
	Key          string `json:"key"`
	Filename     string `json:"filename"`
	ContentType  string `json:"content_type"`
	SizeBytes    int64  `json:"size_bytes"`
	LastModified string `json:"last_modified,omitempty"`
	PreviewURL   string `json:"preview_url,omitempty"`
}

type ListArtifactsResponse struct {
	WorkerID  string           `json:"worker_id"`
	Artifacts []WorkerArtifact `json:"artifacts"`
}

type PresignArtifactRequest struct {
	Filename    string `json:"filename"`
	ContentType string `json:"content_type,omitempty"`
}

type PresignArtifactResponse struct {
	WorkerID         string `json:"worker_id"`
	Key              string `json:"key"`
	Filename         string `json:"filename"`
	ContentType      string `json:"content_type"`
	UploadURL        string `json:"upload_url"`
	ExpiresInSeconds int    `json:"expires_in_seconds"`
}

type PullArtifactRequest struct {
	Path     string `json:"path"`
	Filename string `json:"filename,omitempty"`
}

type PullArtifactResponse struct {
	WorkerID    string `json:"worker_id"`
	Key         string `json:"key"`
	Filename    string `json:"filename"`
	SizeBytes   int64  `json:"size_bytes"`
	ContentType string `json:"content_type"`
	PreviewURL  string `json:"preview_url,omitempty"`
}

type PullArtifactsDirRequest struct {
	Dir        string   `json:"dir"`
	Extensions []string `json:"extensions,omitempty"`
	MaxFiles   int      `json:"max_files,omitempty"`
}

type PullArtifactsDirItem struct {
	Key         string `json:"key"`
	Filename    string `json:"filename"`
	SizeBytes   int64  `json:"size_bytes"`
	ContentType string `json:"content_type"`
	PreviewURL  string `json:"preview_url,omitempty"`
}

type PullArtifactsDirError struct {
	Path  string `json:"path,omitempty"`
	Error string `json:"error"`
}

type PullArtifactsDirResponse struct {
	WorkerID string                  `json:"worker_id"`
	Dir      string                  `json:"dir"`
	Uploaded []PullArtifactsDirItem  `json:"uploaded"`
	Errors   []PullArtifactsDirError `json:"errors,omitempty"`
}

type WorkerLogEntry struct {
	Seq       int    `json:"seq"`
	Timestamp string `json:"timestamp"`
	Source    string `json:"source"`
	Level     string `json:"level"`
	Message   string `json:"message"`
}

type WorkerLogsResponse struct {
	WorkerID          string           `json:"worker_id"`
	State             string           `json:"state"`
	BootPhase         string           `json:"boot_phase,omitempty"`
	Running           bool             `json:"running"`
	SnapshotSeq       int              `json:"snapshot_seq"`
	LastSnapshotError string           `json:"last_snapshot_error,omitempty"`
	NextSince         int              `json:"next_since"`
	Entries           []WorkerLogEntry `json:"entries"`
}

type StatusResponse struct {
	TenantID string        `json:"tenant_id"`
	Budget   BudgetSummary `json:"budget"`
	Workers  []Worker      `json:"workers"`
}

type SpawnWorkerRequest struct {
	WorkerID       string `json:"worker_id,omitempty"`
	ProjectID      string `json:"project_id,omitempty"`
	Name           string `json:"name,omitempty"`
	Agent                 string `json:"agent"`
	Role                  string `json:"role,omitempty"`
	CredentialID          string `json:"credential_id,omitempty"`
	Provider              string `json:"provider,omitempty"`
	Objective             string `json:"objective,omitempty"`
	Model                 string `json:"model,omitempty"`
	Effort                  string `json:"effort,omitempty"`
	AutoPushBranch          string `json:"auto_push_branch,omitempty"`
	AutoPushCommittedOnly   bool   `json:"auto_push_committed_only,omitempty"`
	AutoPushIncludeDirty    bool   `json:"-"`
	AutoPushCreatePR        bool   `json:"auto_push_create_pr,omitempty"`
	AutoPushIntervalMinutes *int   `json:"auto_push_interval_minutes,omitempty"`
	AutoCollectArtifactsDir string `json:"auto_collect_artifacts_dir,omitempty"`
	Round                   int    `json:"round,omitempty"`
	Async                   bool   `json:"async,omitempty"`
	OS             string `json:"os"`
	Compute        string `json:"compute"`
	Display        string `json:"display"`
	Pricing        string `json:"pricing"`
	ImageID        string `json:"image_id,omitempty"`
	VCPU                  int    `json:"vcpu,omitempty"`
	MemoryGB              int    `json:"memory_gb,omitempty"`
	RootDiskGB            int    `json:"root_disk_gb,omitempty"`
	DataDiskGB            int    `json:"data_disk_gb,omitempty"`
	DataDiskType          string `json:"data_disk_type,omitempty"`
	ScratchNVMe           bool   `json:"scratch_nvme"`
	TTLIdleMinutes int    `json:"ttl_idle_minutes"`
	TTLMaxMinutes  int    `json:"ttl_max_minutes"`
}

type PushWorkerRequest struct {
	Alias         string `json:"alias,omitempty"`
	MountPath     string `json:"mount_path,omitempty"`
	Branch        string `json:"branch,omitempty"`
	CommitMessage string `json:"commit_message,omitempty"`
	CreatePR      *bool  `json:"create_pr,omitempty"`
	PRTitle       string `json:"pr_title,omitempty"`
	PRBody        string `json:"pr_body,omitempty"`
	BaseBranch    string `json:"base_branch,omitempty"`
	CommittedOnly *bool  `json:"committed_only,omitempty"`
	IncludeDirty  *bool  `json:"include_dirty,omitempty"`
	DryRun        bool   `json:"dry_run,omitempty"`
}

type PushWorkerResult struct {
	Status                string `json:"status"`
	Branch                string `json:"branch,omitempty"`
	TargetBranch          string `json:"target_branch,omitempty"`
	CommitSHA             string `json:"commit_sha,omitempty"`
	FilesChanged          int    `json:"files_changed,omitempty"`
	CommitsToPush         int    `json:"commits_to_push,omitempty"`
	UncommittedFilesCount int    `json:"uncommitted_files_count,omitempty"`
	IncludeDirty          bool   `json:"include_dirty,omitempty"`
	CreatePR              bool   `json:"create_pr,omitempty"`
	DryRun                bool   `json:"dry_run,omitempty"`
	PRURL                 string `json:"pr_url,omitempty"`
	PRNumber              int    `json:"pr_number,omitempty"`
	RemoteURL             string `json:"remote_url,omitempty"`
}

type PromptWorkerRequest struct {
	Prompt string `json:"prompt"`
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
}

type PromptWorkerResult struct {
	WorkerID   string         `json:"worker_id,omitempty"`
	StopReason string         `json:"stop_reason,omitempty"`
	ExitCode   int            `json:"exit_code,omitempty"`
	Output     string         `json:"output,omitempty"`
	Summary    string         `json:"summary,omitempty"`
	Raw        map[string]any `json:"raw,omitempty"`
}

type ResumeWorkerRequest struct {
	Agent                   string `json:"agent,omitempty"`
	Model                   string `json:"model,omitempty"`
	Effort                  string `json:"effort,omitempty"`
	AutoPushBranch          string `json:"auto_push_branch,omitempty"`
	AutoPushCommittedOnly   bool   `json:"auto_push_committed_only,omitempty"`
	AutoPushIncludeDirty    bool   `json:"-"`
	AutoPushCreatePR        bool   `json:"auto_push_create_pr,omitempty"`
	AutoPushIntervalMinutes *int   `json:"auto_push_interval_minutes,omitempty"`
	AutoCollectArtifactsDir string `json:"auto_collect_artifacts_dir,omitempty"`
}

type SyncWorkerRequest struct {
	Alias string `json:"alias,omitempty"`
	Repo  string `json:"repo,omitempty"`
	Mode  string `json:"mode,omitempty"`
	Ref   string `json:"ref,omitempty"`
}

type SyncWorkerRepoResult struct {
	Alias      string `json:"alias,omitempty"`
	MountPath  string `json:"mount_path,omitempty"`
	Branch     string `json:"branch,omitempty"`
	HeadSHA    string `json:"head_sha,omitempty"`
	HeadBefore string `json:"head_before,omitempty"`
	HeadAfter  string `json:"head_after,omitempty"`
	Status     string `json:"status,omitempty"`
	Conflict   bool   `json:"conflict,omitempty"`
	Message    string `json:"message,omitempty"`
}

type SyncWorkerResult struct {
	OK         bool                   `json:"ok,omitempty"`
	WorkerID   string                 `json:"worker_id,omitempty"`
	Status     string                 `json:"status,omitempty"`
	Alias      string                 `json:"alias,omitempty"`
	RepoAlias  string                 `json:"repo_alias,omitempty"`
	Branch     string                 `json:"branch,omitempty"`
	FetchedRef string                 `json:"fetched_ref,omitempty"`
	HeadSHA    string                 `json:"head_sha,omitempty"`
	HeadBefore string                 `json:"head_before,omitempty"`
	HeadAfter  string                 `json:"head_after,omitempty"`
	Mode       string                 `json:"mode,omitempty"`
	Merged     bool                   `json:"merged,omitempty"`
	Rebased    bool                   `json:"rebased,omitempty"`
	Conflict   bool                   `json:"conflict,omitempty"`
	Message    string                 `json:"message,omitempty"`
	Repos      []SyncWorkerRepoResult `json:"repos,omitempty"`
}

type DCVStreamTicket struct {
	WorkerID       string `json:"worker_id"`
	MachineID      string `json:"machine_id"`
	DCVURL         string `json:"dcv_url"`
	ExpiresAt      string `json:"expires_at"`
	MaxBitrateKbps int    `json:"max_bitrate_kbps"`
}

type DesktopSession struct {
	WorkerID  string `json:"worker_id,omitempty"`
	MachineID string `json:"machine_id,omitempty"`
	URL       string `json:"url"`
	Username  string `json:"username,omitempty"`
	Password  string `json:"password,omitempty"`
	ExpiresAt string `json:"expires_at,omitempty"`
	Protocol  string `json:"protocol,omitempty"`
}

type Checkpoint struct {
	CheckpointID string `json:"checkpoint_id"`
	LoreRevision string `json:"lore_revision"`
	Branch       string `json:"branch"`
	TaskID       string `json:"task_id"`
	WorkerID     string `json:"worker_id"`
	Agent        string `json:"agent"`
	Intent       string `json:"intent"`
	Summary      string `json:"summary"`
	TestStatus   string `json:"test_status"`
	CreatedAt    string `json:"created_at"`
}

type ExportCheckpointRequest struct {
	LargeFilePolicy string `json:"large_file_policy"`
	TargetGitURL    string `json:"target_git_url,omitempty"`
}

type ExportCheckpointResult struct {
	CheckpointID    string `json:"checkpoint_id"`
	Branch          string `json:"branch"`
	PRURL           string `json:"pr_url"`
	LargeFilePolicy string `json:"large_file_policy"`
}

type TenantProfile struct {
	TenantID              string  `json:"tenant_id"`
	Name                  string  `json:"name,omitempty"`
	BudgetUSDMonthly      float64 `json:"budget_usd_monthly"`
	SpentUSD              float64 `json:"spent_usd"`
	SpentUSDCurrentMonth  float64 `json:"spent_usd_current_month,omitempty"`
	PendingAccruedUSD     float64 `json:"pending_accrued_usd,omitempty"`
	MaxConcurrentMachines int     `json:"max_concurrent_machines"`
	RunningMachines       int     `json:"running_machines"`
	ActiveWorkers         int     `json:"active_workers,omitempty"`
	Role                  string  `json:"role,omitempty"`
	HardStopTriggered     bool    `json:"hard_stop_triggered"`
	CreatedAt             string  `json:"created_at,omitempty"`
}

func (p *TenantProfile) normalize() {
	if p.SpentUSD == 0 && p.SpentUSDCurrentMonth > 0 {
		p.SpentUSD = p.SpentUSDCurrentMonth
	}
	if p.RunningMachines == 0 && p.ActiveWorkers > 0 {
		p.RunningMachines = p.ActiveWorkers
	}
}

type CreateInviteRequest struct {
	BudgetUSDMonthly      float64 `json:"budget_usd_monthly"`
	MaxConcurrentMachines int     `json:"max_concurrent_machines"`
	ExpiresInHours        int     `json:"expires_in_hours,omitempty"`
	TTLHours              int     `json:"ttl_hours,omitempty"`
}

type TenantInvite struct {
	Code                  string  `json:"code"`
	InviteCode            string  `json:"invite_code,omitempty"`
	BudgetUSDMonthly      float64 `json:"budget_usd_monthly"`
	MaxConcurrentMachines int     `json:"max_concurrent_machines"`
	ExpiresAt             string  `json:"expires_at"`
	CreatedBy             string  `json:"created_by,omitempty"`
}

// EffectiveCode normalizes code vs invite_code response fields.
func (i TenantInvite) EffectiveCode() string {
	if i.Code != "" {
		return i.Code
	}
	return i.InviteCode
}

type RedeemInviteRequest struct {
	Code       string `json:"code"`
	TenantName string `json:"tenant_name,omitempty"`
}

type RedeemInviteResponse struct {
	TenantID             string `json:"tenant_id"`
	Role                 string `json:"role"`
	TokenRefreshRequired bool   `json:"token_refresh_required"`
	RequiresTokenRefresh bool   `json:"requires_token_refresh,omitempty"`
	Message              string `json:"message,omitempty"`
}

type MeResponse struct {
	Sub             string `json:"sub"`
	Email           string `json:"email"`
	Name            string `json:"name,omitempty"`
	TenantID        string `json:"tenant_id,omitempty"`
	Role            string `json:"role,omitempty"`
	IsAdmin         bool   `json:"is_admin"`
	NeedsOnboarding bool   `json:"needs_onboarding"`
}

type BootstrapWorkspaceRequest struct {
	WorkspaceName         string  `json:"workspace_name,omitempty"`
	BudgetUSDMonthly      float64 `json:"budget_usd_monthly,omitempty"`
	MaxConcurrentMachines int     `json:"max_concurrent_machines,omitempty"`
}

type BYOKProviderStatus struct {
	Provider   string `json:"provider"`
	Configured bool   `json:"configured"`
	Last4      string `json:"last4,omitempty"`
	UpdatedAt  string `json:"updated_at,omitempty"`
}

type SetBYOKRequest struct {
	APIKey string `json:"api_key"`
}

type CredentialProfileMetadata struct {
	CredentialID  string `json:"credential_id"`
	Provider      string `json:"provider"`
	Label         string `json:"label"`
	AuthMode      string `json:"auth_mode"`
	IsDefault     bool   `json:"is_default"`
	Last4         string `json:"last4,omitempty"`
	UpdatedAt     string `json:"updated_at,omitempty"`
	ActiveWorkers int    `json:"active_workers,omitempty"`
	Status        string `json:"status,omitempty"`
}

type CreateCredentialRequest struct {
	Provider       string `json:"provider"`
	Label          string `json:"label"`
	AuthMode       string `json:"auth_mode"`
	SecretValue    string `json:"secret_value,omitempty"`
	AuthBundleJSON string `json:"auth_bundle_json,omitempty"`
	IsDefault      bool   `json:"is_default,omitempty"`
}

type UpdateCredentialRequest struct {
	Label          string `json:"label,omitempty"`
	IsDefault      *bool  `json:"is_default,omitempty"`
	SecretValue    string `json:"secret_value,omitempty"`
	AuthBundleJSON string `json:"auth_bundle_json,omitempty"`
}

type ProjectRepoMount struct {
	RepoID          string `json:"repo_id"`
	Alias           string `json:"alias"`
	GitURL          string `json:"git_url"`
	DefaultBranch   string `json:"default_branch"`
	MountPath       string `json:"mount_path"`
	LargeFilePolicy string `json:"large_file_policy"`
	LastSyncedAt    string `json:"last_synced_at,omitempty"`
	LastSyncedSHA   string `json:"last_synced_sha,omitempty"`
}

type Project struct {
	ProjectID            string             `json:"project_id"`
	TenantID             string             `json:"tenant_id"`
	Name                 string             `json:"name"`
	Slug                 string             `json:"slug"`
	Description          string             `json:"description,omitempty"`
	DefaultMachinePreset string             `json:"default_machine_preset"`
	DefaultAgent         string             `json:"default_agent"`
	DefaultImageID       string             `json:"default_image_id,omitempty"`
	Repos                []ProjectRepoMount `json:"repos"`
	CreatedAt            string             `json:"created_at,omitempty"`
	UpdatedAt            string             `json:"updated_at,omitempty"`
}

type CreateProjectRequest struct {
	Name                 string `json:"name"`
	Description          string `json:"description,omitempty"`
	DefaultMachinePreset string `json:"default_machine_preset"`
	DefaultAgent         string `json:"default_agent"`
	DefaultImageID       string `json:"default_image_id,omitempty"`
}

type UpdateProjectRequest struct {
	Name           string  `json:"name,omitempty"`
	Description    string  `json:"description,omitempty"`
	DefaultImageID *string `json:"default_image_id,omitempty"`
}

type AddProjectRepoRequest struct {
	Alias           string `json:"alias"`
	GitURL          string `json:"git_url"`
	DefaultBranch   string `json:"default_branch"`
	MountPath       string `json:"mount_path"`
	LargeFilePolicy string `json:"large_file_policy"`
}

type GitHubInstallationRecord struct {
	InstallationID      int64  `json:"installation_id"`
	TenantID            string `json:"tenant_id"`
	AccountLogin        string `json:"account_login"`
	AccountType         string `json:"account_type"`
	RepositorySelection string `json:"repository_selection"`
	InstalledAt         string `json:"installed_at"`
	UpdatedAt           string `json:"updated_at"`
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

type GitHubConnectionStatus struct {
	AppConfigured bool                       `json:"app_configured"`
	AppSlug       string                     `json:"app_slug,omitempty"`
	InstallURL    string                     `json:"install_url,omitempty"`
	Installations []GitHubInstallationRecord `json:"installations"`
	PATConfigured bool                       `json:"pat_configured"`
	PATLast4      string                     `json:"pat_last4,omitempty"`
}

type SetGitHubPATRequest struct {
	Token string `json:"token"`
}

type SetGitHubPATResponse struct {
	PATConfigured bool   `json:"pat_configured"`
	PATLast4      string `json:"pat_last4,omitempty"`
	UpdatedAt     string `json:"updated_at,omitempty"`
}

func (c *Client) doJSON(ctx context.Context, method, path string, body any, out any) error {
	return c.doJSONWithClient(ctx, c.HTTPClient, method, path, body, out)
}

func (c *Client) doJSONWithClient(ctx context.Context, httpClient *http.Client, method, path string, body any, out any) error {
	if c.BaseURL == "" {
		return fmt.Errorf("API base URL is empty; pass --api-url or set EXORIG_API_URL")
	}
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("encode request body: %w", err)
		}
		reader = bytes.NewReader(encoded)
	}

	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, reader)
	if err != nil {
		return fmt.Errorf("build HTTP request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-ExoRig-CLI-Version", version.Version)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.AccessToken != "" {
		req.Header.Set("Authorization", "Bearer "+c.AccessToken)
	}
	if c.TenantID != "" {
		req.Header.Set("X-Tenant-Id", c.TenantID)
	}

	if httpClient == nil {
		httpClient = http.DefaultClient
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("%s %s failed: %w", method, path, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return &httpStatusError{
			Method:     method,
			Path:       path,
			StatusCode: resp.StatusCode,
			Body:       strings.TrimSpace(string(msg)),
		}
	}

	if out != nil {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			return fmt.Errorf("decode response from %s: %w", path, err)
		}
	}
	return nil
}

func (c *Client) GetStatus(ctx context.Context) (*StatusResponse, error) {
	var raw json.RawMessage
	err := c.doJSON(ctx, http.MethodGet, "/api/v1/status", nil, &raw)
	if isHTTPStatus(err, http.StatusNotFound) {
		err = c.doJSON(ctx, http.MethodGet, "/v1/status", nil, &raw)
	}
	if err != nil {
		return nil, err
	}

	var envelope struct {
		TenantID               string            `json:"tenant_id"`
		TenantIDCam            string            `json:"tenantId"`
		BillingPeriod          string            `json:"billing_period"`
		BillingPeriodCam       string            `json:"billingPeriod"`
		BudgetUSDMonthly       float64           `json:"budget_usd_monthly"`
		BudgetUSDMonthlyCam    float64           `json:"budgetUsdMonthly"`
		SpentUSD               float64           `json:"spent_usd"`
		SpentUSDCam            float64           `json:"spentUsd"`
		SpentUSDCurrentMonth   float64           `json:"spent_usd_current_month"`
		RunningMachines        int               `json:"running_machines"`
		RunningMachinesCam     int               `json:"runningMachines"`
		ActiveWorkers          int               `json:"active_workers"`
		MaxConcurrent          int               `json:"max_concurrent_machines"`
		MaxConcurrentCam       int               `json:"maxConcurrentMachines"`
		HardStopTriggered      bool              `json:"hard_stop_triggered"`
		HardStopTriggeredCam   bool              `json:"hardStopTriggered"`
		Budget                 *BudgetSummary    `json:"budget"`
		Tenant                 *TenantProfile    `json:"tenant"`
		RawWorkers             []json.RawMessage `json:"workers"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return nil, fmt.Errorf("decode status response: %w", err)
	}

	var budget BudgetSummary
	if envelope.Budget != nil {
		budget = *envelope.Budget
	}
	if budget.TenantID == "" {
		budget.TenantID = envelope.TenantID
	}
	if budget.TenantID == "" {
		budget.TenantID = envelope.TenantIDCam
	}
	if budget.BillingPeriod == "" {
		if envelope.BillingPeriod != "" {
			budget.BillingPeriod = envelope.BillingPeriod
		} else {
			budget.BillingPeriod = envelope.BillingPeriodCam
		}
	}
	if budget.BudgetUSDMonthly == 0 {
		switch {
		case envelope.BudgetUSDMonthly > 0:
			budget.BudgetUSDMonthly = envelope.BudgetUSDMonthly
		case envelope.BudgetUSDMonthlyCam > 0:
			budget.BudgetUSDMonthly = envelope.BudgetUSDMonthlyCam
		}
	}
	if budget.SpentUSD == 0 {
		switch {
		case envelope.SpentUSD > 0:
			budget.SpentUSD = envelope.SpentUSD
		case envelope.SpentUSDCam > 0:
			budget.SpentUSD = envelope.SpentUSDCam
		case envelope.SpentUSDCurrentMonth > 0:
			budget.SpentUSD = envelope.SpentUSDCurrentMonth
		}
	}
	if budget.RunningMachines == 0 {
		switch {
		case envelope.RunningMachines > 0:
			budget.RunningMachines = envelope.RunningMachines
		case envelope.RunningMachinesCam > 0:
			budget.RunningMachines = envelope.RunningMachinesCam
		case envelope.ActiveWorkers > 0:
			budget.RunningMachines = envelope.ActiveWorkers
		}
	}
	if budget.MaxConcurrentMachines == 0 {
		switch {
		case envelope.MaxConcurrent > 0:
			budget.MaxConcurrentMachines = envelope.MaxConcurrent
		case envelope.MaxConcurrentCam > 0:
			budget.MaxConcurrentMachines = envelope.MaxConcurrentCam
		}
	}
	if !budget.HardStopTriggered {
		budget.HardStopTriggered = envelope.HardStopTriggered || envelope.HardStopTriggeredCam
	}

	// Fallback to embedded `tenant` object returned by GET /api/v1/status if any field is still zero.
	if envelope.Tenant != nil {
		envelope.Tenant.normalize()
		if budget.TenantID == "" {
			budget.TenantID = envelope.Tenant.TenantID
		}
		if budget.BudgetUSDMonthly == 0 && envelope.Tenant.BudgetUSDMonthly > 0 {
			budget.BudgetUSDMonthly = envelope.Tenant.BudgetUSDMonthly
		}
		if budget.SpentUSD == 0 && envelope.Tenant.SpentUSD > 0 {
			budget.SpentUSD = envelope.Tenant.SpentUSD
		}
		if budget.RunningMachines == 0 && envelope.Tenant.RunningMachines > 0 {
			budget.RunningMachines = envelope.Tenant.RunningMachines
		}
		if budget.MaxConcurrentMachines == 0 && envelope.Tenant.MaxConcurrentMachines > 0 {
			budget.MaxConcurrentMachines = envelope.Tenant.MaxConcurrentMachines
		}
		if !budget.HardStopTriggered && envelope.Tenant.HardStopTriggered {
			budget.HardStopTriggered = true
		}
	}

	tenantID := envelope.TenantID
	if tenantID == "" {
		tenantID = envelope.TenantIDCam
	}
	if tenantID == "" {
		tenantID = budget.TenantID
	}

	var workers []Worker
	if envelope.RawWorkers != nil {
		workers = make([]Worker, 0, len(envelope.RawWorkers))
		for _, rw := range envelope.RawWorkers {
			w, err := decodeWorkerObject(rw)
			if err != nil {
				return nil, err
			}
			workers = append(workers, *w)
		}
	} else if listed, lerr := c.ListWorkers(ctx); lerr == nil {
		workers = listed
	}

	return &StatusResponse{
		TenantID: tenantID,
		Budget:   budget,
		Workers:  workers,
	}, nil
}

func decodeWorkerObject(raw json.RawMessage) (*Worker, error) {
	var wrapper struct {
		Worker json.RawMessage `json:"worker"`
	}
	payload := raw
	if err := json.Unmarshal(raw, &wrapper); err == nil && len(wrapper.Worker) > 0 && string(wrapper.Worker) != "null" {
		payload = wrapper.Worker
	}

	var w Worker
	if err := json.Unmarshal(payload, &w); err != nil {
		return nil, err
	}

	// Normalize camelCase L3 orchestrator fields when present.
	var camel struct {
		WorkerID        string `json:"workerId"`
		TenantID        string `json:"tenantId"`
		AgentProfile    string `json:"agentProfile"`
		Role            string `json:"role"`
		WorkerRole      string `json:"workerRole"`
		CredentialID    string `json:"credentialId"`
		CredentialLabel string `json:"credentialLabel"`
		ActualProvider  string `json:"actualProvider"`
		RoutingReason   string `json:"routingReason"`
		BootPhase       string `json:"bootPhase"`
		ErrorMessage    string `json:"errorMessage"`
		MachineID               string  `json:"machineId"`
		InstanceType            string  `json:"instanceType"`
		HourlyRateUSD           float64 `json:"hourlyRateUsd"`
		SnapshotSeq             int     `json:"snapshotSeq"`
		LatestSnapshotSeq       int     `json:"latestSnapshotSeq"`
		LatestSnapSnake         int     `json:"latest_snapshot_seq"`
		LastSnapshotSaved       *bool   `json:"lastSnapshotSaved"`
		LastSnapshotError       string  `json:"lastSnapshotError"`
		TotalBilledSeconds      float64 `json:"totalBilledSeconds"`
		EstimatedCostUSD        float64 `json:"estimatedCostUsd"`
		ToolCostUSD             float64 `json:"toolCostUsd"`
		LastPushedBranch        string  `json:"lastPushedBranch"`
		LastPRURL               string  `json:"lastPrUrl"`
		LastPushStatus          string  `json:"lastPushStatus"`
		LastPushAt              string  `json:"lastPushAt"`
		LastPushError           string  `json:"lastPushError"`
		AutoPushBranch          string  `json:"autoPushBranch"`
		AutoPushCommittedOnly   bool    `json:"autoPushCommittedOnly"`
		AutoPushCreatePR        bool    `json:"autoPushCreatePr"`
		AutoPushIntervalMinutes *int    `json:"autoPushIntervalMinutes"`
		AutoCollectArtifactsDir string  `json:"autoCollectArtifactsDir"`
		DeadlineAt              string  `json:"deadlineAt"`
		TTLWarningSentAt        string  `json:"ttlWarningSentAt"`
		PromptQueue           []struct {
			ID            string `json:"id"`
			Prompt        string `json:"prompt"`
			Model         string `json:"model"`
			Effort        string `json:"effort"`
			QueuedAt      string `json:"queuedAt"`
			QueuedAtSnake string `json:"queued_at"`
		} `json:"promptQueue"`
		MachineSpec        *struct {
			OS             string `json:"os"`
			Compute        string `json:"compute"`
			Display        string `json:"display"`
			Provider       string `json:"provider"`
			Pricing        string `json:"pricing"`
			ImageID        string `json:"imageId"`
			ImageIDSnake   string `json:"image_id"`
			VCPU              int    `json:"vcpu"`
			MemoryGB          int    `json:"memoryGb"`
			MemoryGBSnake     int    `json:"memory_gb"`
			RootDiskGB        int    `json:"rootDiskGb"`
			RootDiskGBSnake   int    `json:"root_disk_gb"`
			DataDiskGB        int    `json:"dataDiskGb"`
			DataDiskGBSnake   int    `json:"data_disk_gb"`
			DataDiskType      string `json:"dataDiskType"`
			DataDiskTypeSnake string `json:"data_disk_type"`
			ScratchNVMe       bool   `json:"scratchNvme"`
			ScratchSnake   bool   `json:"scratch_nvme"`
			TTLIdleMinutes int    `json:"ttlIdleMinutes"`
			TTLMaxMinutes  int    `json:"ttlMaxMinutes"`
		} `json:"machineSpec"`
	}
	if err := json.Unmarshal(payload, &camel); err == nil {
		if w.WorkerID == "" && camel.WorkerID != "" {
			w.WorkerID = camel.WorkerID
		}
		if w.Name == "" && w.WorkerID != "" {
			w.Name = w.WorkerID
		}
		if w.TenantID == "" && camel.TenantID != "" {
			w.TenantID = camel.TenantID
		}
		if w.Agent == "" && camel.AgentProfile != "" {
			w.Agent = camel.AgentProfile
		}
		if w.Role == "" {
			if camel.Role != "" {
				w.Role = camel.Role
			} else if camel.WorkerRole != "" {
				w.Role = camel.WorkerRole
			}
		}
		if w.CredentialID == "" && camel.CredentialID != "" {
			w.CredentialID = camel.CredentialID
		}
		if w.CredentialLabel == "" && camel.CredentialLabel != "" {
			w.CredentialLabel = camel.CredentialLabel
		}
		if w.ActualProvider == "" && camel.ActualProvider != "" {
			w.ActualProvider = camel.ActualProvider
		}
		if w.RoutingReason == "" && camel.RoutingReason != "" {
			w.RoutingReason = camel.RoutingReason
		}
		if w.BootPhase == "" && camel.BootPhase != "" {
			w.BootPhase = camel.BootPhase
		}
		if w.ErrorMessage == "" && camel.ErrorMessage != "" {
			w.ErrorMessage = camel.ErrorMessage
		}
		if w.MachineID == "" && camel.MachineID != "" {
			w.MachineID = camel.MachineID
		}
		if w.InstanceType == "" && camel.InstanceType != "" {
			w.InstanceType = camel.InstanceType
		}
		if w.HourlyRateUSD == 0 && camel.HourlyRateUSD > 0 {
			w.HourlyRateUSD = camel.HourlyRateUSD
		}
		if w.SnapshotSeq == 0 {
			switch {
			case camel.LatestSnapshotSeq > 0:
				w.SnapshotSeq = camel.LatestSnapshotSeq
			case camel.LatestSnapSnake > 0:
				w.SnapshotSeq = camel.LatestSnapSnake
			case camel.SnapshotSeq > 0:
				w.SnapshotSeq = camel.SnapshotSeq
			}
		}
		if w.LastSnapshotSaved == nil && camel.LastSnapshotSaved != nil {
			w.LastSnapshotSaved = camel.LastSnapshotSaved
		}
		if w.LastSnapshotError == "" && camel.LastSnapshotError != "" {
			w.LastSnapshotError = camel.LastSnapshotError
		}
		if w.TotalBilledSeconds == 0 && camel.TotalBilledSeconds > 0 {
			w.TotalBilledSeconds = camel.TotalBilledSeconds
		}
		if w.EstimatedCostUSD == 0 && camel.EstimatedCostUSD > 0 {
			w.EstimatedCostUSD = camel.EstimatedCostUSD
		}
		if w.ToolCostUSD == 0 && camel.ToolCostUSD > 0 {
			w.ToolCostUSD = camel.ToolCostUSD
		}
		if w.LastPushedBranch == "" && camel.LastPushedBranch != "" {
			w.LastPushedBranch = camel.LastPushedBranch
		}
		if w.LastPRURL == "" && camel.LastPRURL != "" {
			w.LastPRURL = camel.LastPRURL
		}
		if w.LastPushStatus == "" && camel.LastPushStatus != "" {
			w.LastPushStatus = camel.LastPushStatus
		}
		if w.LastPushAt == "" && camel.LastPushAt != "" {
			w.LastPushAt = camel.LastPushAt
		}
		if w.LastPushError == "" && camel.LastPushError != "" {
			w.LastPushError = camel.LastPushError
		}
		if w.AutoPushBranch == "" && camel.AutoPushBranch != "" {
			w.AutoPushBranch = camel.AutoPushBranch
		}
		if !w.AutoPushCommittedOnly && camel.AutoPushCommittedOnly {
			w.AutoPushCommittedOnly = true
		}
		if !w.AutoPushCreatePR && camel.AutoPushCreatePR {
			w.AutoPushCreatePR = true
		}
		if w.AutoPushIntervalMinutes == nil && camel.AutoPushIntervalMinutes != nil {
			v := *camel.AutoPushIntervalMinutes
			w.AutoPushIntervalMinutes = &v
		}
		if w.AutoCollectArtifactsDir == "" && camel.AutoCollectArtifactsDir != "" {
			w.AutoCollectArtifactsDir = camel.AutoCollectArtifactsDir
		}
		if w.DeadlineAt == "" && camel.DeadlineAt != "" {
			w.DeadlineAt = camel.DeadlineAt
		}
		if w.TTLWarningSentAt == "" && camel.TTLWarningSentAt != "" {
			w.TTLWarningSentAt = camel.TTLWarningSentAt
		}
		if len(w.PromptQueue) == 0 && len(camel.PromptQueue) > 0 {
			w.PromptQueue = make([]QueuedPrompt, 0, len(camel.PromptQueue))
			for _, item := range camel.PromptQueue {
				qa := item.QueuedAt
				if qa == "" {
					qa = item.QueuedAtSnake
				}
				w.PromptQueue = append(w.PromptQueue, QueuedPrompt{
					ID:       item.ID,
					Prompt:   item.Prompt,
					Model:    item.Model,
					Effort:   item.Effort,
					QueuedAt: qa,
				})
			}
		}
		if camel.MachineSpec != nil {
			ms := camel.MachineSpec
			if w.Spec.OS == "" {
				w.Spec.OS = ms.OS
			}
			if w.Spec.Compute == "" {
				w.Spec.Compute = ms.Compute
			}
			if w.Spec.Display == "" {
				w.Spec.Display = ms.Display
			}
			if w.Spec.Provider == "" {
				w.Spec.Provider = ms.Provider
			}
			if w.Spec.Pricing == "" {
				w.Spec.Pricing = ms.Pricing
			}
			if w.Spec.ImageID == "" {
				if ms.ImageID != "" {
					w.Spec.ImageID = ms.ImageID
				} else {
					w.Spec.ImageID = ms.ImageIDSnake
				}
			}
			if w.Spec.VCPU == 0 && ms.VCPU > 0 {
				w.Spec.VCPU = ms.VCPU
			}
			if w.Spec.MemoryGB == 0 {
				if ms.MemoryGB > 0 {
					w.Spec.MemoryGB = ms.MemoryGB
				} else if ms.MemoryGBSnake > 0 {
					w.Spec.MemoryGB = ms.MemoryGBSnake
				}
			}
			if w.Spec.RootDiskGB == 0 {
				if ms.RootDiskGB > 0 {
					w.Spec.RootDiskGB = ms.RootDiskGB
				} else if ms.RootDiskGBSnake > 0 {
					w.Spec.RootDiskGB = ms.RootDiskGBSnake
				}
			}
			if w.Spec.DataDiskGB == 0 {
				if ms.DataDiskGB > 0 {
					w.Spec.DataDiskGB = ms.DataDiskGB
				} else if ms.DataDiskGBSnake > 0 {
					w.Spec.DataDiskGB = ms.DataDiskGBSnake
				}
			}
			if w.Spec.DataDiskType == "" {
				if ms.DataDiskType != "" {
					w.Spec.DataDiskType = ms.DataDiskType
				} else if ms.DataDiskTypeSnake != "" {
					w.Spec.DataDiskType = ms.DataDiskTypeSnake
				}
			}
			if !w.Spec.ScratchNVMe {
				w.Spec.ScratchNVMe = ms.ScratchNVMe || ms.ScratchSnake
			}
			if w.Spec.TTLIdleMinutes == 0 {
				w.Spec.TTLIdleMinutes = ms.TTLIdleMinutes
			}
			if w.Spec.TTLMaxMinutes == 0 {
				w.Spec.TTLMaxMinutes = ms.TTLMaxMinutes
			}
		}
	}
	return &w, nil
}

func (c *Client) SpawnWorker(ctx context.Context, req SpawnWorkerRequest) (*Worker, error) {
	machineSpec := map[string]any{
		"os":               req.OS,
		"compute":          req.Compute,
		"display":          req.Display,
		"pricing":          req.Pricing,
		"scratchNvme":      req.ScratchNVMe,
		"scratch_nvme":     req.ScratchNVMe,
		"ttlIdleMinutes":   req.TTLIdleMinutes,
		"ttl_idle_minutes": req.TTLIdleMinutes,
		"ttlMaxMinutes":    req.TTLMaxMinutes,
		"ttl_max_minutes":  req.TTLMaxMinutes,
	}
	if req.Provider != "" {
		machineSpec["provider"] = req.Provider
	}
	if img := strings.TrimSpace(req.ImageID); img != "" {
		machineSpec["imageId"] = img
		machineSpec["image_id"] = img
	}
	if req.VCPU > 0 {
		machineSpec["vcpu"] = req.VCPU
	}
	if req.MemoryGB > 0 {
		machineSpec["memoryGb"] = req.MemoryGB
		machineSpec["memory_gb"] = req.MemoryGB
	}
	if req.RootDiskGB > 0 {
		machineSpec["rootDiskGb"] = req.RootDiskGB
		machineSpec["root_disk_gb"] = req.RootDiskGB
	}
	if req.DataDiskGB > 0 {
		machineSpec["dataDiskGb"] = req.DataDiskGB
		machineSpec["data_disk_gb"] = req.DataDiskGB
		diskType := strings.TrimSpace(req.DataDiskType)
		if diskType == "" {
			diskType = "st1"
		}
		machineSpec["dataDiskType"] = diskType
		machineSpec["data_disk_type"] = diskType
	}

	workerID := strings.TrimSpace(req.WorkerID)
	if workerID == "" {
		workerID = generateIdempotentWorkerID()
	}

	payload := map[string]any{
		"worker_id":        workerID,
		"workerId":         workerID,
		"async":            true,
		"agent":            req.Agent,
		"agentProfile":     req.Agent,
		"os":               req.OS,
		"compute":          req.Compute,
		"display":          req.Display,
		"pricing":          req.Pricing,
		"scratch_nvme":     req.ScratchNVMe,
		"ttl_idle_minutes": req.TTLIdleMinutes,
		"ttl_max_minutes":  req.TTLMaxMinutes,
		"objective":        req.Objective,
		"machineSpec":      machineSpec,
	}
	if req.ProjectID != "" {
		payload["project_id"] = req.ProjectID
		payload["projectId"] = req.ProjectID
	}
	if req.Name != "" {
		payload["name"] = req.Name
	}
	if role := strings.TrimSpace(req.Role); role != "" {
		payload["role"] = role
	}
	if req.CredentialID != "" {
		payload["credential_id"] = req.CredentialID
		payload["credentialId"] = req.CredentialID
	}
	if req.Provider != "" {
		payload["provider"] = req.Provider
	}
	if img := strings.TrimSpace(req.ImageID); img != "" {
		payload["image_id"] = img
	}
	if req.VCPU > 0 {
		payload["vcpu"] = req.VCPU
	}
	if req.MemoryGB > 0 {
		payload["memory_gb"] = req.MemoryGB
	}
	if req.RootDiskGB > 0 {
		payload["root_disk_gb"] = req.RootDiskGB
		payload["rootDiskGb"] = req.RootDiskGB
	}
	if req.DataDiskGB > 0 {
		payload["data_disk_gb"] = req.DataDiskGB
		payload["dataDiskGb"] = req.DataDiskGB
		diskType := strings.TrimSpace(req.DataDiskType)
		if diskType == "" {
			diskType = "st1"
		}
		payload["data_disk_type"] = diskType
		payload["dataDiskType"] = diskType
	}
	if m := strings.TrimSpace(req.Model); m != "" {
		payload["model"] = m
	}
	if ef := strings.TrimSpace(req.Effort); ef != "" {
		payload["effort"] = ef
	}
	if apb := strings.TrimSpace(req.AutoPushBranch); apb != "" {
		payload["auto_push_branch"] = apb
		payload["autoPushBranch"] = apb
		if req.AutoPushIncludeDirty {
			payload["auto_push_committed_only"] = false
			payload["autoPushCommittedOnly"] = false
		} else {
			payload["auto_push_committed_only"] = true
			payload["autoPushCommittedOnly"] = true
		}
		payload["auto_push_create_pr"] = req.AutoPushCreatePR
		payload["autoPushCreatePr"] = req.AutoPushCreatePR
	} else {
		if req.AutoPushCommittedOnly {
			payload["auto_push_committed_only"] = true
			payload["autoPushCommittedOnly"] = true
		}
		if req.AutoPushCreatePR {
			payload["auto_push_create_pr"] = true
			payload["autoPushCreatePr"] = true
		}
	}
	if req.AutoPushIntervalMinutes != nil {
		payload["auto_push_interval_minutes"] = *req.AutoPushIntervalMinutes
		payload["autoPushIntervalMinutes"] = *req.AutoPushIntervalMinutes
	}
	if dir := strings.TrimSpace(req.AutoCollectArtifactsDir); dir != "" {
		payload["auto_collect_artifacts_dir"] = dir
		payload["autoCollectArtifactsDir"] = dir
	}
	if req.Round > 0 {
		payload["round"] = req.Round
	}

	var raw json.RawMessage
	err := c.doJSON(ctx, http.MethodPost, "/api/v1/workers", payload, &raw)
	if isHTTPStatus(err, http.StatusNotFound) {
		err = c.doJSON(ctx, http.MethodPost, "/v1/workers", payload, &raw)
	}
	if err != nil {
		return nil, err
	}
	return decodeWorkerObject(raw)
}

func (c *Client) GetWorker(ctx context.Context, workerID string) (*Worker, error) {
	var raw json.RawMessage
	apiPath := fmt.Sprintf("/api/v1/workers/%s", url.PathEscape(workerID))
	err := c.doJSON(ctx, http.MethodGet, apiPath, nil, &raw)
	if isHTTPStatus(err, http.StatusNotFound) {
		legacyPath := fmt.Sprintf("/v1/workers/%s", url.PathEscape(workerID))
		err = c.doJSON(ctx, http.MethodGet, legacyPath, nil, &raw)
	}
	if err != nil {
		return nil, err
	}
	return decodeWorkerObject(raw)
}

func (c *Client) PromptWorker(ctx context.Context, workerID, prompt string) (*PromptWorkerResult, error) {
	return c.PromptWorkerWithOptions(ctx, workerID, PromptWorkerRequest{Prompt: prompt})
}

func (c *Client) PromptWorkerWithOptions(ctx context.Context, workerID string, req PromptWorkerRequest) (*PromptWorkerResult, error) {
	var raw json.RawMessage
	longClient := c.httpClientWithMinTimeout(5 * time.Minute)
	apiPath := fmt.Sprintf("/api/v1/workers/%s/prompt", url.PathEscape(workerID))
	err := c.doJSONWithClient(ctx, longClient, http.MethodPost, apiPath, req, &raw)
	if isHTTPStatus(err, http.StatusNotFound) {
		legacyPath := fmt.Sprintf("/v1/workers/%s/prompt", url.PathEscape(workerID))
		err = c.doJSONWithClient(ctx, longClient, http.MethodPost, legacyPath, req, &raw)
	}
	if err != nil {
		return nil, err
	}

	var wrapper struct {
		Result json.RawMessage `json:"result"`
	}
	payload := raw
	if uerr := json.Unmarshal(raw, &wrapper); uerr == nil && len(wrapper.Result) > 0 && string(wrapper.Result) != "null" {
		payload = wrapper.Result
	}

	res := &PromptWorkerResult{WorkerID: workerID}
	var fields struct {
		StopReason      string `json:"stop_reason"`
		StopReasonCamel string `json:"stopReason"`
		ExitCode        int    `json:"exit_code"`
		ExitCodeCamel   int    `json:"exitCode"`
		Output          string `json:"output"`
		Summary         string `json:"summary"`
		Message         string `json:"message"`
	}
	_ = json.Unmarshal(payload, &fields)
	res.StopReason = fields.StopReason
	if res.StopReason == "" {
		res.StopReason = fields.StopReasonCamel
	}
	res.ExitCode = fields.ExitCode
	if res.ExitCode == 0 {
		res.ExitCode = fields.ExitCodeCamel
	}
	res.Output = fields.Output
	res.Summary = fields.Summary
	if res.Summary == "" && fields.Message != "" {
		res.Summary = fields.Message
	}
	var rawMap map[string]any
	if json.Unmarshal(payload, &rawMap) == nil {
		res.Raw = rawMap
	}
	return res, nil
}

func (c *Client) PushWorker(ctx context.Context, workerID string, req PushWorkerRequest) (*PushWorkerResult, error) {
	var raw json.RawMessage
	longClient := c.httpClientWithMinTimeout(5 * time.Minute)
	apiPath := fmt.Sprintf("/api/v1/workers/%s/push", url.PathEscape(workerID))
	err := c.doJSONWithClient(ctx, longClient, http.MethodPost, apiPath, req, &raw)
	if isHTTPStatus(err, http.StatusNotFound) {
		legacyPath := fmt.Sprintf("/v1/workers/%s/push", url.PathEscape(workerID))
		err = c.doJSONWithClient(ctx, longClient, http.MethodPost, legacyPath, req, &raw)
	}
	if err != nil {
		return nil, err
	}

	var wrapper struct {
		Result json.RawMessage `json:"result"`
	}
	payload := raw
	if uerr := json.Unmarshal(raw, &wrapper); uerr == nil && len(wrapper.Result) > 0 && string(wrapper.Result) != "null" {
		payload = wrapper.Result
	}

	var res PushWorkerResult
	if err := json.Unmarshal(payload, &res); err != nil {
		return nil, fmt.Errorf("decode worker push result: %w", err)
	}
	return &res, nil
}

func (c *Client) SyncWorker(ctx context.Context, workerID string, req SyncWorkerRequest) (*SyncWorkerResult, error) {
	body := map[string]any{}
	repo := strings.TrimSpace(req.Alias)
	if repo == "" {
		repo = strings.TrimSpace(req.Repo)
	}
	if repo != "" {
		body["alias"] = repo
		body["repo"] = repo
	}
	if m := strings.TrimSpace(req.Mode); m != "" {
		body["mode"] = m
	}
	if ref := strings.TrimSpace(req.Ref); ref != "" {
		body["ref"] = ref
	}
	var raw json.RawMessage
	apiPath := fmt.Sprintf("/api/v1/workers/%s/sync", url.PathEscape(workerID))
	longClient := c.httpClientWithMinTimeout(3 * time.Minute)
	if err := c.doJSONWithClient(ctx, longClient, http.MethodPost, apiPath, body, &raw); err != nil {
		return nil, err
	}
	var wrapper struct {
		Result json.RawMessage `json:"result"`
	}
	payload := raw
	if uerr := json.Unmarshal(raw, &wrapper); uerr == nil && len(wrapper.Result) > 0 && string(wrapper.Result) != "null" {
		payload = wrapper.Result
	}
	var res SyncWorkerResult
	if err := json.Unmarshal(payload, &res); err != nil {
		return nil, fmt.Errorf("decode worker sync result: %w", err)
	}
	if res.WorkerID == "" {
		res.WorkerID = workerID
	}
	if res.Alias == "" && res.RepoAlias != "" {
		res.Alias = res.RepoAlias
	}
	return &res, nil
}

func (c *Client) InterruptWorker(ctx context.Context, workerID string) (*InterruptWorkerResponse, error) {
	var resp InterruptWorkerResponse
	apiPath := fmt.Sprintf("/api/v1/workers/%s/interrupt", url.PathEscape(workerID))
	if err := c.doJSON(ctx, http.MethodPost, apiPath, map[string]any{}, &resp); err != nil {
		return nil, err
	}
	if resp.WorkerID == "" {
		resp.WorkerID = workerID
	}
	return &resp, nil
}

func (c *Client) SteerWorker(ctx context.Context, workerID string, req SteerWorkerRequest) (*SteerWorkerResponse, error) {
	var raw json.RawMessage
	apiPath := fmt.Sprintf("/api/v1/workers/%s/steer", url.PathEscape(workerID))
	longClient := c.httpClientWithMinTimeout(10 * time.Minute)
	if err := c.doJSONWithClient(ctx, longClient, http.MethodPost, apiPath, req, &raw); err != nil {
		return nil, err
	}
	var resp SteerWorkerResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		return nil, fmt.Errorf("decode worker steer response: %w", err)
	}
	if resp.WorkerID == "" {
		resp.WorkerID = workerID
	}
	if resp.InterruptedPrevious && !resp.Interrupted {
		resp.Interrupted = true
	}
	if resp.Mode == "queued_next" {
		resp.QueuedNext = true
	}
	var nested struct {
		Result *struct {
			StopReason      string `json:"stopReason"`
			StopReasonSnake string `json:"stop_reason"`
			Output          string `json:"output"`
			Summary         string `json:"summary"`
		} `json:"result"`
	}
	if json.Unmarshal(raw, &nested) == nil && nested.Result != nil {
		if resp.StopReason == "" {
			if nested.Result.StopReasonSnake != "" {
				resp.StopReason = nested.Result.StopReasonSnake
			} else {
				resp.StopReason = nested.Result.StopReason
			}
		}
		if resp.Output == "" {
			resp.Output = nested.Result.Output
		}
		if resp.Summary == "" {
			resp.Summary = nested.Result.Summary
		}
	}
	return &resp, nil
}

func (c *Client) WaitWorker(ctx context.Context, workerID string, timeoutSec int, includeQueue bool) (*WaitWorkerResponse, error) {
	if timeoutSec < 1 {
		timeoutSec = 45
	}
	if timeoutSec > 55 {
		timeoutSec = 55
	}
	apiPath := fmt.Sprintf("/api/v1/workers/%s/wait?timeout_sec=%d&include_queue=%t",
		url.PathEscape(workerID), timeoutSec, includeQueue)
	var resp WaitWorkerResponse
	waitClient := c.httpClientWithMinTimeout(time.Duration(timeoutSec+15) * time.Second)
	if err := c.doJSONWithClient(ctx, waitClient, http.MethodGet, apiPath, nil, &resp); err != nil {
		return nil, err
	}
	if resp.WorkerID == "" {
		resp.WorkerID = workerID
	}
	return &resp, nil
}

func (c *Client) WatchEvents(ctx context.Context, onEvent func(SSEEvent) error) error {
	if c.BaseURL == "" {
		return fmt.Errorf("API base URL is empty; pass --api-url or set EXORIG_API_URL")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/api/v1/events", nil)
	if err != nil {
		return fmt.Errorf("build SSE request: %w", err)
	}
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("X-ExoRig-CLI-Version", version.Version)
	if c.AccessToken != "" {
		req.Header.Set("Authorization", "Bearer "+c.AccessToken)
	}
	if c.TenantID != "" {
		req.Header.Set("X-Tenant-Id", c.TenantID)
	}

	sseClient := &http.Client{Timeout: 0}
	if c.HTTPClient != nil && c.HTTPClient.Transport != nil {
		sseClient.Transport = c.HTTPClient.Transport
	}
	resp, err := sseClient.Do(req)
	if err != nil {
		return fmt.Errorf("GET /api/v1/events failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return &httpStatusError{
			Method:     http.MethodGet,
			Path:       "/api/v1/events",
			StatusCode: resp.StatusCode,
			Body:       strings.TrimSpace(string(msg)),
		}
	}

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 2*1024*1024)
	var evType, evID string
	var dataLines []string

	flush := func() error {
		if len(dataLines) == 0 {
			evType, evID = "", ""
			return nil
		}
		rawData := strings.Join(dataLines, "\n")
		ev := SSEEvent{
			Event: evType,
			ID:    evID,
			Data:  json.RawMessage(rawData),
		}
		evType, evID, dataLines = "", "", nil
		if onEvent != nil {
			return onEvent(ev)
		}
		return nil
	}

	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if line == "" {
			if err := flush(); err != nil {
				return err
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if strings.HasPrefix(line, "event:") {
			evType = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		} else if strings.HasPrefix(line, "id:") {
			evID = strings.TrimSpace(strings.TrimPrefix(line, "id:"))
		} else if strings.HasPrefix(line, "data:") {
			dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
		}
	}
	if err := flush(); err != nil {
		return err
	}
	if err := scanner.Err(); err != nil && !errors.Is(err, context.Canceled) {
		return err
	}
	return nil
}

func (c *Client) ListWorkers(ctx context.Context) ([]Worker, error) {
	return c.ListWorkersByProject(ctx, "")
}

func (c *Client) ListWorkersByProject(ctx context.Context, projectID string) ([]Worker, error) {
	query := ""
	if projectID != "" {
		query = "?project_id=" + url.QueryEscape(projectID)
	}
	var raw json.RawMessage
	err := c.doJSON(ctx, http.MethodGet, "/api/v1/workers"+query, nil, &raw)
	if isHTTPStatus(err, http.StatusNotFound) {
		err = c.doJSON(ctx, http.MethodGet, "/v1/workers"+query, nil, &raw)
	}
	if err != nil {
		return nil, err
	}

	var items []json.RawMessage
	if err := json.Unmarshal(raw, &items); err != nil {
		var wrapper struct {
			Workers []json.RawMessage `json:"workers"`
		}
		if err := json.Unmarshal(raw, &wrapper); err != nil {
			return nil, fmt.Errorf("decode workers response: %w", err)
		}
		items = wrapper.Workers
	}
	workers := make([]Worker, 0, len(items))
	for _, item := range items {
		w, werr := decodeWorkerObject(item)
		if werr != nil {
			return nil, fmt.Errorf("decode worker entry: %w", werr)
		}
		workers = append(workers, *w)
	}
	return workers, nil
}

func (c *Client) StopWorker(ctx context.Context, workerID string) (*Worker, error) {
	var raw json.RawMessage
	apiPath := fmt.Sprintf("/api/v1/workers/%s/stop", url.PathEscape(workerID))
	err := c.doJSON(ctx, http.MethodPost, apiPath, map[string]any{}, &raw)
	if isHTTPStatus(err, http.StatusNotFound) {
		legacyPath := fmt.Sprintf("/v1/workers/%s/stop", url.PathEscape(workerID))
		err = c.doJSON(ctx, http.MethodPost, legacyPath, nil, &raw)
	}
	if err != nil {
		return nil, err
	}
	w, err := decodeWorkerObject(raw)
	if err != nil {
		return nil, err
	}
	// Merge explicit top-level stop snapshot status fields when returned alongside { worker }.
	var top struct {
		SnapshotSaved *bool  `json:"snapshot_saved"`
		SnapshotSeq   int    `json:"snapshot_seq"`
		SnapshotError string `json:"snapshot_error"`
	}
	if json.Unmarshal(raw, &top) == nil {
		if top.SnapshotSeq > 0 && w.SnapshotSeq == 0 {
			w.SnapshotSeq = top.SnapshotSeq
		}
		if top.SnapshotSaved != nil {
			w.LastSnapshotSaved = top.SnapshotSaved
		}
		if top.SnapshotError != "" && w.LastSnapshotError == "" {
			w.LastSnapshotError = top.SnapshotError
		}
	}
	return w, nil
}

func (c *Client) GetWorkerLogs(ctx context.Context, workerID string, since, tail int) (*WorkerLogsResponse, error) {
	q := url.Values{}
	if since > 0 {
		q.Set("since", fmt.Sprintf("%d", since))
	}
	if tail > 0 {
		q.Set("tail", fmt.Sprintf("%d", tail))
	}
	suffix := ""
	if encoded := q.Encode(); encoded != "" {
		suffix = "?" + encoded
	}
	var resp WorkerLogsResponse
	apiPath := fmt.Sprintf("/api/v1/workers/%s/logs%s", url.PathEscape(workerID), suffix)
	err := c.doJSON(ctx, http.MethodGet, apiPath, nil, &resp)
	if isHTTPStatus(err, http.StatusNotFound) {
		legacyPath := fmt.Sprintf("/v1/workers/%s/logs%s", url.PathEscape(workerID), suffix)
		err = c.doJSON(ctx, http.MethodGet, legacyPath, nil, &resp)
	}
	if err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) ResumeWorker(ctx context.Context, workerID, agent string) (*Worker, error) {
	return c.ResumeWorkerWithOptions(ctx, workerID, ResumeWorkerRequest{Agent: agent})
}

func (c *Client) ResumeWorkerWithOptions(ctx context.Context, workerID string, req ResumeWorkerRequest) (*Worker, error) {
	var raw json.RawMessage
	body := map[string]any{
		"async": true,
	}
	if req.Agent != "" {
		body["agent"] = req.Agent
		body["agentProfile"] = req.Agent
	}
	if m := strings.TrimSpace(req.Model); m != "" {
		body["model"] = m
	}
	if ef := strings.TrimSpace(req.Effort); ef != "" {
		body["effort"] = ef
	}
	if apb := strings.TrimSpace(req.AutoPushBranch); apb != "" {
		body["auto_push_branch"] = apb
		body["autoPushBranch"] = apb
		if req.AutoPushIncludeDirty {
			body["auto_push_committed_only"] = false
			body["autoPushCommittedOnly"] = false
		} else {
			body["auto_push_committed_only"] = true
			body["autoPushCommittedOnly"] = true
		}
		body["auto_push_create_pr"] = req.AutoPushCreatePR
		body["autoPushCreatePr"] = req.AutoPushCreatePR
	} else {
		if req.AutoPushCommittedOnly {
			body["auto_push_committed_only"] = true
			body["autoPushCommittedOnly"] = true
		}
		if req.AutoPushCreatePR {
			body["auto_push_create_pr"] = true
			body["autoPushCreatePr"] = true
		}
	}
	if req.AutoPushIntervalMinutes != nil {
		body["auto_push_interval_minutes"] = *req.AutoPushIntervalMinutes
		body["autoPushIntervalMinutes"] = *req.AutoPushIntervalMinutes
	}
	if dir := strings.TrimSpace(req.AutoCollectArtifactsDir); dir != "" {
		body["auto_collect_artifacts_dir"] = dir
		body["autoCollectArtifactsDir"] = dir
	}
	apiPath := fmt.Sprintf("/api/v1/workers/%s/resume", url.PathEscape(workerID))
	err := c.doJSON(ctx, http.MethodPost, apiPath, body, &raw)
	if isHTTPStatus(err, http.StatusNotFound) {
		legacyPath := fmt.Sprintf("/v1/workers/%s/resume", url.PathEscape(workerID))
		err = c.doJSON(ctx, http.MethodPost, legacyPath, req, &raw)
	}
	if err != nil {
		return nil, err
	}
	return decodeWorkerObject(raw)
}

func (c *Client) QueueWorkerPrompts(ctx context.Context, workerID string, req QueueAddRequest) (*QueueAddResponse, error) {
	var raw json.RawMessage
	apiPath := fmt.Sprintf("/api/v1/workers/%s/queue", url.PathEscape(workerID))
	if err := c.doJSON(ctx, http.MethodPost, apiPath, req, &raw); err != nil {
		return nil, err
	}
	var resp QueueAddResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		return nil, fmt.Errorf("decode queue add response: %w", err)
	}
	if resp.WorkerID == "" {
		resp.WorkerID = workerID
	}
	resp.Queue = normalizeQueuedPrompts(raw, resp.Queue)
	return &resp, nil
}

func (c *Client) GetWorkerQueue(ctx context.Context, workerID string) (*QueueStatusResponse, error) {
	var raw json.RawMessage
	apiPath := fmt.Sprintf("/api/v1/workers/%s/queue", url.PathEscape(workerID))
	if err := c.doJSON(ctx, http.MethodGet, apiPath, nil, &raw); err != nil {
		return nil, err
	}
	var resp QueueStatusResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		return nil, fmt.Errorf("decode queue status response: %w", err)
	}
	if resp.WorkerID == "" {
		resp.WorkerID = workerID
	}
	resp.Queue = normalizeQueuedPrompts(raw, resp.Queue)
	if len(resp.Queue) == 0 && len(resp.Pending) > 0 {
		resp.Queue = resp.Pending
	}
	if len(resp.Pending) == 0 && len(resp.Queue) > 0 {
		resp.Pending = resp.Queue
	}
	if resp.ActivePrompt == nil {
		var camel struct {
			ActiveTurn   bool `json:"activeTurn"`
			ActivePrompt *struct {
				Prompt     string  `json:"prompt"`
				Preview    string  `json:"preview"`
				StartedAt  string  `json:"startedAt"`
				ElapsedSec float64 `json:"elapsedSec"`
			} `json:"activePrompt"`
		}
		if json.Unmarshal(raw, &camel) == nil {
			if camel.ActiveTurn {
				resp.ActiveTurn = true
			}
			if camel.ActivePrompt != nil {
				resp.ActivePrompt = &ActivePromptInfo{
					Prompt:     camel.ActivePrompt.Prompt,
					Preview:    camel.ActivePrompt.Preview,
					StartedAt:  camel.ActivePrompt.StartedAt,
					ElapsedSec: camel.ActivePrompt.ElapsedSec,
				}
			}
		}
	}
	return &resp, nil
}

func (c *Client) ClearWorkerQueue(ctx context.Context, workerID string) (*QueueClearResponse, error) {
	var resp QueueClearResponse
	apiPath := fmt.Sprintf("/api/v1/workers/%s/queue", url.PathEscape(workerID))
	if err := c.doJSON(ctx, http.MethodDelete, apiPath, nil, &resp); err != nil {
		return nil, err
	}
	if resp.WorkerID == "" {
		resp.WorkerID = workerID
	}
	return &resp, nil
}

func normalizeQueuedPrompts(raw json.RawMessage, existing []QueuedPrompt) []QueuedPrompt {
	var parsed struct {
		Queue []struct {
			ID            string `json:"id"`
			Prompt        string `json:"prompt"`
			Model         string `json:"model"`
			Effort        string `json:"effort"`
			QueuedAt      string `json:"queuedAt"`
			QueuedAtSnake string `json:"queued_at"`
		} `json:"queue"`
	}
	if json.Unmarshal(raw, &parsed) != nil || len(parsed.Queue) == 0 {
		return existing
	}
	out := make([]QueuedPrompt, 0, len(parsed.Queue))
	for _, it := range parsed.Queue {
		qa := it.QueuedAtSnake
		if qa == "" {
			qa = it.QueuedAt
		}
		out = append(out, QueuedPrompt{
			ID:       it.ID,
			Prompt:   it.Prompt,
			Model:    it.Model,
			Effort:   it.Effort,
			QueuedAt: qa,
		})
	}
	return out
}

type UnpushedCommit struct {
	Hash      string `json:"hash"`
	ShortHash string `json:"short_hash"`
	Subject   string `json:"subject"`
}

type UnpushedCommitsDetails struct {
	WorkerID              string           `json:"worker_id,omitempty"`
	Branch                string           `json:"branch,omitempty"`
	Count                 int              `json:"count"`
	UncommittedFilesCount int              `json:"uncommitted_files_count,omitempty"`
	Commits               []UnpushedCommit `json:"commits,omitempty"`
}

type UnpushedCommitsError struct {
	Code    string                 `json:"error"`
	Message string                 `json:"message"`
	Details UnpushedCommitsDetails `json:"details"`
}

func (e *UnpushedCommitsError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("worker %s has %d unpushed commit(s)", e.Details.WorkerID, e.Details.Count)
}

type DestroyWorkerResult struct {
	Status           string   `json:"status"`
	WorkerID         string   `json:"worker_id"`
	Provider         string   `json:"provider,omitempty"`
	Deleted          bool     `json:"deleted,omitempty"`
	Force            bool     `json:"force,omitempty"`
	CleanupVerified  bool     `json:"cleanup_verified,omitempty"`
	InstanceState    string   `json:"instance_state,omitempty"`
	CheckedVolumeIDs []string `json:"checked_volume_ids,omitempty"`
	DeletedVolumeIDs []string `json:"deleted_volume_ids,omitempty"`
}

func (c *Client) DeleteWorker(ctx context.Context, workerID string, force bool) (*DestroyWorkerResult, error) {
	suffix := ""
	if force {
		suffix = "?force=true"
	}
	apiPath := fmt.Sprintf("/api/v1/workers/%s%s", url.PathEscape(workerID), suffix)
	var raw json.RawMessage
	err := c.doJSON(ctx, http.MethodDelete, apiPath, nil, &raw)
	if isHTTPStatus(err, http.StatusNotFound) {
		legacyPath := fmt.Sprintf("/v1/workers/%s%s", url.PathEscape(workerID), suffix)
		err = c.doJSON(ctx, http.MethodDelete, legacyPath, nil, &raw)
	}
	if err != nil {
		var se *httpStatusError
		if errors.As(err, &se) && se.StatusCode == http.StatusConflict {
			var parsed UnpushedCommitsError
			if uerr := json.Unmarshal([]byte(se.Body), &parsed); uerr == nil && parsed.Code == "unpushed_commits_present" {
				if parsed.Details.WorkerID == "" {
					parsed.Details.WorkerID = workerID
				}
				return nil, &parsed
			}
		}
		return nil, err
	}
	res := DestroyWorkerResult{
		Status:   "deleted",
		WorkerID: workerID,
		Deleted:  true,
		Force:    force,
	}
	if len(raw) > 0 && string(raw) != "null" {
		_ = json.Unmarshal(raw, &res)
		if res.WorkerID == "" {
			res.WorkerID = workerID
		}
		if res.Status == "" {
			res.Status = "deleted"
		}
		res.Deleted = true
	}
	return &res, nil
}

func (c *Client) ListWorkerArtifacts(ctx context.Context, workerID string) (*ListArtifactsResponse, error) {
	var resp ListArtifactsResponse
	apiPath := fmt.Sprintf("/api/v1/workers/%s/artifacts", url.PathEscape(workerID))
	if err := c.doJSON(ctx, http.MethodGet, apiPath, nil, &resp); err != nil {
		return nil, err
	}
	if resp.WorkerID == "" {
		resp.WorkerID = workerID
	}
	return &resp, nil
}

func (c *Client) PresignWorkerArtifact(ctx context.Context, workerID string, req PresignArtifactRequest) (*PresignArtifactResponse, error) {
	var resp PresignArtifactResponse
	apiPath := fmt.Sprintf("/api/v1/workers/%s/artifacts/presign", url.PathEscape(workerID))
	if err := c.doJSON(ctx, http.MethodPost, apiPath, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) UploadToPresignedURL(ctx context.Context, uploadURL, contentType string, body io.Reader, contentLength int64) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, uploadURL, body)
	if err != nil {
		return fmt.Errorf("build presigned upload request: %w", err)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if contentLength >= 0 {
		req.ContentLength = contentLength
	}
	httpClient := c.httpClientWithMinTimeout(5 * time.Minute)
	resp, err := httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("upload artifact to presigned URL: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return fmt.Errorf("presigned upload returned %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return nil
}

func (c *Client) PullWorkerArtifact(ctx context.Context, workerID string, req PullArtifactRequest) (*PullArtifactResponse, error) {
	var resp PullArtifactResponse
	apiPath := fmt.Sprintf("/api/v1/workers/%s/artifacts/pull", url.PathEscape(workerID))
	longClient := c.httpClientWithMinTimeout(5 * time.Minute)
	if err := c.doJSONWithClient(ctx, longClient, http.MethodPost, apiPath, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) PullWorkerArtifactsDir(ctx context.Context, workerID string, req PullArtifactsDirRequest) (*PullArtifactsDirResponse, error) {
	var resp PullArtifactsDirResponse
	apiPath := fmt.Sprintf("/api/v1/workers/%s/artifacts/pull-dir", url.PathEscape(workerID))
	longClient := c.httpClientWithMinTimeout(5 * time.Minute)
	if err := c.doJSONWithClient(ctx, longClient, http.MethodPost, apiPath, req, &resp); err != nil {
		return nil, err
	}
	if resp.WorkerID == "" {
		resp.WorkerID = workerID
	}
	if resp.Dir == "" {
		resp.Dir = req.Dir
	}
	return &resp, nil
}

func (c *Client) GetDCVTicket(ctx context.Context, workerID string, ttlMinutes int) (*DCVStreamTicket, error) {
	var ticket DCVStreamTicket
	path := fmt.Sprintf("/v1/workers/%s/dcv?ttl_minutes=%d", url.PathEscape(workerID), ttlMinutes)
	if err := c.doJSON(ctx, http.MethodPost, path, nil, &ticket); err != nil {
		return nil, err
	}
	return &ticket, nil
}

func (c *Client) RequestDesktopSession(ctx context.Context, workerID string) (*DesktopSession, error) {
	var raw struct {
		WorkerID  string `json:"worker_id"`
		MachineID string `json:"machine_id"`
		Machine   string `json:"machineId"`
		URL       string `json:"url"`
		DCVURL    string `json:"dcv_url"`
		Username  string `json:"username"`
		Password  string `json:"password"`
		ExpiresAt string `json:"expires_at"`
		Expires   string `json:"expiresAt"`
		Protocol  string `json:"protocol"`
	}
	apiPath := fmt.Sprintf("/api/v1/workers/%s/desktop-session", url.PathEscape(workerID))
	if err := c.doJSON(ctx, http.MethodPost, apiPath, map[string]any{}, &raw); err != nil {
		return nil, err
	}
	firstStr := func(vals ...string) string {
		for _, v := range vals {
			if strings.TrimSpace(v) != "" {
				return strings.TrimSpace(v)
			}
		}
		return ""
	}
	sess := &DesktopSession{
		WorkerID:  firstStr(raw.WorkerID, workerID),
		MachineID: firstStr(raw.MachineID, raw.Machine),
		URL:       firstStr(raw.URL, raw.DCVURL),
		Username:  raw.Username,
		Password:  raw.Password,
		ExpiresAt: firstStr(raw.ExpiresAt, raw.Expires),
		Protocol:  raw.Protocol,
	}
	if sess.URL == "" {
		return nil, errors.New("desktop session response missing url")
	}
	return sess, nil
}

func (c *Client) ListCheckpoints(ctx context.Context) ([]Checkpoint, error) {
	return c.ListCheckpointsByProject(ctx, "")
}

func (c *Client) ListCheckpointsByProject(ctx context.Context, projectID string) ([]Checkpoint, error) {
	query := ""
	if projectID != "" {
		query = "?project_id=" + url.QueryEscape(projectID)
	}
	var raw json.RawMessage
	err := c.doJSON(ctx, http.MethodGet, "/api/v1/checkpoints"+query, nil, &raw)
	if isHTTPStatus(err, http.StatusNotFound) {
		err = c.doJSON(ctx, http.MethodGet, "/v1/checkpoints"+query, nil, &raw)
	}
	if err != nil {
		return nil, err
	}
	var checkpoints []Checkpoint
	if err := json.Unmarshal(raw, &checkpoints); err == nil {
		return checkpoints, nil
	}
	var wrapper struct {
		Checkpoints []Checkpoint `json:"checkpoints"`
	}
	if err := json.Unmarshal(raw, &wrapper); err != nil {
		return nil, fmt.Errorf("decode checkpoints response: %w", err)
	}
	return wrapper.Checkpoints, nil
}

func (c *Client) ExportCheckpoint(ctx context.Context, checkpointID string, req ExportCheckpointRequest) (*ExportCheckpointResult, error) {
	var result ExportCheckpointResult
	apiPath := fmt.Sprintf("/api/v1/checkpoints/%s/export", url.PathEscape(checkpointID))
	err := c.doJSON(ctx, http.MethodPost, apiPath, req, &result)
	if isHTTPStatus(err, http.StatusNotFound) {
		legacyPath := fmt.Sprintf("/v1/checkpoints/%s/export", url.PathEscape(checkpointID))
		err = c.doJSON(ctx, http.MethodPost, legacyPath, req, &result)
	}
	if err != nil {
		return nil, err
	}
	return &result, nil
}

func (c *Client) GetTenant(ctx context.Context) (*TenantProfile, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/tenant", nil, &raw); err != nil {
		return nil, err
	}
	return decodeTenantProfile(raw)
}

func (c *Client) GetMe(ctx context.Context) (*MeResponse, error) {
	var me MeResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/me", nil, &me); err != nil {
		return nil, err
	}
	return &me, nil
}

func (c *Client) BootstrapWorkspace(ctx context.Context, req BootstrapWorkspaceRequest) (*TenantProfile, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/tenant/bootstrap", req, &raw); err != nil {
		return nil, err
	}
	return decodeTenantProfile(raw)
}

func (c *Client) GetBudget(ctx context.Context) (*BudgetSummary, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/budget", nil, &raw); err != nil {
		return nil, err
	}
	var wrapper struct {
		Budget *BudgetSummary `json:"budget"`
	}
	if err := json.Unmarshal(raw, &wrapper); err == nil && wrapper.Budget != nil {
		return wrapper.Budget, nil
	}
	var b BudgetSummary
	if err := json.Unmarshal(raw, &b); err != nil {
		return nil, fmt.Errorf("decode budget summary: %w", err)
	}
	return &b, nil
}

func decodeTenantProfile(raw json.RawMessage) (*TenantProfile, error) {
	var wrapper struct {
		Tenant *TenantProfile `json:"tenant"`
	}
	if err := json.Unmarshal(raw, &wrapper); err == nil && wrapper.Tenant != nil {
		wrapper.Tenant.normalize()
		return wrapper.Tenant, nil
	}
	var profile TenantProfile
	if err := json.Unmarshal(raw, &profile); err != nil {
		return nil, fmt.Errorf("decode tenant profile: %w", err)
	}
	profile.normalize()
	return &profile, nil
}

func (c *Client) CreateTenantInvite(ctx context.Context, req CreateInviteRequest) (*TenantInvite, error) {
	if req.TTLHours == 0 && req.ExpiresInHours > 0 {
		req.TTLHours = req.ExpiresInHours
	}
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/tenant/invites", req, &raw); err != nil {
		return nil, err
	}
	var wrapper struct {
		Invite *TenantInvite `json:"invite"`
	}
	if err := json.Unmarshal(raw, &wrapper); err == nil && wrapper.Invite != nil {
		inv := wrapper.Invite
		if inv.Code == "" && inv.InviteCode != "" {
			inv.Code = inv.InviteCode
		}
		return inv, nil
	}
	var inv TenantInvite
	if err := json.Unmarshal(raw, &inv); err != nil {
		return nil, fmt.Errorf("decode invite response: %w", err)
	}
	if inv.Code == "" && inv.InviteCode != "" {
		inv.Code = inv.InviteCode
	}
	return &inv, nil
}

func (c *Client) RedeemInvite(ctx context.Context, req RedeemInviteRequest) (*RedeemInviteResponse, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/invites/redeem", req, &raw); err != nil {
		return nil, err
	}
	var res RedeemInviteResponse
	if err := json.Unmarshal(raw, &res); err != nil {
		return nil, fmt.Errorf("decode redeem invite response: %w", err)
	}
	if res.TenantID == "" {
		var nested struct {
			Tenant *TenantProfile `json:"tenant"`
		}
		if err := json.Unmarshal(raw, &nested); err == nil && nested.Tenant != nil {
			res.TenantID = nested.Tenant.TenantID
		}
	}
	return &res, nil
}

func (c *Client) ListBYOK(ctx context.Context) ([]BYOKProviderStatus, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/tenant/byok", nil, &raw); err != nil {
		return nil, err
	}
	var list []BYOKProviderStatus
	if err := json.Unmarshal(raw, &list); err == nil {
		return list, nil
	}
	var wrapper struct {
		Providers []BYOKProviderStatus `json:"providers"`
		Items     []BYOKProviderStatus `json:"items"`
	}
	if err := json.Unmarshal(raw, &wrapper); err != nil {
		return nil, fmt.Errorf("decode BYOK list response: %w", err)
	}
	if len(wrapper.Providers) > 0 {
		return wrapper.Providers, nil
	}
	return wrapper.Items, nil
}

func (c *Client) SetBYOK(ctx context.Context, provider, apiKey string) (*BYOKProviderStatus, error) {
	var raw json.RawMessage
	path := fmt.Sprintf("/api/v1/tenant/byok/%s", url.PathEscape(provider))
	if err := c.doJSON(ctx, http.MethodPut, path, SetBYOKRequest{APIKey: apiKey}, &raw); err != nil {
		return nil, err
	}
	// Handle both wrapped `{ "provider": { "provider": "anthropic", ... } }` and flat `{ "provider": "anthropic", ... }`
	var wrapped struct {
		Provider *BYOKProviderStatus `json:"provider"`
	}
	if err := json.Unmarshal(raw, &wrapped); err == nil && wrapped.Provider != nil && wrapped.Provider.Provider != "" {
		return wrapped.Provider, nil
	}
	var status BYOKProviderStatus
	if err := json.Unmarshal(raw, &status); err != nil {
		return nil, fmt.Errorf("decode BYOK status response: %w", err)
	}
	return &status, nil
}

func (c *Client) DeleteBYOK(ctx context.Context, provider string) error {
	path := fmt.Sprintf("/api/v1/tenant/byok/%s", url.PathEscape(provider))
	return c.doJSON(ctx, http.MethodDelete, path, nil, nil)
}

func (c *Client) ListCredentials(ctx context.Context, provider string) ([]CredentialProfileMetadata, error) {
	path := "/api/v1/tenant/credentials"
	if provider != "" {
		path += "?provider=" + url.QueryEscape(provider)
	}
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &raw); err != nil {
		return nil, err
	}
	var list []CredentialProfileMetadata
	if err := json.Unmarshal(raw, &list); err == nil {
		return list, nil
	}
	var wrapper struct {
		Credentials []CredentialProfileMetadata `json:"credentials"`
		Items       []CredentialProfileMetadata `json:"items"`
	}
	if err := json.Unmarshal(raw, &wrapper); err != nil {
		return nil, fmt.Errorf("decode credentials list: %w", err)
	}
	if len(wrapper.Credentials) > 0 {
		return wrapper.Credentials, nil
	}
	return wrapper.Items, nil
}

func (c *Client) CreateCredential(ctx context.Context, req CreateCredentialRequest) (*CredentialProfileMetadata, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/tenant/credentials", req, &raw); err != nil {
		return nil, err
	}
	var wrapper struct {
		Credential *CredentialProfileMetadata `json:"credential"`
	}
	if err := json.Unmarshal(raw, &wrapper); err == nil && wrapper.Credential != nil {
		return wrapper.Credential, nil
	}
	var meta CredentialProfileMetadata
	if err := json.Unmarshal(raw, &meta); err != nil {
		return nil, fmt.Errorf("decode created credential: %w", err)
	}
	return &meta, nil
}

func (c *Client) UpdateCredential(ctx context.Context, credentialID string, req UpdateCredentialRequest) (*CredentialProfileMetadata, error) {
	var raw json.RawMessage
	path := fmt.Sprintf("/api/v1/tenant/credentials/%s", url.PathEscape(credentialID))
	if err := c.doJSON(ctx, http.MethodPatch, path, req, &raw); err != nil {
		return nil, err
	}
	var wrapper struct {
		Credential *CredentialProfileMetadata `json:"credential"`
	}
	if err := json.Unmarshal(raw, &wrapper); err == nil && wrapper.Credential != nil {
		return wrapper.Credential, nil
	}
	var meta CredentialProfileMetadata
	if err := json.Unmarshal(raw, &meta); err != nil {
		return nil, fmt.Errorf("decode updated credential: %w", err)
	}
	return &meta, nil
}

func (c *Client) DeleteCredential(ctx context.Context, credentialID string) error {
	path := fmt.Sprintf("/api/v1/tenant/credentials/%s", url.PathEscape(credentialID))
	return c.doJSON(ctx, http.MethodDelete, path, nil, nil)
}

func (c *Client) ListProjects(ctx context.Context) ([]Project, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/projects", nil, &raw); err != nil {
		return nil, err
	}
	var projects []Project
	if err := json.Unmarshal(raw, &projects); err == nil {
		return projects, nil
	}
	var wrapper struct {
		Projects []Project `json:"projects"`
	}
	if err := json.Unmarshal(raw, &wrapper); err != nil {
		return nil, fmt.Errorf("decode projects list: %w", err)
	}
	return wrapper.Projects, nil
}

func (c *Client) CreateProject(ctx context.Context, req CreateProjectRequest) (*Project, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodPost, "/api/v1/projects", req, &raw); err != nil {
		return nil, err
	}
	var wrapper struct {
		Project *Project `json:"project"`
	}
	if err := json.Unmarshal(raw, &wrapper); err == nil && wrapper.Project != nil {
		return wrapper.Project, nil
	}
	var project Project
	if err := json.Unmarshal(raw, &project); err != nil {
		return nil, fmt.Errorf("decode created project: %w", err)
	}
	return &project, nil
}

func (c *Client) UpdateProject(ctx context.Context, projectID string, req UpdateProjectRequest) (*Project, error) {
	var raw json.RawMessage
	path := fmt.Sprintf("/api/v1/projects/%s", url.PathEscape(projectID))
	if err := c.doJSON(ctx, http.MethodPatch, path, req, &raw); err != nil {
		return nil, err
	}
	var wrapper struct {
		Project *Project `json:"project"`
	}
	if err := json.Unmarshal(raw, &wrapper); err == nil && wrapper.Project != nil {
		return wrapper.Project, nil
	}
	var project Project
	if err := json.Unmarshal(raw, &project); err != nil {
		return nil, fmt.Errorf("decode updated project: %w", err)
	}
	return &project, nil
}

func (c *Client) AddProjectRepo(ctx context.Context, projectID string, req AddProjectRepoRequest) (*ProjectRepoMount, error) {
	var raw json.RawMessage
	path := fmt.Sprintf("/api/v1/projects/%s/repos", url.PathEscape(projectID))
	if err := c.doJSON(ctx, http.MethodPost, path, req, &raw); err != nil {
		return nil, err
	}
	var wrapper struct {
		Repo    *ProjectRepoMount `json:"repo"`
		Project *Project          `json:"project"`
	}
	if err := json.Unmarshal(raw, &wrapper); err == nil {
		if wrapper.Repo != nil {
			return wrapper.Repo, nil
		}
		if wrapper.Project != nil {
			for i := range wrapper.Project.Repos {
				if wrapper.Project.Repos[i].Alias == req.Alias {
					return &wrapper.Project.Repos[i], nil
				}
			}
		}
	}
	var repo ProjectRepoMount
	if err := json.Unmarshal(raw, &repo); err != nil {
		return nil, fmt.Errorf("decode attached repo: %w", err)
	}
	return &repo, nil
}

func (c *Client) GetGitHubStatus(ctx context.Context) (*GitHubConnectionStatus, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/tenant/github/status", nil, &raw); err != nil {
		return nil, err
	}
	var wrapper struct {
		Status *GitHubConnectionStatus `json:"status"`
	}
	if err := json.Unmarshal(raw, &wrapper); err == nil && wrapper.Status != nil {
		return wrapper.Status, nil
	}
	var status GitHubConnectionStatus
	if err := json.Unmarshal(raw, &status); err != nil {
		return nil, fmt.Errorf("decode github status: %w", err)
	}
	return &status, nil
}

func (c *Client) ListGitHubRepos(ctx context.Context) ([]GitHubAccessibleRepo, error) {
	var raw json.RawMessage
	if err := c.doJSON(ctx, http.MethodGet, "/api/v1/tenant/github/repos", nil, &raw); err != nil {
		return nil, err
	}
	var list []GitHubAccessibleRepo
	if err := json.Unmarshal(raw, &list); err == nil {
		return list, nil
	}
	var wrapper struct {
		Repos        []GitHubAccessibleRepo `json:"repos"`
		Repositories []GitHubAccessibleRepo `json:"repositories"`
	}
	if err := json.Unmarshal(raw, &wrapper); err != nil {
		return nil, fmt.Errorf("decode github repos: %w", err)
	}
	if len(wrapper.Repos) > 0 {
		return wrapper.Repos, nil
	}
	return wrapper.Repositories, nil
}

func (c *Client) SetGitHubPAT(ctx context.Context, token string) (*SetGitHubPATResponse, error) {
	var res SetGitHubPATResponse
	if err := c.doJSON(ctx, http.MethodPut, "/api/v1/tenant/github/pat", SetGitHubPATRequest{Token: token}, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (c *Client) DeleteGitHubPAT(ctx context.Context) error {
	return c.doJSON(ctx, http.MethodDelete, "/api/v1/tenant/github/pat", nil, nil)
}

func (c *Client) GetWorkerTTL(ctx context.Context, workerID string) (*WorkerTTLResponse, error) {
	path := fmt.Sprintf("/api/v1/workers/%s/ttl", url.PathEscape(workerID))
	var resp WorkerTTLResponse
	if err := c.doJSON(ctx, http.MethodGet, path, nil, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *Client) ExtendWorkerTTL(ctx context.Context, workerID string, req ExtendWorkerTTLRequest) (*ExtendWorkerTTLResponse, error) {
	path := fmt.Sprintf("/api/v1/workers/%s/extend", url.PathEscape(workerID))
	var resp ExtendWorkerTTLResponse
	if err := c.doJSON(ctx, http.MethodPost, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

type GitCredentialRequest struct {
	RepoURL   string `json:"repo_url,omitempty"`
	Host      string `json:"host,omitempty"`
	Operation string `json:"operation"`
}

type GitCredentialResponse struct {
	Username     string `json:"username"`
	Token        string `json:"token"`
	ExpiresInSec int    `json:"expires_in_sec,omitempty"`
}

func (c *Client) RequestWorkerGitCredential(ctx context.Context, workerID string, req GitCredentialRequest) (*GitCredentialResponse, error) {
	path := fmt.Sprintf("/api/v1/workers/%s/git-credential", url.PathEscape(workerID))
	var resp GitCredentialResponse
	if err := c.doJSON(ctx, http.MethodPost, path, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}
