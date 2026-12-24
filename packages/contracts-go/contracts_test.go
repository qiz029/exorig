package contracts

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func roundTrip[T any](t *testing.T, v T) T {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal failed: %v", err)
	}
	var out T
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatalf("unmarshal failed: %v", err)
	}
	return out
}

func TestL0Contracts(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	policy := BudgetPolicy{
		TenantID:              "tenant-alpha",
		BudgetUSDMonthly:      250,
		WarningThresholdPct:   80,
		HardStopThresholdPct:  100,
		MaxConcurrentMachines: 6,
		EnforceHardStop:       true,
	}
	if err := roundTrip(t, policy).Validate(); err != nil {
		t.Fatalf("valid BudgetPolicy failed: %v", err)
	}

	ctx := TenantContext{
		SchemaVersion:   SchemaVersion,
		TenantID:        "tenant-alpha",
		DisplayName:     "Alpha Workspace",
		IsolationMode:   IsolationModeSingleAccountBridge,
		AWSAccountID:    "908244052941",
		AWSRegion:       "us-east-2",
		VPCID:           "vpc-0123456789abcdef0",
		SecurityGroupID: "sg-0123456789abcdef0",
		IAMRoleARN:      "arn:aws:iam::908244052941:role/exorig-tenant-alpha",
		S3Prefix:        "s3://exorig-state/tenant-alpha/",
		SecretsPrefix:   "exorig/tenants/tenant-alpha/",
		BudgetPolicy:    policy,
		CreatedAt:       now,
	}
	if err := roundTrip(t, ctx).Validate(); err != nil {
		t.Fatalf("valid TenantContext failed: %v", err)
	}

	usage := RealtimeUsage{
		SchemaVersion:         SchemaVersion,
		TenantID:              "tenant-alpha",
		BillingPeriod:         "2026-12",
		SpentUSD:              190.25,
		BudgetUSDMonthly:      250,
		UtilizationPct:        76.1,
		RunningMachines:       2,
		MaxConcurrentMachines: 6,
		QuotaRemainingUSD:     59.75,
		ComputedAt:            now,
	}
	if err := roundTrip(t, usage).Validate(); err != nil {
		t.Fatalf("valid RealtimeUsage failed: %v", err)
	}

	evt := BudgetHardStopEvent{
		SchemaVersion:      SchemaVersion,
		EventID:            "evt-001",
		EventType:          "budget.hard_stop",
		TenantID:           "tenant-alpha",
		SpentUSD:           252.0,
		BudgetUSDMonthly:   250,
		UtilizationPct:     100.8,
		Action:             HardStopActionSnapshotAndStop,
		AffectedMachineIDs: []string{"mach-001"},
		Reason:             "Budget limit exceeded",
		TriggeredAt:        now,
	}
	if err := roundTrip(t, evt).Validate(); err != nil {
		t.Fatalf("valid BudgetHardStopEvent failed: %v", err)
	}
}

