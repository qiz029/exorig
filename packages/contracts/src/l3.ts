import { z } from "zod";
import {
  IdentifierSchema,
  IsoTimestampSchema,
  S3UriSchema,
  SchemaVersionSchema,
  TenantIdSchema,
} from "./common.js";
import { ActualMachineProviderSchema } from "./l1.js";
import { ProjectRepoMountSchema } from "./l2.js";

export const AgentAdapterKindSchema = z.enum([
  "claude-code",
  "codex",
  "antigravity",
  "custom",
]);
export type AgentAdapterKind = z.infer<typeof AgentAdapterKindSchema>;

export const WorkerStateSchema = z.enum([
  "idle",
  "provisioning",
  "restoring",
  "running",
  "awaiting_approval",
  "snapshotting",
  "stopped",
  "failed",
]);
export type WorkerState = z.infer<typeof WorkerStateSchema>;

export const WorkerRecordSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    worker_id: IdentifierSchema,
    tenant_id: TenantIdSchema,
    name: z.string().min(1).max(128),
    role: z.string().min(1).max(64).optional(),
    adapter: AgentAdapterKindSchema,
    state: WorkerStateSchema,
    machine_id: IdentifierSchema.optional(),
    actual_provider: ActualMachineProviderSchema.optional(),
    routing_reason: z.string().min(1).max(256).optional(),
    acp_session_id: z.string().min(1).optional(),
    latest_snapshot_seq: z.number().int().min(0),
    latest_snapshot_uri: S3UriSchema.optional(),
    repo_id: IdentifierSchema.optional(),
    project_id: IdentifierSchema.optional(),
    credential_id: IdentifierSchema.optional(),
    credential_label: z.string().min(1).max(128).optional(),
    branch: z.string().min(1).optional(),
    created_at: IsoTimestampSchema,
    updated_at: IsoTimestampSchema,
  })
  .strict();
export type WorkerRecord = z.infer<typeof WorkerRecordSchema>;

export const HandoffDocumentSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    worker_id: IdentifierSchema,
    tenant_id: TenantIdSchema,
    source_adapter: AgentAdapterKindSchema,
    task_id: IdentifierSchema,
    objective: z.string().min(1),
    workspace_repo_id: IdentifierSchema,
    workspace_branch: z.string().min(1),
    workspace_revision: z.string().min(1),
    active_lease_ids: z.array(IdentifierSchema),
    completed_steps: z.array(z.string()),
    pending_steps: z.array(z.string()),
    notes: z.string().optional(),
    artifact_uris: z.array(z.string().url()),
    created_at: IsoTimestampSchema,
  })
  .strict();
export type HandoffDocument = z.infer<typeof HandoffDocumentSchema>;

export const SnapshotTriggerSchema = z.enum([
  "prompt_complete",
  "idle_stop",
  "spot_interruption",
  "budget_hard_stop",
  "manual",
]);
export type SnapshotTrigger = z.infer<typeof SnapshotTriggerSchema>;

export const WorkerStateSnapshotManifestSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    snapshot_id: IdentifierSchema,
    tenant_id: TenantIdSchema,
    worker_id: IdentifierSchema,
    seq: z.number().int().min(1),
    adapter: AgentAdapterKindSchema,
    acp_session_id: z.string().min(1).optional(),
    supports_session_load: z.boolean(),
    trigger: SnapshotTriggerSchema,
    native_archive_uri: S3UriSchema,
    native_archive_sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    native_archive_bytes: z.number().int().min(0).optional(),
    handoff_doc_uri: S3UriSchema.optional(),
    handoff_doc: HandoffDocumentSchema,
    created_at: IsoTimestampSchema,
  })
  .strict();
export type WorkerStateSnapshotManifest = z.infer<
  typeof WorkerStateSnapshotManifestSchema
>;

// ---- ACP JSON-RPC 2.0 Core Messages ----

export const JsonRpcVersionSchema = z.literal("2.0");

