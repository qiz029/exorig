import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Ajv2020Import from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";
import {
  AcpCoreMessageSchema,
  AcpInitializeRequestSchema,
  AcpInitializeResultSchema,
  AcpSessionLoadRequestSchema,
  AcpSessionLoadResultSchema,
  AcpSessionNewRequestSchema,
  AcpSessionNewResultSchema,
  AcpSessionPromptRequestSchema,
  AcpSessionPromptResultSchema,
  AcpSessionRequestPermissionRequestSchema,
  AcpSessionRequestPermissionResultSchema,
  AcpSessionUpdateNotificationSchema,
  BootstrapWorkspaceRequestSchema,
  BudgetHardStopEventSchema,
  BudgetPolicySchema,
  CONTRACT_SCHEMA_VERSION,
  CreateCredentialRequestSchema,
  CredentialProfileMetadataSchema,
  DisplayStreamTicketSchema,
  ExecRequestSchema,
  ExecResultSchema,
  GitBridgeExportRequestSchema,
  GitBridgeImportRequestSchema,
  GitHubAccessibleRepoSchema,
  GitHubCallbackRequestSchema,
  GitHubConnectionStatusSchema,
  GitHubInstallationRecordSchema,
  GitHubPullRequestResultSchema,
  HandoffDocumentSchema,
  JsonRpcResponseSchema,
  LeaseConflictSchema,
  LeaseLockSchema,
  MachineRecordSchema,
  MachineSpecSchema,
  MultiRepoExportRequestSchema,
  MultiRepoExportResultSchema,
  ProjectRepoMountSchema,
  ProjectSchema,
  RealtimeUsageSchema,
  SemanticCheckpointSchema,
  TenantContextSchema,
  WorkerRecordSchema,
  WorkerStateSnapshotManifestSchema,
  WorkspaceRepoSchema,
} from "../src/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const schemasDir = resolve(__dirname, "../../../../packages/schemas/v1");

const Ajv2020 = Ajv2020Import as unknown as new (opts?: Record<string, unknown>) => {
  addSchema: (schema: object) => void;
  compile: (schema: object) => ((data: unknown) => boolean) & { errors?: unknown };
};
const addFormats = addFormatsImport as unknown as (ajv: unknown) => void;

function buildAjv() {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const name of [
    "common.schema.json",
    "l0-substrate.schema.json",
    "l1-machine.schema.json",
    "l2-vcs.schema.json",
    "l3-runtime.schema.json",
  ]) {
    const raw = readFileSync(resolve(schemasDir, name), "utf8");
    ajv.addSchema(JSON.parse(raw) as object);
  }
  return ajv;
}

const ajv = buildAjv();

function assertMatchesJsonSchema(schemaRef: string, payload: unknown) {
  const validate = ajv.compile({ $ref: schemaRef });
  const ok = validate(payload);
  assert.equal(ok, true, `Schema ${schemaRef} errors: ${JSON.stringify(validate.errors)}`);
}