func TestL1Contracts(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	spec := MachineSpec{
		OS:             MachineOSWindows,
		Compute:        ComputeProfileGPUL4,
		Display:        DisplayModeVirtualGUI,
		ScratchNVMe:    true,
		Pricing:        PricingModelSpot,
		ImageID:        "ami-0123456789abcdef0",
		TTLIdleMinutes: 20,
		TTLMaxMinutes:  240,
		Provider:       MachineProviderKindAWSEC2,
	}
	if err := roundTrip(t, spec).Validate(); err != nil {
		t.Fatalf("valid MachineSpec failed: %v", err)
	}

	rec := MachineRecord{
		SchemaVersion:      SchemaVersion,
		MachineID:          "mach-001",
		TenantID:           "tenant-alpha",
		Provider:           MachineProviderAWSEC2,
		ProviderInstanceID: "i-0123456789abcdef0",
		Spec:               spec,
		State:              MachineStateRunning,
		PrivateIP:          "10.0.1.15",
		HourlyRateUSD:      0.42,
		CreatedAt:          now,
		LastActiveAt:       now,
		ExpiresAt:          now.Add(4 * time.Hour),
	}
	if err := roundTrip(t, rec).Validate(); err != nil {
		t.Fatalf("valid MachineRecord failed: %v", err)
	}

	execReq := ExecRequest{
		MachineID:      "mach-001",
		Command:        "powershell.exe",
		Args:           []string{"-NoProfile", "-Command", "echo ok"},
		Session:        ExecSessionGUI,
		TimeoutSeconds: 60,
	}
	if err := roundTrip(t, execReq).Validate(); err != nil {
		t.Fatalf("valid ExecRequest failed: %v", err)
	}

	execRes := ExecResult{
		MachineID:   "mach-001",
		ExitCode:    0,
		Stdout:      "ok\n",
		Stderr:      "",
		DurationMS:  125,
		TimedOut:    false,
		CompletedAt: now,
	}
	if err := roundTrip(t, execRes).Validate(); err != nil {
		t.Fatalf("valid ExecResult failed: %v", err)
	}

	ticket := DisplayStreamTicket{
		SchemaVersion:  SchemaVersion,
		TicketID:       "tkt-001",
		MachineID:      "mach-001",
		TenantID:       "tenant-alpha",
		Protocol:       DisplayStreamProtocolNICEDCV,
		StreamURL:      "https://dcv.exorig.internal/session/mach-001",
		AuthToken:      "secret-ephemeral-token",
		TTLMinutes:     30,
		MaxBitrateKbps: 8000,
		IssuedAt:       now,
		ExpiresAt:      now.Add(30 * time.Minute),
	}
	if err := roundTrip(t, ticket).Validate(); err != nil {
		t.Fatalf("valid DisplayStreamTicket failed: %v", err)
	}
}

func TestL2Contracts(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	repo := WorkspaceRepo{
		SchemaVersion:  SchemaVersion,
		RepoID:         "repo-main",
		TenantID:       "tenant-alpha",
		Name:           "primary-repo",
		Driver:         VcsDriverLore,
		DefaultBranch:  "main",
		EndpointURL:    "https://lore.exorig.internal:41339",
		BlobBucketURI:  "s3://exorig-lore-blobs/tenant-alpha/repo-main",
		ExternalGitURL: "https://github.com/org/repo.git",
		CreatedAt:      now,
	}
	if err := roundTrip(t, repo).Validate(); err != nil {
		t.Fatalf("valid WorkspaceRepo failed: %v", err)
	}

	lock := LeaseLock{
		SchemaVersion: SchemaVersion,
		LockID:        "lock-001",
		TenantID:      "tenant-alpha",
		RepoID:        "repo-main",
		Branch:        "main",
		WorkerID:      "wrk-001",
		TaskID:        "task-42",
		Paths:         []string{"assets/scene.bin"},
		TTLSeconds:    300,
		AcquiredAt:    now,
		ExpiresAt:     now.Add(5 * time.Minute),
	}
	if err := roundTrip(t, lock).Validate(); err != nil {
		t.Fatalf("valid LeaseLock failed: %v", err)
	}

	conflict := LeaseConflict{
		ErrorCode:           "LEASE_CONFLICT",
		RepoID:              "repo-main",
		Branch:              "main",
		Path:                "assets/scene.bin",
		RequestedByWorkerID: "wrk-002",
		HolderWorkerID:      "wrk-001",
		HolderTaskID:        "task-42",
		HolderLockID:        "lock-001",
		ExpiresAt:           now.Add(5 * time.Minute),
		Message:             "path locked by wrk-001",
	}
	if err := roundTrip(t, conflict).Validate(); err != nil {
		t.Fatalf("valid LeaseConflict failed: %v", err)
	}

	cp := SemanticCheckpoint{
		SchemaVersion: SchemaVersion,
		CheckpointID:  "cp-20261223-01",
		TenantID:      "tenant-alpha",
		RepoID:        "repo-main",
		Branch:        "main",
		Revision:      "rev-12",
		TaskID:        "task-42",
		WorkerID:      "wrk-001",
		Summary:       "All integration checks green",
		TestStatus:    TestStatusPassed,
		PreviewURLs:   []string{"https://artifacts.exorig.internal/cp-01/frame.png"},
		CreatedAt:     now,
	}
	if err := roundTrip(t, cp).Validate(); err != nil {
		t.Fatalf("valid SemanticCheckpoint failed: %v", err)
	}

	imp := GitBridgeImportRequest{
		SchemaVersion: SchemaVersion,
		TenantID:      "tenant-alpha",
		RepoID:        "repo-main",
		GitURL:        "https://github.com/org/repo.git",
		Ref:           "main",
	}
	if err := roundTrip(t, imp).Validate(); err != nil {
		t.Fatalf("valid GitBridgeImportRequest failed: %v", err)
	}

	exp := GitBridgeExportRequest{
		SchemaVersion:     SchemaVersion,
		TenantID:          "tenant-alpha",
		RepoID:            "repo-main",
		CheckpointID:      "cp-20261223-01",
		TargetGitURL:      "https://github.com/org/repo.git",
		BaseBranch:        "main",
		ExportBranch:      "exorig/cp-20261223-01",
		LargeFilePolicy:   LargeFilePolicyManifestPointer,
		CreatePullRequest: true,
	}
	if err := roundTrip(t, exp).Validate(); err != nil {
		t.Fatalf("valid GitBridgeExportRequest failed: %v", err)
	}

	badExp := exp
	badExp.ExportBranch = "main"
	if err := badExp.Validate(); err == nil {
		t.Fatalf("expected error when export_branch targets main directly")
	}
}

