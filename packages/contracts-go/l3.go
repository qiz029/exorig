package contracts

import (
	"encoding/json"
	"fmt"
	"time"
)

type AgentAdapterKind string

const (
	AgentAdapterClaudeCode  AgentAdapterKind = "claude-code"
	AgentAdapterCodex       AgentAdapterKind = "codex"
	AgentAdapterAntigravity AgentAdapterKind = "antigravity"
	AgentAdapterCustom      AgentAdapterKind = "custom"
)

type WorkerState string

const (
	WorkerStateIdle             WorkerState = "idle"
	WorkerStateProvisioning     WorkerState = "provisioning"
	WorkerStateRestoring        WorkerState = "restoring"
	WorkerStateRunning          WorkerState = "running"
	WorkerStateAwaitingApproval WorkerState = "awaiting_approval"
	WorkerStateSnapshotting     WorkerState = "snapshotting"
	WorkerStateStopped          WorkerState = "stopped"
	WorkerStateFailed           WorkerState = "failed"
)

type SnapshotTrigger string

const (
	SnapshotTriggerPromptComplete   SnapshotTrigger = "prompt_complete"
	SnapshotTriggerIdleStop         SnapshotTrigger = "idle_stop"
	SnapshotTriggerSpotInterruption SnapshotTrigger = "spot_interruption"
	SnapshotTriggerBudgetHardStop   SnapshotTrigger = "budget_hard_stop"
	SnapshotTriggerManual           SnapshotTrigger = "manual"
)

func validateAgentAdapter(a AgentAdapterKind) error {
	switch a {
	case AgentAdapterClaudeCode, AgentAdapterCodex, AgentAdapterAntigravity, AgentAdapterCustom:
		return nil
	default:
		return fmt.Errorf("invalid adapter %q", a)
	}
}

type WorkerRecord struct {
	SchemaVersion     string           `json:"schema_version"`
	WorkerID          string           `json:"worker_id"`
	TenantID          string           `json:"tenant_id"`
	Name              string           `json:"name"`
	Role              string           `json:"role,omitempty"`
	Adapter           AgentAdapterKind `json:"adapter"`
	State             WorkerState      `json:"state"`
	MachineID         string                `json:"machine_id,omitempty"`
	ActualProvider    ActualMachineProvider `json:"actual_provider,omitempty"`
	RoutingReason     string                `json:"routing_reason,omitempty"`
	ACPSessionID      string                `json:"acp_session_id,omitempty"`
	LatestSnapshotSeq int              `json:"latest_snapshot_seq"`
	LatestSnapshotURI string           `json:"latest_snapshot_uri,omitempty"`
	RepoID            string           `json:"repo_id,omitempty"`
	ProjectID         string           `json:"project_id,omitempty"`
	CredentialID      string           `json:"credential_id,omitempty"`
	CredentialLabel   string           `json:"credential_label,omitempty"`
	Branch            string           `json:"branch,omitempty"`
	CreatedAt         time.Time        `json:"created_at"`
	UpdatedAt         time.Time        `json:"updated_at"`
}

func (w WorkerRecord) Validate() error {
	if err := validateSchemaVersion(w.SchemaVersion); err != nil {
		return err
	}
	if err := validateIdentifier("worker_id", w.WorkerID); err != nil {
		return err
	}
	if err := validateTenantID(w.TenantID); err != nil {
		return err
	}
	if err := validateNonEmpty("name", w.Name); err != nil {
		return err
	}
	if err := validateAgentAdapter(w.Adapter); err != nil {
		return err
	}
	switch w.State {
	case WorkerStateIdle, WorkerStateProvisioning, WorkerStateRestoring,
		WorkerStateRunning, WorkerStateAwaitingApproval, WorkerStateSnapshotting,
		WorkerStateStopped, WorkerStateFailed:
	default:
		return fmt.Errorf("invalid worker state %q", w.State)
	}
	if w.LatestSnapshotSeq < 0 {
		return fmt.Errorf("latest_snapshot_seq must be >= 0")
	}
	if w.LatestSnapshotURI != "" {
		if err := validateS3URI("latest_snapshot_uri", w.LatestSnapshotURI); err != nil {
			return err
		}
	}
	if w.CredentialID != "" {
		if err := validateIdentifier("credential_id", w.CredentialID); err != nil {
			return err
		}
	}
	if w.ActualProvider != "" {
		if err := validateActualMachineProvider(w.ActualProvider); err != nil {
			return err
		}
	}
	if len(w.RoutingReason) > 256 {
		return fmt.Errorf("routing_reason exceeds max length 256")
	}
	if err := validateTimestamp("created_at", w.CreatedAt); err != nil {
		return err
	}
	return validateTimestamp("updated_at", w.UpdatedAt)
}