describe("L0 Cloud Substrate contracts", () => {
  it("validates TenantContext, BudgetPolicy, RealtimeUsage, and BudgetHardStopEvent", () => {
    const policy = BudgetPolicySchema.parse({
      tenant_id: "tenant-alpha",
      budget_usd_monthly: 200,
      warning_threshold_pct: 80,
      hard_stop_threshold_pct: 100,
      max_concurrent_machines: 6,
      enforce_hard_stop: true,
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l0-substrate.schema.json#/$defs/BudgetPolicy", policy);

    const ctx = TenantContextSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      tenant_id: "tenant-alpha",
      display_name: "Alpha Studio",
      isolation_mode: "single-account-bridge",
      aws_account_id: "908244052941",
      aws_region: "us-east-2",
      vpc_id: "vpc-0123456789abcdef0",
      security_group_id: "sg-0123456789abcdef0",
      iam_role_arn: "arn:aws:iam::908244052941:role/exorig-tenant-alpha",
      s3_prefix: "s3://exorig-state/tenant-alpha/",
      secrets_prefix: "exorig/tenants/tenant-alpha/",
      budget_policy: policy,
      tags: { TenantId: "tenant-alpha", Role: "tenant-root" },
      created_at: "2026-12-23T12:00:00Z",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l0-substrate.schema.json#/$defs/TenantContext", ctx);

    const usage = RealtimeUsageSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      tenant_id: "tenant-alpha",
      billing_period: "2026-12",
      spent_usd: 162.5,
      budget_usd_monthly: 200,
      utilization_pct: 81.25,
      running_machines: 2,
      max_concurrent_machines: 6,
      quota_remaining_usd: 37.5,
      warning_triggered: true,
      hard_stop_triggered: false,
      computed_at: "2026-12-23T12:05:00Z",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l0-substrate.schema.json#/$defs/RealtimeUsage", usage);

    const hardStop = BudgetHardStopEventSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      event_id: "evt-hardstop-001",
      event_type: "budget.hard_stop",
      tenant_id: "tenant-alpha",
      spent_usd: 201.1,
      budget_usd_monthly: 200,
      utilization_pct: 100.55,
      action: "snapshot_and_stop",
      affected_machine_ids: ["m-01", "m-02"],
      reason: "Monthly budget hard stop threshold reached (100%)",
      triggered_at: "2026-12-23T13:00:00Z",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l0-substrate.schema.json#/$defs/BudgetHardStopEvent", hardStop);
  });
});

describe("L1 Machine Runtime contracts", () => {
  it("validates MachineSpec, MachineRecord, ExecRequest/Result, and DisplayStreamTicket", () => {
    const spec = MachineSpecSchema.parse({
      os: "windows",
      compute: "gpu-l4",
      display: "virtual-gui",
      scratch_nvme: true,
      pricing: "spot",
      image_id: "ami-0123456789abcdef0",
      ttl_idle_minutes: 20,
      ttl_max_minutes: 240,
      provider: "aws-ec2",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l1-machine.schema.json#/$defs/MachineSpec", spec);

    const record = MachineRecordSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      machine_id: "mach-001",
      tenant_id: "tenant-alpha",
      provider: "aws-ec2",
      provider_instance_id: "i-0abcdef1234567890",
      spec,
      state: "running",
      private_ip: "10.0.12.42",
      hourly_rate_usd: 0.45,
      worker_id: "wrk-001",
      created_at: "2026-12-23T12:00:00Z",
      last_active_at: "2026-12-23T12:10:00Z",
      expires_at: "2026-12-23T16:00:00Z",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l1-machine.schema.json#/$defs/MachineRecord", record);

    const execReq = ExecRequestSchema.parse({
      machine_id: "mach-001",
      command: "powershell.exe",
      args: ["-NoProfile", "-Command", "Get-Process"],
      session: "gui",
      timeout_seconds: 120,
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l1-machine.schema.json#/$defs/ExecRequest", execReq);

    const execRes = ExecResultSchema.parse({
      machine_id: "mach-001",
      exit_code: 0,
      stdout: "ok",
      stderr: "",
      duration_ms: 412,
      timed_out: false,
      completed_at: "2026-12-23T12:11:00Z",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l1-machine.schema.json#/$defs/ExecResult", execRes);

    const ticket = DisplayStreamTicketSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      ticket_id: "dcv-tkt-001",
      machine_id: "mach-001",
      tenant_id: "tenant-alpha",
      protocol: "nice-dcv",
      stream_url: "https://dcv.exorig.internal/session/mach-001",
      auth_token: "opaque-short-lived-token",
      ttl_minutes: 30,
      max_bitrate_kbps: 8000,
      issued_at: "2026-12-23T12:12:00Z",
      expires_at: "2026-12-23T12:42:00Z",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l1-machine.schema.json#/$defs/DisplayStreamTicket", ticket);
  });
});

describe("L2 Shared State & VCS contracts", () => {
  it("validates WorkspaceRepo, LeaseLock, LeaseConflict, SemanticCheckpoint, and GitBridge requests", () => {
    const repo = WorkspaceRepoSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      repo_id: "repo-main",
      tenant_id: "tenant-alpha",
      name: "core-workspace",
      driver: "lore",
      default_branch: "main",
      endpoint_url: "https://lore.exorig.internal:41339",
      blob_bucket_uri: "s3://exorig-lore-blobs/tenant-alpha/repo-main",
      external_git_url: "https://github.com/org/workspace.git",
      created_at: "2026-12-23T12:00:00Z",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l2-vcs.schema.json#/$defs/WorkspaceRepo", repo);

    const lease = LeaseLockSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      lock_id: "lock-001",
      tenant_id: "tenant-alpha",
      repo_id: "repo-main",
      branch: "main",
      worker_id: "wrk-001",
      task_id: "task-101",
      paths: ["assets/scene.bin", "assets/textures/hero.png"],
      ttl_seconds: 300,
      acquired_at: "2026-12-23T12:00:00Z",
      expires_at: "2026-12-23T12:05:00Z",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l2-vcs.schema.json#/$defs/LeaseLock", lease);

    const conflict = LeaseConflictSchema.parse({
      error_code: "LEASE_CONFLICT",
      repo_id: "repo-main",
      branch: "main",
      path: "assets/scene.bin",
      requested_by_worker_id: "wrk-002",
      holder_worker_id: "wrk-001",
      holder_task_id: "task-101",
      holder_lock_id: "lock-001",
      expires_at: "2026-12-23T12:05:00Z",
      message: "Path is currently leased by another worker",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l2-vcs.schema.json#/$defs/LeaseConflict", conflict);

    const checkpoint = SemanticCheckpointSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      checkpoint_id: "cp-20261223-01",
      tenant_id: "tenant-alpha",
      repo_id: "repo-main",
      branch: "main",
      revision: "rev-0042",
      task_id: "task-101",
      worker_id: "wrk-001",
      intent: "Add shader pipeline regression suite",
      summary: "Verified visual capture and automated test suite pass",
      test_status: "passed",
      preview_urls: ["https://artifacts.exorig.internal/cp-01/frame.png"],
      artifact_uris: ["s3://exorig-artifacts/tenant-alpha/cp-01/capture.mp4"],
      created_at: "2026-12-23T12:30:00Z",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l2-vcs.schema.json#/$defs/SemanticCheckpoint", checkpoint);

    const importReq = GitBridgeImportRequestSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      tenant_id: "tenant-alpha",
      repo_id: "repo-main",
      git_url: "https://github.com/org/workspace.git",
      ref: "main",
      target_branch: "main",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l2-vcs.schema.json#/$defs/GitBridgeImportRequest", importReq);

    const exportReq = GitBridgeExportRequestSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      tenant_id: "tenant-alpha",
      repo_id: "repo-main",
      checkpoint_id: "cp-20261223-01",
      target_git_url: "https://github.com/org/workspace.git",
      base_branch: "main",
      export_branch: "exorig/cp-20261223-01",
      large_file_policy: "manifest-pointer",
      create_pull_request: true,
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l2-vcs.schema.json#/$defs/GitBridgeExportRequest", exportReq);

    assert.throws(() => {
      GitBridgeExportRequestSchema.parse({
        ...exportReq,
        export_branch: "main",
      });
    }, /exorig\/cp-/);
  });
});

describe("L3 Agent Runtime & ACP JSON-RPC 2.0 contracts", () => {
  it("validates WorkerRecord, HandoffDocument, WorkerStateSnapshotManifest, and all core ACP messages", () => {
    const worker = WorkerRecordSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      worker_id: "wrk-001",
      tenant_id: "tenant-alpha",
      name: "executor-1",
      role: "executor",
      adapter: "claude-code",
      state: "running",
      machine_id: "mach-001",
      acp_session_id: "sess-abc123",
      latest_snapshot_seq: 3,
      latest_snapshot_uri: "s3://exorig-state/tenant-alpha/workers/wrk-001/snapshots/3/",
      repo_id: "repo-main",
      branch: "main",
      created_at: "2026-12-23T12:00:00Z",
      updated_at: "2026-12-23T12:20:00Z",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/WorkerRecord", worker);

    const handoff = HandoffDocumentSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      worker_id: "wrk-001",
      tenant_id: "tenant-alpha",
      source_adapter: "claude-code",
      task_id: "task-101",
      objective: "Implement asset verification CLI and capture visual diff",
      workspace_repo_id: "repo-main",
      workspace_branch: "main",
      workspace_revision: "rev-0042",
      active_lease_ids: ["lock-001"],
      completed_steps: ["Synced workspace", "Updated verifier module"],
      pending_steps: ["Run full integration check"],
      notes: "Paused before external export approval",
      artifact_uris: ["https://artifacts.exorig.internal/wrk-001/preview.png"],
      created_at: "2026-12-23T12:20:00Z",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/HandoffDocument", handoff);

    const manifest = WorkerStateSnapshotManifestSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      snapshot_id: "snap-0003",
      tenant_id: "tenant-alpha",
      worker_id: "wrk-001",
      seq: 3,
      adapter: "claude-code",
      acp_session_id: "sess-abc123",
      supports_session_load: true,
      trigger: "spot_interruption",
      native_archive_uri: "s3://exorig-state/tenant-alpha/workers/wrk-001/snapshots/3/native.tar.zst",
      native_archive_sha256: "a".repeat(64),
      native_archive_bytes: 1048576,
      handoff_doc_uri: "s3://exorig-state/tenant-alpha/workers/wrk-001/snapshots/3/handoff.json",
      handoff_doc: handoff,
      created_at: "2026-12-23T12:20:00Z",
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/WorkerStateSnapshotManifest", manifest);

    const initReq = AcpInitializeRequestSchema.parse({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientInfo: { name: "exorig-orchestrator", version: "1.0.0" },
        clientCapabilities: { permissions: true },
      },
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/AcpInitializeRequest", initReq);
    AcpCoreMessageSchema.parse(initReq);

    const initRes = AcpInitializeResultSchema.parse({
      protocolVersion: 1,
      agentInfo: { name: "claude-agent-acp", version: "0.4.0", adapter: "claude-code" },
      agentCapabilities: { loadSession: true },
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/AcpInitializeResult", initRes);

    const newReq = AcpSessionNewRequestSchema.parse({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: {
        cwd: "/workspace",
        handoffDocument: handoff,
      },
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/AcpSessionNewRequest", newReq);
    AcpCoreMessageSchema.parse(newReq);

    const newRes = AcpSessionNewResultSchema.parse({ sessionId: "sess-abc123" });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/AcpSessionNewResult", newRes);

    const loadReq = AcpSessionLoadRequestSchema.parse({
      jsonrpc: "2.0",
      id: 3,
      method: "session/load",
      params: { sessionId: "sess-abc123", cwd: "/workspace" },
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/AcpSessionLoadRequest", loadReq);
    AcpCoreMessageSchema.parse(loadReq);

    const loadRes = AcpSessionLoadResultSchema.parse({ sessionId: "sess-abc123", loaded: true });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/AcpSessionLoadResult", loadRes);

    const promptReq = AcpSessionPromptRequestSchema.parse({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: {
        sessionId: "sess-abc123",
        prompt: [{ type: "text", text: "Run verification suite and report results." }],
      },
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/AcpSessionPromptRequest", promptReq);
    AcpCoreMessageSchema.parse(promptReq);

    const promptRes = AcpSessionPromptResultSchema.parse({ stopReason: "end_turn" });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/AcpSessionPromptResult", promptRes);

    const updateNotif = AcpSessionUpdateNotificationSchema.parse({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-abc123",
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "Run tests", priority: "high", status: "in_progress" }],
        },
      },
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/AcpSessionUpdateNotification", updateNotif);
    AcpCoreMessageSchema.parse(updateNotif);

    const permReq = AcpSessionRequestPermissionRequestSchema.parse({
      jsonrpc: "2.0",
      id: "perm-1",
      method: "session/request_permission",
      params: {
        sessionId: "sess-abc123",
        toolCall: {
          toolCallId: "tc-1",
          title: "Export checkpoint to external Git PR",
          kind: "git_export",
        },
        options: [
          { optionId: "allow", name: "Approve once", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
        reason: "External repository write requires human approval",
      },
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/AcpSessionRequestPermissionRequest", permReq);
    AcpCoreMessageSchema.parse(permReq);

    const permRes = AcpSessionRequestPermissionResultSchema.parse({
      outcome: { outcome: "selected", optionId: "allow" },
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/AcpSessionRequestPermissionResult", permRes);

    const rpcResp = JsonRpcResponseSchema.parse({
      jsonrpc: "2.0",
      id: 1,
      result: initRes,
    });
    assertMatchesJsonSchema("https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/JsonRpcResponse", rpcResp);
  });
});

describe("Wave 7 Projects, Multi-Repo Mounts & Bootstrap Workspace contracts", () => {
  it("validates BootstrapWorkspaceRequest, ProjectRepoMount, Project, and MultiRepoExportRequest/Result", () => {
    const bootstrapReq = BootstrapWorkspaceRequestSchema.parse({
      workspace_name: "Core Engineering",
      budget_usd_monthly: 250,
      max_concurrent_machines: 4,
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l0-substrate.schema.json#/$defs/BootstrapWorkspaceRequest",
      bootstrapReq
    );

    const mountApp = ProjectRepoMountSchema.parse({
      repo_id: "repo-app",
      alias: "app",
      git_url: "https://github.com/org/app.git",
      default_branch: "main",
      mount_path: "/workspace/app",
      large_file_policy: "inline",
      last_synced_at: "2026-12-23T18:00:00Z",
      last_synced_sha: "abc1234",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l2-vcs.schema.json#/$defs/ProjectRepoMount",
      mountApp
    );

    const mountAssets = ProjectRepoMountSchema.parse({
      repo_id: "repo-assets",
      alias: "assets",
      git_url: "https://github.com/org/assets.git",
      default_branch: "main",
      mount_path: "assets",
      large_file_policy: "manifest-pointer",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l2-vcs.schema.json#/$defs/ProjectRepoMount",
      mountAssets
    );

    assert.throws(() => {
      ProjectRepoMountSchema.parse({
        ...mountApp,
        mount_path: "../escape",
      });
    }, /path traversal/);

    const project = ProjectSchema.parse({
      project_id: "proj-001",
      tenant_id: "tenant-alpha",
      name: "Core Platform",
      slug: "core-platform",
      description: "Multi-repository workstation project",
      default_machine_preset: "desktop-gpu",
      default_agent: "claude-code",
      repos: [mountApp, mountAssets],
      created_at: "2026-12-23T18:00:00Z",
      updated_at: "2026-12-23T18:05:00Z",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/Project",
      project
    );

    const multiExportReq = MultiRepoExportRequestSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      tenant_id: "tenant-alpha",
      project_id: "proj-001",
      checkpoint_id: "cp-20261223-02",
      repos: [mountApp, mountAssets],
      create_pull_request: true,
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l2-vcs.schema.json#/$defs/MultiRepoExportRequest",
      multiExportReq
    );

    const multiExportRes = MultiRepoExportResultSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      export_id: "exp-multi-001",
      project_id: "proj-001",
      checkpoint_id: "cp-20261223-02",
      exports: [
        {
          repo_id: "repo-app",
          alias: "app",
          git_url: "https://github.com/org/app.git",
          mount_path: "/workspace/app",
          skipped: false,
          branch: "exorig/cp-20261223-02",
          commit_sha: "deadbeef",
          large_file_policy: "inline",
          changed_files: ["src/index.ts"],
          pr_title: "Checkpoint cp-20261223-02 (app)",
          pr_body: "Companion export for project proj-001",
        },
        {
          repo_id: "repo-assets",
          alias: "assets",
          git_url: "https://github.com/org/assets.git",
          mount_path: "assets",
          skipped: true,
          reason: "No changes detected in mounted subtree",
        },
      ],
      completed_at: "2026-12-23T18:10:00Z",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l2-vcs.schema.json#/$defs/MultiRepoExportResult",
      multiExportRes
    );

    assert.throws(() => {
      MultiRepoExportResultSchema.parse({
        ...multiExportRes,
        exports: [
          {
            ...multiExportRes.exports[0],
            branch: "main",
          },
        ],
      });
    }, /exorig\/cp-/);
  });
});

describe("Wave 8 Multi-Account Credential Pool contracts", () => {
  it("validates CredentialProfileMetadata, CreateCredentialRequest, and WorkerRecord credential_id", () => {
    const meta = CredentialProfileMetadataSchema.parse({
      credential_id: "cred-claude-01",
      provider: "anthropic",
      label: "Claude Max #1",
      auth_mode: "oauth_token",
      is_default: true,
      last4: "9f2a",
      updated_at: "2026-12-23T19:30:00Z",
      active_workers: 2,
      status: "active",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/CredentialProfileMetadata",
      meta
    );

    assert.throws(() => {
      CredentialProfileMetadataSchema.parse({
        ...meta,
        secret_value: "must-never-appear-in-metadata",
      });
    });

    const createOauth = CreateCredentialRequestSchema.parse({
      provider: "anthropic",
      label: "Claude Max #2",
      auth_mode: "oauth_token",
      secret_value: "opaque-oauth-token-value",
      is_default: false,
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/CreateCredentialRequest",
      createOauth
    );

    const createBundle = CreateCredentialRequestSchema.parse({
      provider: "openai",
      label: "Codex Pro #1",
      auth_mode: "auth_bundle",
      auth_bundle_json: JSON.stringify({ access_token: "opaque" }),
      is_default: true,
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/CreateCredentialRequest",
      createBundle
    );

    assert.throws(() => {
      CreateCredentialRequestSchema.parse({
        provider: "google",
        label: "Antigravity Main",
        auth_mode: "auth_bundle",
        auth_bundle_json: "{not-valid-json",
      });
    }, /valid JSON/);

    assert.throws(() => {
      CreateCredentialRequestSchema.parse({
        provider: "anthropic",
        label: "Missing Secret",
        auth_mode: "api_key",
      });
    }, /secret_value/);

    const workerAuto = WorkerRecordSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      worker_id: "wrk-pool-01",
      tenant_id: "tenant-alpha",
      name: "executor-pool",
      adapter: "codex",
      state: "running",
      credential_id: "auto",
      credential_label: "Codex Pro #1",
      latest_snapshot_seq: 0,
      created_at: "2026-12-23T19:30:00Z",
      updated_at: "2026-12-23T19:30:00Z",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/WorkerRecord",
      workerAuto
    );
  });
});

describe("Wave 9 Hybrid Machine Provider (AWS EC2 + Modal) contracts", () => {
  it("validates MachineProviderKind on MachineSpec and actual_provider/routing_reason on MachineRecord & WorkerRecord", () => {
    const autoSpec = MachineSpecSchema.parse({
      os: "linux",
      compute: "gpu-l4",
      display: "headless",
      scratch_nvme: false,
      pricing: "spot",
      image_id: "ubuntu:24.04",
      ttl_idle_minutes: 15,
      ttl_max_minutes: 60,
      provider: "auto",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l1-machine.schema.json#/$defs/MachineSpec",
      autoSpec
    );

    const modalSpec = MachineSpecSchema.parse({
      ...autoSpec,
      provider: "modal",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l1-machine.schema.json#/$defs/MachineSpec",
      modalSpec
    );

    assert.throws(() => {
      MachineSpecSchema.parse({
        ...autoSpec,
        provider: "invalid-provider",
      });
    });

    const machineRec = MachineRecordSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      machine_id: "mach-modal-01",
      tenant_id: "tenant-alpha",
      provider: "modal",
      actual_provider: "modal",
      routing_reason: "aws_gpu_quota_zero_spillover_modal",
      provider_instance_id: "sb-0123456789abcdef",
      spec: autoSpec,
      state: "running",
      hourly_rate_usd: 0.98,
      worker_id: "wrk-hybrid-01",
      created_at: "2026-12-23T20:00:00Z",
      last_active_at: "2026-12-23T20:01:00Z",
      expires_at: "2026-12-23T21:00:00Z",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l1-machine.schema.json#/$defs/MachineRecord",
      machineRec
    );

    const workerRec = WorkerRecordSchema.parse({
      schema_version: CONTRACT_SCHEMA_VERSION,
      worker_id: "wrk-hybrid-01",
      tenant_id: "tenant-alpha",
      name: "executor-hybrid",
      adapter: "claude-code",
      state: "running",
      machine_id: "mach-modal-01",
      actual_provider: "modal",
      routing_reason: "aws_gpu_quota_zero_spillover_modal",
      latest_snapshot_seq: 0,
      created_at: "2026-12-23T20:00:00Z",
      updated_at: "2026-12-23T20:01:00Z",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/WorkerRecord",
      workerRec
    );

    assert.throws(() => {
      WorkerRecordSchema.parse({
        ...workerRec,
        actual_provider: "auto",
      });
    });
  });
});

describe("Wave 11 GitHub App Multi-Tenant Integration contracts", () => {
  it("validates GitHubInstallationRecord, GitHubAccessibleRepo, GitHubConnectionStatus, GitHubCallbackRequest, and GitHubPullRequestResult", () => {
    const inst = GitHubInstallationRecordSchema.parse({
      installation_id: 98765432,
      tenant_id: "tenant-alpha",
      account_login: "alpha-org",
      account_type: "Organization",
      repository_selection: "selected",
      installed_at: "2026-12-23T20:50:00Z",
      updated_at: "2026-12-23T20:51:00Z",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/GitHubInstallationRecord",
      inst
    );

    const repo = GitHubAccessibleRepoSchema.parse({
      id: 123456789,
      full_name: "alpha-org/core-app",
      name: "core-app",
      owner: "alpha-org",
      private: true,
      default_branch: "main",
      clone_url: "https://github.com/alpha-org/core-app.git",
      html_url: "https://github.com/alpha-org/core-app",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l2-vcs.schema.json#/$defs/GitHubAccessibleRepo",
      repo
    );

    const status = GitHubConnectionStatusSchema.parse({
      app_configured: true,
      app_slug: "exorig-cloud",
      install_url: "https://github.com/apps/exorig-cloud/installations/new",
      installations: [inst],
      pat_configured: true,
      pat_last4: "a1b2",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/GitHubConnectionStatus",
      status
    );

    assert.throws(() => {
      GitHubConnectionStatusSchema.parse({
        ...status,
        private_key_pem: "must-never-leak",
      });
    });

    const callback = GitHubCallbackRequestSchema.parse({
      code: "oauth-temp-code",
      installation_id: 98765432,
      setup_action: "install",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l3-runtime.schema.json#/$defs/GitHubCallbackRequest",
      callback
    );

    const prCreated = GitHubPullRequestResultSchema.parse({
      repo_id: "repo-app",
      alias: "app",
      branch: "exorig/cp-20261223-11",
      pr_number: 42,
      pr_url: "https://github.com/alpha-org/core-app/pull/42",
      title: "Checkpoint cp-20261223-11 (app)",
      skipped: false,
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l2-vcs.schema.json#/$defs/GitHubPullRequestResult",
      prCreated
    );

    const prSkipped = GitHubPullRequestResultSchema.parse({
      repo_id: "repo-assets",
      alias: "assets",
      branch: "",
      skipped: true,
      reason: "No changes in mounted subtree",
    });
    assertMatchesJsonSchema(
      "https://schemas.exorig.dev/v1/l2-vcs.schema.json#/$defs/GitHubPullRequestResult",
      prSkipped
    );

    assert.throws(() => {
      GitHubPullRequestResultSchema.parse({
        ...prCreated,
        branch: "main",
      });
    });
  });
});