export const JsonRpcIdSchema = z.union([z.string().min(1), z.number().int()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const JsonRpcErrorSchema = z
  .object({
    code: z.number().int(),
    message: z.string(),
    data: z.unknown().optional(),
  })
  .strict();
export type JsonRpcError = z.infer<typeof JsonRpcErrorSchema>;

export const AcpMcpServerConfigSchema = z
  .object({
    name: z.string().min(1),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type AcpMcpServerConfig = z.infer<typeof AcpMcpServerConfigSchema>;

export const AcpInitializeRequestSchema = z
  .object({
    jsonrpc: JsonRpcVersionSchema,
    id: JsonRpcIdSchema,
    method: z.literal("initialize"),
    params: z
      .object({
        protocolVersion: z.number().int().min(1),
        clientInfo: z
          .object({
            name: z.string().min(1),
            version: z.string().min(1),
          })
          .strict(),
        clientCapabilities: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  })
  .strict();
export type AcpInitializeRequest = z.infer<typeof AcpInitializeRequestSchema>;

export const AcpInitializeResultSchema = z
  .object({
    protocolVersion: z.number().int().min(1),
    agentInfo: z
      .object({
        name: z.string().min(1),
        version: z.string().min(1),
        adapter: AgentAdapterKindSchema.optional(),
      })
      .strict(),
    agentCapabilities: z
      .object({
        loadSession: z.boolean(),
      })
      .passthrough(),
  })
  .strict();
export type AcpInitializeResult = z.infer<typeof AcpInitializeResultSchema>;

export const AcpSessionNewRequestSchema = z
  .object({
    jsonrpc: JsonRpcVersionSchema,
    id: JsonRpcIdSchema,
    method: z.literal("session/new"),
    params: z
      .object({
        cwd: z.string().min(1),
        mcpServers: z.array(AcpMcpServerConfigSchema).optional(),
        handoffDocument: HandoffDocumentSchema.optional(),
      })
      .strict(),
  })
  .strict();
export type AcpSessionNewRequest = z.infer<typeof AcpSessionNewRequestSchema>;

export const AcpSessionNewResultSchema = z
  .object({
    sessionId: z.string().min(1),
  })
  .strict();
export type AcpSessionNewResult = z.infer<typeof AcpSessionNewResultSchema>;

export const AcpSessionLoadRequestSchema = z
  .object({
    jsonrpc: JsonRpcVersionSchema,
    id: JsonRpcIdSchema,
    method: z.literal("session/load"),
    params: z
      .object({
        sessionId: z.string().min(1),
        cwd: z.string().min(1),
        mcpServers: z.array(AcpMcpServerConfigSchema).optional(),
      })
      .strict(),
  })
  .strict();
export type AcpSessionLoadRequest = z.infer<typeof AcpSessionLoadRequestSchema>;

export const AcpSessionLoadResultSchema = z
  .object({
    sessionId: z.string().min(1),
    loaded: z.boolean(),
  })
  .strict();
export type AcpSessionLoadResult = z.infer<typeof AcpSessionLoadResultSchema>;

export const AcpContentBlockSchema = z
  .object({
    type: z.enum(["text", "image", "resource_link"]),
    text: z.string().optional(),
    mimeType: z.string().optional(),
    data: z.string().optional(),
    uri: z.string().url().optional(),
  })
  .strict();
export type AcpContentBlock = z.infer<typeof AcpContentBlockSchema>;

export const AcpSessionPromptRequestSchema = z
  .object({
    jsonrpc: JsonRpcVersionSchema,
    id: JsonRpcIdSchema,
    method: z.literal("session/prompt"),
    params: z
      .object({
        sessionId: z.string().min(1),
        prompt: z.array(AcpContentBlockSchema).min(1),
      })
      .strict(),
  })
  .strict();
export type AcpSessionPromptRequest = z.infer<
  typeof AcpSessionPromptRequestSchema
>;

export const AcpStopReasonSchema = z.enum([
  "end_turn",
  "max_tokens",
  "cancelled",
  "refusal",
  "error",
]);
export type AcpStopReason = z.infer<typeof AcpStopReasonSchema>;

export const AcpSessionPromptResultSchema = z
  .object({
    stopReason: AcpStopReasonSchema,
  })
  .strict();
export type AcpSessionPromptResult = z.infer<typeof AcpSessionPromptResultSchema>;

export const AcpPlanEntrySchema = z
  .object({
    content: z.string().min(1),
    priority: z.enum(["low", "medium", "high"]).optional(),
    status: z.enum(["pending", "in_progress", "completed"]),
  })
  .strict();
export type AcpPlanEntry = z.infer<typeof AcpPlanEntrySchema>;

export const AcpSessionUpdateKindSchema = z.enum([
  "agent_thought_chunk",
  "agent_message_chunk",
  "plan",
  "tool_call",
  "tool_call_update",
  "diff",
  "status",
]);
export type AcpSessionUpdateKind = z.infer<typeof AcpSessionUpdateKindSchema>;

export const AcpSessionUpdateNotificationSchema = z
  .object({
    jsonrpc: JsonRpcVersionSchema,
    method: z.literal("session/update"),
    params: z
      .object({
        sessionId: z.string().min(1),
        update: z
          .object({
            sessionUpdate: AcpSessionUpdateKindSchema,
            content: AcpContentBlockSchema.optional(),
            entries: z.array(AcpPlanEntrySchema).optional(),
            toolCallId: z.string().optional(),
            title: z.string().optional(),
            status: z.string().optional(),
            rawInput: z.unknown().optional(),
            rawOutput: z.unknown().optional(),
            diff: z.string().optional(),
          })
          .passthrough(),
      })
      .strict(),
  })
  .strict();
export type AcpSessionUpdateNotification = z.infer<
  typeof AcpSessionUpdateNotificationSchema
>;

export const AcpPermissionOptionKindSchema = z.enum([
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
]);
export type AcpPermissionOptionKind = z.infer<
  typeof AcpPermissionOptionKindSchema
>;

export const AcpPermissionOptionSchema = z
  .object({
    optionId: z.string().min(1),
    name: z.string().min(1),
    kind: AcpPermissionOptionKindSchema,
  })
  .strict();
export type AcpPermissionOption = z.infer<typeof AcpPermissionOptionSchema>;

export const AcpSessionRequestPermissionRequestSchema = z
  .object({
    jsonrpc: JsonRpcVersionSchema,
    id: JsonRpcIdSchema,
    method: z.literal("session/request_permission"),
    params: z
      .object({
        sessionId: z.string().min(1),
        toolCall: z
          .object({
            toolCallId: z.string().min(1),
            title: z.string().min(1),
            kind: z.string().optional(),
            rawInput: z.unknown().optional(),
          })
          .strict(),
        options: z.array(AcpPermissionOptionSchema).min(1),
        reason: z.string().optional(),
      })
      .strict(),
  })
  .strict();
export type AcpSessionRequestPermissionRequest = z.infer<
  typeof AcpSessionRequestPermissionRequestSchema
>;

export const AcpSessionRequestPermissionResultSchema = z
  .object({
    outcome: z
      .object({
        outcome: z.enum(["selected", "cancelled"]),
        optionId: z.string().min(1).optional(),
      })
      .strict(),
  })
  .strict();
export type AcpSessionRequestPermissionResult = z.infer<
  typeof AcpSessionRequestPermissionResultSchema
>;

export const JsonRpcResponseSchema = z
  .object({
    jsonrpc: JsonRpcVersionSchema,
    id: JsonRpcIdSchema,
    result: z.unknown().optional(),
    error: JsonRpcErrorSchema.optional(),
  })
  .strict()
  .refine(
    (msg) => (msg.result !== undefined) !== (msg.error !== undefined),
    "JSON-RPC 2.0 response must contain exactly one of result or error"
  );
export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;

export const AcpCoreMessageSchema = z.discriminatedUnion("method", [
  AcpInitializeRequestSchema,
  AcpSessionNewRequestSchema,
  AcpSessionLoadRequestSchema,
  AcpSessionPromptRequestSchema,
  AcpSessionUpdateNotificationSchema,
  AcpSessionRequestPermissionRequestSchema,
]);
export type AcpCoreMessage = z.infer<typeof AcpCoreMessageSchema>;

export const MachinePresetSchema = z.enum([
  "code-cpu",
  "gpu-render",
  "desktop-gpu",
]);
export type MachinePreset = z.infer<typeof MachinePresetSchema>;

export const DefaultAgentKindSchema = z.enum([
  "claude-code",
  "codex",
  "antigravity",
]);
export type DefaultAgentKind = z.infer<typeof DefaultAgentKindSchema>;

export const ProjectSchema = z
  .object({
    schema_version: SchemaVersionSchema.optional(),
    project_id: IdentifierSchema,
    tenant_id: TenantIdSchema,
    name: z.string().min(1).max(128),
    slug: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Invalid project slug"),
    description: z.string().max(1024).optional(),
    default_machine_preset: MachinePresetSchema,
    default_agent: DefaultAgentKindSchema,
    repos: z.array(ProjectRepoMountSchema),
    created_at: IsoTimestampSchema,
    updated_at: IsoTimestampSchema,
  })
  .strict();
export type Project = z.infer<typeof ProjectSchema>;

export const CredentialProviderSchema = z.enum([
  "anthropic",
  "openai",
  "google",
]);
export type CredentialProvider = z.infer<typeof CredentialProviderSchema>;

export const CredentialAuthModeSchema = z.enum([
  "api_key",
  "oauth_token",
  "auth_bundle",
]);
export type CredentialAuthMode = z.infer<typeof CredentialAuthModeSchema>;

export const CredentialStatusSchema = z.enum([
  "active",
  "rate_limited",
  "expired",
]);
export type CredentialStatus = z.infer<typeof CredentialStatusSchema>;

export const CredentialProfileMetadataSchema = z
  .object({
    credential_id: IdentifierSchema,
    provider: CredentialProviderSchema,
    label: z.string().min(1).max(128),
    auth_mode: CredentialAuthModeSchema,
    is_default: z.boolean(),
    last4: z.string().min(1).max(8).optional(),
    updated_at: IsoTimestampSchema,
    active_workers: z.number().int().min(0).optional(),
    status: CredentialStatusSchema.optional(),
  })
  .strict();
export type CredentialProfileMetadata = z.infer<
  typeof CredentialProfileMetadataSchema
>;

export const CreateCredentialRequestSchema = z
  .object({
    provider: CredentialProviderSchema,
    label: z.string().min(1).max(128),
    auth_mode: CredentialAuthModeSchema,
    secret_value: z.string().min(1).optional(),
    auth_bundle_json: z.string().min(2).optional(),
    is_default: z.boolean().optional(),
  })
  .strict()
  .superRefine((req, ctx) => {
    if (req.auth_mode === "auth_bundle") {
      if (!req.auth_bundle_json) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["auth_bundle_json"],
          message: "auth_bundle_json is required when auth_mode is auth_bundle",
        });
        return;
      }
      try {
        JSON.parse(req.auth_bundle_json);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["auth_bundle_json"],
          message: "auth_bundle_json must be valid JSON",
        });
      }
    } else if (!req.secret_value) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["secret_value"],
        message: "secret_value is required for api_key and oauth_token modes",
      });
    }
  });