type HandoffDocument struct {
	SchemaVersion     string           `json:"schema_version"`
	WorkerID          string           `json:"worker_id"`
	TenantID          string           `json:"tenant_id"`
	SourceAdapter     AgentAdapterKind `json:"source_adapter"`
	TaskID            string           `json:"task_id"`
	Objective         string           `json:"objective"`
	WorkspaceRepoID   string           `json:"workspace_repo_id"`
	WorkspaceBranch   string           `json:"workspace_branch"`
	WorkspaceRevision string           `json:"workspace_revision"`
	ActiveLeaseIDs    []string         `json:"active_lease_ids"`
	CompletedSteps    []string         `json:"completed_steps"`
	PendingSteps      []string         `json:"pending_steps"`
	Notes             string           `json:"notes,omitempty"`
	ArtifactURIs      []string         `json:"artifact_uris"`
	CreatedAt         time.Time        `json:"created_at"`
}

func (h HandoffDocument) Validate() error {
	if err := validateSchemaVersion(h.SchemaVersion); err != nil {
		return err
	}
	if err := validateIdentifier("worker_id", h.WorkerID); err != nil {
		return err
	}
	if err := validateTenantID(h.TenantID); err != nil {
		return err
	}
	if err := validateAgentAdapter(h.SourceAdapter); err != nil {
		return err
	}
	if err := validateIdentifier("task_id", h.TaskID); err != nil {
		return err
	}
	if err := validateNonEmpty("objective", h.Objective); err != nil {
		return err
	}
	if err := validateIdentifier("workspace_repo_id", h.WorkspaceRepoID); err != nil {
		return err
	}
	if err := validateNonEmpty("workspace_branch", h.WorkspaceBranch); err != nil {
		return err
	}
	if err := validateNonEmpty("workspace_revision", h.WorkspaceRevision); err != nil {
		return err
	}
	return validateTimestamp("created_at", h.CreatedAt)
}

type WorkerStateSnapshotManifest struct {
	SchemaVersion       string           `json:"schema_version"`
	SnapshotID          string           `json:"snapshot_id"`
	TenantID            string           `json:"tenant_id"`
	WorkerID            string           `json:"worker_id"`
	Seq                 int              `json:"seq"`
	Adapter             AgentAdapterKind `json:"adapter"`
	ACPSessionID        string           `json:"acp_session_id,omitempty"`
	SupportsSessionLoad bool             `json:"supports_session_load"`
	Trigger             SnapshotTrigger  `json:"trigger"`
	NativeArchiveURI    string           `json:"native_archive_uri"`
	NativeArchiveSHA256 string           `json:"native_archive_sha256,omitempty"`
	NativeArchiveBytes  int64            `json:"native_archive_bytes,omitempty"`
	HandoffDocURI       string           `json:"handoff_doc_uri,omitempty"`
	HandoffDoc          HandoffDocument  `json:"handoff_doc"`
	CreatedAt           time.Time        `json:"created_at"`
}