func TestL3AndACPContracts(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	worker := WorkerRecord{
		SchemaVersion:     SchemaVersion,
		WorkerID:          "wrk-001",
		TenantID:          "tenant-alpha",
		Name:              "executor-1",
		Role:              "executor",
		Adapter:           AgentAdapterClaudeCode,
		State:             WorkerStateRunning,
		MachineID:         "mach-001",
		ACPSessionID:      "sess-001",
		LatestSnapshotSeq: 2,
		LatestSnapshotURI: "s3://exorig-state/tenant-alpha/workers/wrk-001/snapshots/2/",
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	if err := roundTrip(t, worker).Validate(); err != nil {
		t.Fatalf("valid WorkerRecord failed: %v", err)
	}

	handoff := HandoffDocument{
		SchemaVersion:     SchemaVersion,
		WorkerID:          "wrk-001",
		TenantID:          "tenant-alpha",
		SourceAdapter:     AgentAdapterClaudeCode,
		TaskID:            "task-42",
		Objective:         "Build and verify rendering harness",
		WorkspaceRepoID:   "repo-main",
		WorkspaceBranch:   "main",
		WorkspaceRevision: "rev-12",
		ActiveLeaseIDs:    []string{"lock-001"},
		CompletedSteps:    []string{"step-1"},
		PendingSteps:      []string{"step-2"},
		ArtifactURIs:      []string{"https://artifacts.exorig.internal/wrk-001/out.png"},
		CreatedAt:         now,
	}
	if err := roundTrip(t, handoff).Validate(); err != nil {
		t.Fatalf("valid HandoffDocument failed: %v", err)
	}

	manifest := WorkerStateSnapshotManifest{
		SchemaVersion:       SchemaVersion,
		SnapshotID:          "snap-002",
		TenantID:            "tenant-alpha",
		WorkerID:            "wrk-001",
		Seq:                 2,
		Adapter:             AgentAdapterClaudeCode,
		ACPSessionID:        "sess-001",
		SupportsSessionLoad: true,
		Trigger:             SnapshotTriggerSpotInterruption,
		NativeArchiveURI:    "s3://exorig-state/tenant-alpha/workers/wrk-001/snapshots/2/native.tar.zst",
		NativeArchiveSHA256: strings.Repeat("a", 64),
		NativeArchiveBytes:  2048,
		HandoffDocURI:       "s3://exorig-state/tenant-alpha/workers/wrk-001/snapshots/2/handoff.json",
		HandoffDoc:          handoff,
		CreatedAt:           now,
	}
	if err := roundTrip(t, manifest).Validate(); err != nil {
		t.Fatalf("valid WorkerStateSnapshotManifest failed: %v", err)
	}

	initReq := roundTrip(t, ACPInitializeRequest{
		JSONRPC: JSONRPCVersion,
		ID:      1,
		Method:  ACPMethodInitialize,
		Params: ACPInitializeParams{
			ProtocolVersion: 1,
			ClientInfo:      ACPClientInfo{Name: "exorig-orchestrator", Version: "1.0.0"},
		},
	})
	if initReq.Method != ACPMethodInitialize || initReq.JSONRPC != JSONRPCVersion {
		t.Fatalf("unexpected initialize request: %+v", initReq)
	}

	newReq := roundTrip(t, ACPSessionNewRequest{
		JSONRPC: JSONRPCVersion,
		ID:      2,
		Method:  ACPMethodSessionNew,
		Params: ACPSessionNewParams{
			Cwd:             "/workspace",
			HandoffDocument: &handoff,
		},
	})
	if newReq.Params.HandoffDocument == nil || newReq.Params.HandoffDocument.WorkerID != "wrk-001" {
		t.Fatalf("handoff document did not survive round trip")
	}

	loadReq := roundTrip(t, ACPSessionLoadRequest{
		JSONRPC: JSONRPCVersion,
		ID:      3,
		Method:  ACPMethodSessionLoad,
		Params:  ACPSessionLoadParams{SessionID: "sess-001", Cwd: "/workspace"},
	})
	if loadReq.Method != ACPMethodSessionLoad {
		t.Fatalf("unexpected load method: %s", loadReq.Method)
	}

	promptReq := roundTrip(t, ACPSessionPromptRequest{
		JSONRPC: JSONRPCVersion,
		ID:      4,
		Method:  ACPMethodSessionPrompt,
		Params: ACPSessionPromptParams{
			SessionID: "sess-001",
			Prompt:    []ACPContentBlock{{Type: "text", Text: "Execute check"}},
		},
	})
	if len(promptReq.Params.Prompt) != 1 {
		t.Fatalf("prompt block missing")
	}

	updateNotif := roundTrip(t, ACPSessionUpdateNotification{
		JSONRPC: JSONRPCVersion,
		Method:  ACPMethodSessionUpdate,
		Params: ACPSessionUpdateParams{
			SessionID: "sess-001",
			Update: ACPSessionUpdatePayload{
				SessionUpdate: "plan",
				Entries:       []ACPPlanEntry{{Content: "Run tests", Status: "in_progress"}},
			},
		},
	})
	if updateNotif.Params.Update.SessionUpdate != "plan" {
		t.Fatalf("unexpected update kind: %s", updateNotif.Params.Update.SessionUpdate)
	}

	permReq := roundTrip(t, ACPSessionRequestPermissionRequest{
		JSONRPC: JSONRPCVersion,
		ID:      "perm-1",
		Method:  ACPMethodSessionRequestPermission,
		Params: ACPSessionRequestPermissionParams{
			SessionID: "sess-001",
			ToolCall:  ACPToolCallInfo{ToolCallID: "tc-1", Title: "Export PR"},
			Options: []ACPPermissionOption{
				{OptionID: "allow", Name: "Approve", Kind: "allow_once"},
			},
		},
	})
	if permReq.Method != ACPMethodSessionRequestPermission || len(permReq.Params.Options) != 1 {
		t.Fatalf("unexpected permission request: %+v", permReq)
	}
}

func TestWave7ProjectMultiRepoAndBootstrapContracts(t *testing.T) {
	now := time.Date(2026, 12, 23, 18, 0, 0, 0, time.UTC)

	bootstrap := BootstrapWorkspaceRequest{
		WorkspaceName:         "Core Engineering",
		BudgetUSDMonthly:      250,
		MaxConcurrentMachines: 4,
	}
	if err := roundTrip(t, bootstrap).Validate(); err != nil {
		t.Fatalf("valid BootstrapWorkspaceRequest failed: %v", err)
	}

	mountApp := ProjectRepoMount{
		RepoID:          "repo-app",
		Alias:           "app",
		GitURL:          "https://github.com/org/app.git",
		DefaultBranch:   "main",
		MountPath:       "/workspace/app",
		LargeFilePolicy: LargeFilePolicyInline,
		LastSyncedAt:    &now,
		LastSyncedSHA:   "abc1234",
	}
	if err := roundTrip(t, mountApp).Validate(); err != nil {
		t.Fatalf("valid ProjectRepoMount failed: %v", err)
	}

	badMount := mountApp
	badMount.MountPath = "../escape"
	if err := badMount.Validate(); err == nil {
		t.Fatalf("expected error for path traversal mount_path")
	}

	mountAssets := ProjectRepoMount{
		RepoID:          "repo-assets",
		Alias:           "assets",
		GitURL:          "https://github.com/org/assets.git",
		DefaultBranch:   "main",
		MountPath:       "assets",
		LargeFilePolicy: LargeFilePolicyManifestPointer,
	}

	project := Project{
		ProjectID:            "proj-001",
		TenantID:             "tenant-alpha",
		Name:                 "Core Platform",
		Slug:                 "core-platform",
		Description:          "Multi-repo cloud project",
		DefaultMachinePreset: MachinePresetDesktopGPU,
		DefaultAgent:         DefaultAgentClaudeCode,
		Repos:                []ProjectRepoMount{mountApp, mountAssets},
		CreatedAt:            now,
		UpdatedAt:            now,
	}
	if err := roundTrip(t, project).Validate(); err != nil {
		t.Fatalf("valid Project failed: %v", err)
	}

	multiReq := MultiRepoExportRequest{
		SchemaVersion:     SchemaVersion,
		TenantID:          "tenant-alpha",
		ProjectID:         "proj-001",
		CheckpointID:      "cp-20261223-02",
		Repos:             []ProjectRepoMount{mountApp, mountAssets},
		CreatePullRequest: true,
	}
	if err := roundTrip(t, multiReq).Validate(); err != nil {
		t.Fatalf("valid MultiRepoExportRequest failed: %v", err)
	}

	multiRes := MultiRepoExportResult{
		SchemaVersion: SchemaVersion,
		ExportID:      "exp-multi-001",
		ProjectID:     "proj-001",
		CheckpointID:  "cp-20261223-02",
		Exports: []MultiRepoExportItem{
			{
				RepoID:          "repo-app",
				Alias:           "app",
				GitURL:          "https://github.com/org/app.git",
				MountPath:       "/workspace/app",
				Skipped:         false,
				Branch:          "exorig/cp-20261223-02",
				CommitSHA:       "deadbeef",
				LargeFilePolicy: LargeFilePolicyInline,
				ChangedFiles:    []string{"src/index.ts"},
				PRTitle:         "Checkpoint cp-20261223-02 (app)",
				PRBody:          "Companion export for proj-001",
			},
			{
				RepoID:    "repo-assets",
				Alias:     "assets",
				GitURL:    "https://github.com/org/assets.git",
				MountPath: "assets",
				Skipped:   true,
				Reason:    "No changes in mounted subtree",
			},
		},
		CompletedAt: now,
	}
	if err := roundTrip(t, multiRes).Validate(); err != nil {
		t.Fatalf("valid MultiRepoExportResult failed: %v", err)
	}

	badRes := multiRes
	badRes.Exports = []MultiRepoExportItem{
		{
			RepoID:    "repo-app",
			Alias:     "app",
			GitURL:    "https://github.com/org/app.git",
			MountPath: "/workspace/app",
			Skipped:   false,
			Branch:    "main",
		},
	}
	if err := badRes.Validate(); err == nil {
		t.Fatalf("expected error when multi-repo export targets main directly")
	}
}

func TestWave8CredentialPoolContracts(t *testing.T) {
	now := time.Date(2026, 12, 23, 19, 30, 0, 0, time.UTC)

	meta := CredentialProfileMetadata{
		CredentialID:  "cred-claude-01",
		Provider:      CredentialProviderAnthropic,
		Label:         "Claude Max #1",
		AuthMode:      CredentialAuthModeOAuthToken,
		IsDefault:     true,
		Last4:         "9f2a",
		UpdatedAt:     now,
		ActiveWorkers: 2,
		Status:        CredentialStatusActive,
	}
	if err := roundTrip(t, meta).Validate(); err != nil {
		t.Fatalf("valid CredentialProfileMetadata failed: %v", err)
	}

	reqOAuth := CreateCredentialRequest{
		Provider:    CredentialProviderAnthropic,
		Label:       "Claude Max #2",
		AuthMode:    CredentialAuthModeOAuthToken,
		SecretValue: "opaque-oauth-token",
	}
	if err := roundTrip(t, reqOAuth).Validate(); err != nil {
		t.Fatalf("valid oauth CreateCredentialRequest failed: %v", err)
	}

	reqBundle := CreateCredentialRequest{
		Provider:       CredentialProviderOpenAI,
		Label:          "Codex Pro #1",
		AuthMode:       CredentialAuthModeAuthBundle,
		AuthBundleJSON: `{"access_token":"opaque"}`,
		IsDefault:      true,
	}
	if err := roundTrip(t, reqBundle).Validate(); err != nil {
		t.Fatalf("valid bundle CreateCredentialRequest failed: %v", err)
	}

	badBundle := CreateCredentialRequest{
		Provider:       CredentialProviderGoogle,
		Label:          "Antigravity Main",
		AuthMode:       CredentialAuthModeAuthBundle,
		AuthBundleJSON: "{invalid-json",
	}
	if err := badBundle.Validate(); err == nil {
		t.Fatalf("expected error for invalid auth_bundle_json")
	}

	missingSecret := CreateCredentialRequest{
		Provider: CredentialProviderAnthropic,
		Label:    "Missing Secret",
		AuthMode: CredentialAuthModeAPIKey,
	}
	if err := missingSecret.Validate(); err == nil {
		t.Fatalf("expected error for missing secret_value")
	}

	worker := WorkerRecord{
		SchemaVersion:     SchemaVersion,
		WorkerID:          "wrk-pool-01",
		TenantID:          "tenant-alpha",
		Name:              "executor-pool",
		Adapter:           AgentAdapterCodex,
		State:             WorkerStateRunning,
		CredentialID:      "auto",
		CredentialLabel:   "Codex Pro #1",
		LatestSnapshotSeq: 0,
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	if err := roundTrip(t, worker).Validate(); err != nil {
		t.Fatalf("valid WorkerRecord with credential_id failed: %v", err)
	}
}

func TestWave9HybridMachineProviderContracts(t *testing.T) {
	now := time.Date(2026, 12, 23, 20, 0, 0, 0, time.UTC)

	spec := MachineSpec{
		OS:             MachineOSLinux,
		Compute:        ComputeProfileGPUL4,
		Display:        DisplayModeHeadless,
		ScratchNVMe:    false,
		Pricing:        PricingModelSpot,
		ImageID:        "ubuntu:24.04",
		TTLIdleMinutes: 15,
		TTLMaxMinutes:  60,
		Provider:       MachineProviderKindAuto,
	}
	if err := roundTrip(t, spec).Validate(); err != nil {
		t.Fatalf("valid auto MachineSpec failed: %v", err)
	}

	badSpec := spec
	badSpec.Provider = MachineProviderKind("unknown")
	if err := badSpec.Validate(); err == nil {
		t.Fatalf("expected error for invalid MachineSpec provider kind")
	}

	rec := MachineRecord{
		SchemaVersion:      SchemaVersion,
		MachineID:          "mach-modal-01",
		TenantID:           "tenant-alpha",
		Provider:           MachineProviderModal,
		ActualProvider:     ActualMachineProviderModal,
		RoutingReason:      "aws_gpu_quota_zero_spillover_modal",
		ProviderInstanceID: "sb-0123456789abcdef",
		Spec:               spec,
		State:              MachineStateRunning,
		HourlyRateUSD:      0.98,
		WorkerID:           "wrk-hybrid-01",
		CreatedAt:          now,
		LastActiveAt:       now,
		ExpiresAt:          now.Add(time.Hour),
	}
	if err := roundTrip(t, rec).Validate(); err != nil {
		t.Fatalf("valid hybrid MachineRecord failed: %v", err)
	}

	worker := WorkerRecord{
		SchemaVersion:     SchemaVersion,
		WorkerID:          "wrk-hybrid-01",
		TenantID:          "tenant-alpha",
		Name:              "executor-hybrid",
		Adapter:           AgentAdapterClaudeCode,
		State:             WorkerStateRunning,
		MachineID:         "mach-modal-01",
		ActualProvider:    ActualMachineProviderModal,
		RoutingReason:     "aws_gpu_quota_zero_spillover_modal",
		LatestSnapshotSeq: 0,
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	if err := roundTrip(t, worker).Validate(); err != nil {
		t.Fatalf("valid hybrid WorkerRecord failed: %v", err)
	}

	badWorker := worker
	badWorker.ActualProvider = ActualMachineProvider("auto")
	if err := badWorker.Validate(); err == nil {
		t.Fatalf("expected error when actual_provider is auto")
	}
}

func TestWave11GitHubAppIntegrationContracts(t *testing.T) {
	now := time.Date(2026, 12, 23, 20, 50, 0, 0, time.UTC)

	inst := GitHubInstallationRecord{
		InstallationID:      98765432,
		TenantID:            "tenant-alpha",
		AccountLogin:        "alpha-org",
		AccountType:         GitHubAccountTypeOrganization,
		RepositorySelection: GitHubRepositorySelectionSelected,
		InstalledAt:         now,
		UpdatedAt:           now,
	}
	if err := roundTrip(t, inst).Validate(); err != nil {
		t.Fatalf("valid GitHubInstallationRecord failed: %v", err)
	}

	repo := GitHubAccessibleRepo{
		ID:            123456789,
		FullName:      "alpha-org/core-app",
		Name:          "core-app",
		Owner:         "alpha-org",
		Private:       true,
		DefaultBranch: "main",
		CloneURL:      "https://github.com/alpha-org/core-app.git",
		HTMLURL:       "https://github.com/alpha-org/core-app",
	}
	if err := roundTrip(t, repo).Validate(); err != nil {
		t.Fatalf("valid GitHubAccessibleRepo failed: %v", err)
	}

	status := GitHubConnectionStatus{
		AppConfigured: true,
		AppSlug:       "exorig-cloud",
		InstallURL:    "https://github.com/apps/exorig-cloud/installations/new",
		Installations: []GitHubInstallationRecord{inst},
		PATConfigured: true,
		PATLast4:      "a1b2",
	}
	if err := roundTrip(t, status).Validate(); err != nil {
		t.Fatalf("valid GitHubConnectionStatus failed: %v", err)
	}

	cb := GitHubCallbackRequest{
		Code:           "oauth-temp-code",
		InstallationID: 98765432,
		SetupAction:    "install",
	}
	if err := roundTrip(t, cb).Validate(); err != nil {
		t.Fatalf("valid GitHubCallbackRequest failed: %v", err)
	}

	prCreated := GitHubPullRequestResult{
		RepoID:   "repo-app",
		Alias:    "app",
		Branch:   "exorig/cp-20261223-11",
		PRNumber: 42,
		PRURL:    "https://github.com/alpha-org/core-app/pull/42",
		Title:    "Checkpoint cp-20261223-11 (app)",
		Skipped:  false,
	}
	if err := roundTrip(t, prCreated).Validate(); err != nil {
		t.Fatalf("valid GitHubPullRequestResult failed: %v", err)
	}

	prSkipped := GitHubPullRequestResult{
		RepoID:  "repo-assets",
		Alias:   "assets",
		Branch:  "",
		Skipped: true,
		Reason:  "No changes in mounted subtree",
	}
	if err := roundTrip(t, prSkipped).Validate(); err != nil {
		t.Fatalf("valid skipped GitHubPullRequestResult failed: %v", err)
	}

	badPR := prCreated
	badPR.Branch = "main"
	if err := badPR.Validate(); err == nil {
		t.Fatalf("expected error when GitHubPullRequestResult targets main directly")
	}
}