export type CreateCredentialRequest = z.infer<
  typeof CreateCredentialRequestSchema
>;

export const GitHubAccountTypeSchema = z.enum(["User", "Organization"]);
export type GitHubAccountType = z.infer<typeof GitHubAccountTypeSchema>;

export const GitHubRepositorySelectionSchema = z.enum(["all", "selected"]);
export type GitHubRepositorySelection = z.infer<
  typeof GitHubRepositorySelectionSchema
>;

export const GitHubInstallationRecordSchema = z
  .object({
    installation_id: z.number().int().positive(),
    tenant_id: TenantIdSchema,
    account_login: z.string().min(1).max(128),
    account_type: GitHubAccountTypeSchema,
    repository_selection: GitHubRepositorySelectionSchema,
    installed_at: IsoTimestampSchema,
    updated_at: IsoTimestampSchema,
  })
  .strict();
export type GitHubInstallationRecord = z.infer<
  typeof GitHubInstallationRecordSchema
>;

export const GitHubConnectionStatusSchema = z
  .object({
    app_configured: z.boolean(),
    app_slug: z.string().min(1).max(128).optional(),
    install_url: z.string().url().optional(),
    installations: z.array(GitHubInstallationRecordSchema),
    pat_configured: z.boolean(),
    pat_last4: z.string().min(1).max(8).optional(),
  })
  .strict();
export type GitHubConnectionStatus = z.infer<
  typeof GitHubConnectionStatusSchema
>;

export const GitHubCallbackRequestSchema = z
  .object({
    code: z.string().min(1),
    installation_id: z.number().int().positive(),
    setup_action: z.string().min(1).max(64).optional(),
  })
  .strict();
export type GitHubCallbackRequest = z.infer<typeof GitHubCallbackRequestSchema>;