func (m WorkerStateSnapshotManifest) Validate() error {
	if err := validateSchemaVersion(m.SchemaVersion); err != nil {
		return err
	}
	if err := validateIdentifier("snapshot_id", m.SnapshotID); err != nil {
		return err
	}
	if err := validateTenantID(m.TenantID); err != nil {
		return err
	}
	if err := validateIdentifier("worker_id", m.WorkerID); err != nil {
		return err
	}
	if m.Seq < 1 {
		return fmt.Errorf("seq must be >= 1")
	}
	if err := validateAgentAdapter(m.Adapter); err != nil {
		return err
	}
	switch m.Trigger {
	case SnapshotTriggerPromptComplete, SnapshotTriggerIdleStop,
		SnapshotTriggerSpotInterruption, SnapshotTriggerBudgetHardStop, SnapshotTriggerManual:
	default:
		return fmt.Errorf("invalid trigger %q", m.Trigger)
	}
	if err := validateS3URI("native_archive_uri", m.NativeArchiveURI); err != nil {
		return err
	}
	if m.NativeArchiveSHA256 != "" && !sha256HexRegexp.MatchString(m.NativeArchiveSHA256) {
		return fmt.Errorf("invalid native_archive_sha256")
	}
	if m.HandoffDocURI != "" {
		if err := validateS3URI("handoff_doc_uri", m.HandoffDocURI); err != nil {
			return err
		}
	}
	if err := m.HandoffDoc.Validate(); err != nil {
		return fmt.Errorf("handoff_doc: %w", err)
	}
	return validateTimestamp("created_at", m.CreatedAt)
}

// ---- ACP JSON-RPC 2.0 Core Messages ----

const JSONRPCVersion = "2.0"

const (
	ACPMethodInitialize               = "initialize"
	ACPMethodSessionNew               = "session/new"
	ACPMethodSessionLoad              = "session/load"
	ACPMethodSessionPrompt            = "session/prompt"
	ACPMethodSessionUpdate            = "session/update"
	ACPMethodSessionRequestPermission = "session/request_permission"
)

type JSONRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

type JSONRPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type JSONRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *JSONRPCError   `json:"error,omitempty"`
}

type ACPClientInfo struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

type ACPAgentInfo struct {
	Name    string           `json:"name"`
	Version string           `json:"version"`
	Adapter AgentAdapterKind `json:"adapter,omitempty"`
}

type ACPAgentCapabilities struct {
	LoadSession bool `json:"loadSession"`
}

type ACPMCPServerConfig struct {
	Name    string            `json:"name"`
	Command string            `json:"command"`
	Args    []string          `json:"args,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
}

type ACPInitializeParams struct {
	ProtocolVersion    int            `json:"protocolVersion"`
	ClientInfo         ACPClientInfo  `json:"clientInfo"`
	ClientCapabilities map[string]any `json:"clientCapabilities,omitempty"`
}

type ACPInitializeRequest struct {
	JSONRPC string              `json:"jsonrpc"`
	ID      any                 `json:"id"`
	Method  string              `json:"method"`
	Params  ACPInitializeParams `json:"params"`
}

type ACPInitializeResult struct {
	ProtocolVersion   int                  `json:"protocolVersion"`
	AgentInfo         ACPAgentInfo         `json:"agentInfo"`
	AgentCapabilities ACPAgentCapabilities `json:"agentCapabilities"`
}

type ACPSessionNewParams struct {
	Cwd             string               `json:"cwd"`
	MCPServers      []ACPMCPServerConfig `json:"mcpServers,omitempty"`
	HandoffDocument *HandoffDocument     `json:"handoffDocument,omitempty"`
}

type ACPSessionNewRequest struct {
	JSONRPC string              `json:"jsonrpc"`
	ID      any                 `json:"id"`
	Method  string              `json:"method"`
	Params  ACPSessionNewParams `json:"params"`
}

type ACPSessionNewResult struct {
	SessionID string `json:"sessionId"`
}

type ACPSessionLoadParams struct {
	SessionID  string               `json:"sessionId"`
	Cwd        string               `json:"cwd"`
	MCPServers []ACPMCPServerConfig `json:"mcpServers,omitempty"`
}

type ACPSessionLoadRequest struct {
	JSONRPC string               `json:"jsonrpc"`
	ID      any                  `json:"id"`
	Method  string               `json:"method"`
	Params  ACPSessionLoadParams `json:"params"`
}

type ACPSessionLoadResult struct {
	SessionID string `json:"sessionId"`
	Loaded    bool   `json:"loaded"`
}

type ACPContentBlock struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	Data     string `json:"data,omitempty"`
	URI      string `json:"uri,omitempty"`
}

type ACPSessionPromptParams struct {
	SessionID string            `json:"sessionId"`
	Prompt    []ACPContentBlock `json:"prompt"`
}

type ACPSessionPromptRequest struct {
	JSONRPC string                 `json:"jsonrpc"`
	ID      any                    `json:"id"`
	Method  string                 `json:"method"`
	Params  ACPSessionPromptParams `json:"params"`
}

type ACPSessionPromptResult struct {
	StopReason string `json:"stopReason"`
}

type ACPPlanEntry struct {
	Content  string `json:"content"`
	Priority string `json:"priority,omitempty"`
	Status   string `json:"status"`
}

type ACPSessionUpdatePayload struct {
	SessionUpdate string           `json:"sessionUpdate"`
	Content       *ACPContentBlock `json:"content,omitempty"`
	Entries       []ACPPlanEntry   `json:"entries,omitempty"`
	ToolCallID    string           `json:"toolCallId,omitempty"`
	Title         string           `json:"title,omitempty"`
	Status        string           `json:"status,omitempty"`
	RawInput      any              `json:"rawInput,omitempty"`
	RawOutput     any              `json:"rawOutput,omitempty"`
	Diff          string           `json:"diff,omitempty"`
}

type ACPSessionUpdateParams struct {
	SessionID string                  `json:"sessionId"`
	Update    ACPSessionUpdatePayload `json:"update"`
}

type ACPSessionUpdateNotification struct {
	JSONRPC string                 `json:"jsonrpc"`
	Method  string                 `json:"method"`
	Params  ACPSessionUpdateParams `json:"params"`
}

type ACPPermissionOption struct {
	OptionID string `json:"optionId"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
}

type ACPToolCallInfo struct {
	ToolCallID string `json:"toolCallId"`
	Title      string `json:"title"`
	Kind       string `json:"kind,omitempty"`
	RawInput   any    `json:"rawInput,omitempty"`
}

type ACPSessionRequestPermissionParams struct {
	SessionID string                `json:"sessionId"`
	ToolCall  ACPToolCallInfo       `json:"toolCall"`
	Options   []ACPPermissionOption `json:"options"`
	Reason    string                `json:"reason,omitempty"`
}

type ACPSessionRequestPermissionRequest struct {
	JSONRPC string                            `json:"jsonrpc"`
	ID      any                               `json:"id"`
	Method  string                            `json:"method"`
	Params  ACPSessionRequestPermissionParams `json:"params"`
}

type ACPPermissionOutcome struct {
	Outcome  string `json:"outcome"`
	OptionID string `json:"optionId,omitempty"`
}

type ACPSessionRequestPermissionResult struct {
	Outcome ACPPermissionOutcome `json:"outcome"`
}

type MachinePreset string

const (
	MachinePresetCodeCPU    MachinePreset = "code-cpu"
	MachinePresetGPURender  MachinePreset = "gpu-render"
	MachinePresetDesktopGPU MachinePreset = "desktop-gpu"
)

type DefaultAgentKind string

const (
	DefaultAgentClaudeCode  DefaultAgentKind = "claude-code"
	DefaultAgentCodex       DefaultAgentKind = "codex"
	DefaultAgentAntigravity DefaultAgentKind = "antigravity"
)

type Project struct {
	SchemaVersion        string             `json:"schema_version,omitempty"`
	ProjectID            string             `json:"project_id"`
	TenantID             string             `json:"tenant_id"`
	Name                 string             `json:"name"`
	Slug                 string             `json:"slug"`
	Description          string             `json:"description,omitempty"`
	DefaultMachinePreset MachinePreset      `json:"default_machine_preset"`
	DefaultAgent         DefaultAgentKind   `json:"default_agent"`
	Repos                []ProjectRepoMount `json:"repos"`
	CreatedAt            time.Time          `json:"created_at"`
	UpdatedAt            time.Time          `json:"updated_at"`
}

func (p Project) Validate() error {
	if p.SchemaVersion != "" {
		if err := validateSchemaVersion(p.SchemaVersion); err != nil {
			return err
		}
	}
	if err := validateIdentifier("project_id", p.ProjectID); err != nil {
		return err
	}
	if err := validateTenantID(p.TenantID); err != nil {
		return err
	}
	if err := validateNonEmpty("name", p.Name); err != nil {
		return err
	}
	if !projectSlugRegexp.MatchString(p.Slug) {
		return fmt.Errorf("invalid slug %q", p.Slug)
	}
	switch p.DefaultMachinePreset {
	case MachinePresetCodeCPU, MachinePresetGPURender, MachinePresetDesktopGPU:
	default:
		return fmt.Errorf("invalid default_machine_preset %q", p.DefaultMachinePreset)
	}
	switch p.DefaultAgent {
	case DefaultAgentClaudeCode, DefaultAgentCodex, DefaultAgentAntigravity:
	default:
		return fmt.Errorf("invalid default_agent %q", p.DefaultAgent)
	}
	for i, m := range p.Repos {
		if err := m.Validate(); err != nil {
			return fmt.Errorf("repos[%d]: %w", i, err)
		}
	}
	if err := validateTimestamp("created_at", p.CreatedAt); err != nil {
		return err
	}
	return validateTimestamp("updated_at", p.UpdatedAt)
}

type CredentialProvider string

const (
	CredentialProviderAnthropic CredentialProvider = "anthropic"
	CredentialProviderOpenAI    CredentialProvider = "openai"
	CredentialProviderGoogle    CredentialProvider = "google"
)

type CredentialAuthMode string

const (
	CredentialAuthModeAPIKey     CredentialAuthMode = "api_key"
	CredentialAuthModeOAuthToken CredentialAuthMode = "oauth_token"
	CredentialAuthModeAuthBundle CredentialAuthMode = "auth_bundle"
)

type CredentialStatus string

const (
	CredentialStatusActive      CredentialStatus = "active"
	CredentialStatusRateLimited CredentialStatus = "rate_limited"
	CredentialStatusExpired     CredentialStatus = "expired"
)

func validateCredentialProvider(p CredentialProvider) error {
	switch p {
	case CredentialProviderAnthropic, CredentialProviderOpenAI, CredentialProviderGoogle:
		return nil
	default:
		return fmt.Errorf("invalid credential provider %q", p)
	}
}

func validateCredentialAuthMode(m CredentialAuthMode) error {
	switch m {
	case CredentialAuthModeAPIKey, CredentialAuthModeOAuthToken, CredentialAuthModeAuthBundle:
		return nil
	default:
		return fmt.Errorf("invalid credential auth_mode %q", m)
	}
}

type CredentialProfileMetadata struct {
	CredentialID  string             `json:"credential_id"`
	Provider      CredentialProvider `json:"provider"`
	Label         string             `json:"label"`
	AuthMode      CredentialAuthMode `json:"auth_mode"`
	IsDefault     bool               `json:"is_default"`
	Last4         string             `json:"last4,omitempty"`
	UpdatedAt     time.Time          `json:"updated_at"`
	ActiveWorkers int                `json:"active_workers,omitempty"`
	Status        CredentialStatus   `json:"status,omitempty"`
}

func (c CredentialProfileMetadata) Validate() error {
	if err := validateIdentifier("credential_id", c.CredentialID); err != nil {
		return err
	}
	if err := validateCredentialProvider(c.Provider); err != nil {
		return err
	}
	if err := validateNonEmpty("label", c.Label); err != nil {
		return err
	}
	if len(c.Label) > 128 {
		return fmt.Errorf("label exceeds max length 128")
	}
	if err := validateCredentialAuthMode(c.AuthMode); err != nil {
		return err
	}
	if len(c.Last4) > 8 {
		return fmt.Errorf("last4 exceeds max length 8")
	}
	if c.ActiveWorkers < 0 {
		return fmt.Errorf("active_workers must be >= 0")
	}
	if c.Status != "" {
		switch c.Status {
		case CredentialStatusActive, CredentialStatusRateLimited, CredentialStatusExpired:
		default:
			return fmt.Errorf("invalid credential status %q", c.Status)
		}
	}
	return validateTimestamp("updated_at", c.UpdatedAt)
}

type CreateCredentialRequest struct {
	Provider       CredentialProvider `json:"provider"`
	Label          string             `json:"label"`
	AuthMode       CredentialAuthMode `json:"auth_mode"`
	SecretValue    string             `json:"secret_value,omitempty"`
	AuthBundleJSON string             `json:"auth_bundle_json,omitempty"`
	IsDefault      bool               `json:"is_default,omitempty"`
}

func (r CreateCredentialRequest) Validate() error {
	if err := validateCredentialProvider(r.Provider); err != nil {
		return err
	}
	if err := validateNonEmpty("label", r.Label); err != nil {
		return err
	}
	if len(r.Label) > 128 {
		return fmt.Errorf("label exceeds max length 128")
	}
	if err := validateCredentialAuthMode(r.AuthMode); err != nil {
		return err
	}
	if r.AuthMode == CredentialAuthModeAuthBundle {
		if err := validateNonEmpty("auth_bundle_json", r.AuthBundleJSON); err != nil {
			return err
		}
		if !json.Valid([]byte(r.AuthBundleJSON)) {
			return fmt.Errorf("auth_bundle_json must be valid JSON")
		}
	} else {
		if err := validateNonEmpty("secret_value", r.SecretValue); err != nil {
			return err
		}
	}
	return nil
}

type GitHubAccountType string

const (
	GitHubAccountTypeUser         GitHubAccountType = "User"
	GitHubAccountTypeOrganization GitHubAccountType = "Organization"
)

type GitHubRepositorySelection string

const (
	GitHubRepositorySelectionAll      GitHubRepositorySelection = "all"
	GitHubRepositorySelectionSelected GitHubRepositorySelection = "selected"
)

type GitHubInstallationRecord struct {
	InstallationID      int64                     `json:"installation_id"`
	TenantID            string                    `json:"tenant_id"`
	AccountLogin        string                    `json:"account_login"`
	AccountType         GitHubAccountType         `json:"account_type"`
	RepositorySelection GitHubRepositorySelection `json:"repository_selection"`
	InstalledAt         time.Time                 `json:"installed_at"`
	UpdatedAt           time.Time                 `json:"updated_at"`
}

func (r GitHubInstallationRecord) Validate() error {
	if r.InstallationID < 1 {
		return fmt.Errorf("installation_id must be >= 1")
	}
	if err := validateTenantID(r.TenantID); err != nil {
		return err
	}
	if err := validateNonEmpty("account_login", r.AccountLogin); err != nil {
		return err
	}
	switch r.AccountType {
	case GitHubAccountTypeUser, GitHubAccountTypeOrganization:
	default:
		return fmt.Errorf("invalid account_type %q", r.AccountType)
	}
	switch r.RepositorySelection {
	case GitHubRepositorySelectionAll, GitHubRepositorySelectionSelected:
	default:
		return fmt.Errorf("invalid repository_selection %q", r.RepositorySelection)
	}
	if err := validateTimestamp("installed_at", r.InstalledAt); err != nil {
		return err
	}
	return validateTimestamp("updated_at", r.UpdatedAt)
}

type GitHubConnectionStatus struct {
	AppConfigured bool                       `json:"app_configured"`
	AppSlug       string                     `json:"app_slug,omitempty"`
	InstallURL    string                     `json:"install_url,omitempty"`
	Installations []GitHubInstallationRecord `json:"installations"`
	PATConfigured bool                       `json:"pat_configured"`
	PATLast4      string                     `json:"pat_last4,omitempty"`
}

func (s GitHubConnectionStatus) Validate() error {
	if len(s.PATLast4) > 8 {
		return fmt.Errorf("pat_last4 exceeds max length 8")
	}
	for i, inst := range s.Installations {
		if err := inst.Validate(); err != nil {
			return fmt.Errorf("installations[%d]: %w", i, err)
		}
	}
	return nil
}

type GitHubCallbackRequest struct {
	Code           string `json:"code"`
	InstallationID int64  `json:"installation_id"`
	SetupAction    string `json:"setup_action,omitempty"`
}

func (r GitHubCallbackRequest) Validate() error {
	if err := validateNonEmpty("code", r.Code); err != nil {
		return err
	}
	if r.InstallationID < 1 {
		return fmt.Errorf("installation_id must be >= 1")
	}
	if len(r.SetupAction) > 64 {
		return fmt.Errorf("setup_action exceeds max length 64")
	}
	return nil
}
