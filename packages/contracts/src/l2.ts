import { z } from "zod";
import {
  IdentifierSchema,
  IsoTimestampSchema,
  S3UriSchema,
  SchemaVersionSchema,
  TenantIdSchema,
} from "./common.js";

export const VcsDriverKindSchema = z.enum(["lore", "memory"]);
export type VcsDriverKind = z.infer<typeof VcsDriverKindSchema>;

export const WorkspaceRepoSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    repo_id: IdentifierSchema,
    tenant_id: TenantIdSchema,
    name: z.string().min(1).max(128),
    driver: VcsDriverKindSchema,
    default_branch: z.string().min(1).default("main"),
    endpoint_url: z.string().url(),
    blob_bucket_uri: S3UriSchema,
    external_git_url: z.string().min(1).optional(),
    created_at: IsoTimestampSchema,
  })
  .strict();
export type WorkspaceRepo = z.infer<typeof WorkspaceRepoSchema>;

export const LeaseLockSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    lock_id: IdentifierSchema,
    tenant_id: TenantIdSchema,
    repo_id: IdentifierSchema,
    branch: z.string().min(1),
    worker_id: IdentifierSchema,
    task_id: IdentifierSchema,
    paths: z.array(z.string().min(1)).min(1),
    ttl_seconds: z.number().int().min(1),
    acquired_at: IsoTimestampSchema,
    renewed_at: IsoTimestampSchema.optional(),
    expires_at: IsoTimestampSchema,
  })
  .strict();
export type LeaseLock = z.infer<typeof LeaseLockSchema>;

export const LeaseConflictSchema = z
  .object({
    error_code: z.literal("LEASE_CONFLICT"),
    repo_id: IdentifierSchema,
    branch: z.string().min(1),
    path: z.string().min(1),
    requested_by_worker_id: IdentifierSchema,
    holder_worker_id: IdentifierSchema,
    holder_task_id: IdentifierSchema,
    holder_lock_id: IdentifierSchema,
    expires_at: IsoTimestampSchema,
    message: z.string().min(1),
  })
  .strict();
export type LeaseConflict = z.infer<typeof LeaseConflictSchema>;

export const TestStatusSchema = z.enum([
  "pending",
  "running",
  "passed",
  "failed",
  "skipped",
]);
export type TestStatus = z.infer<typeof TestStatusSchema>;

export const SemanticCheckpointSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    checkpoint_id: IdentifierSchema,
    tenant_id: TenantIdSchema,
    repo_id: IdentifierSchema,
    branch: z.string().min(1),
    revision: z.string().min(1),
    task_id: IdentifierSchema,
    worker_id: IdentifierSchema.optional(),
    intent: z.string().optional(),
    summary: z.string().min(1),
    test_status: TestStatusSchema,
    preview_urls: z.array(z.string().url()),
    artifact_uris: z.array(S3UriSchema).optional(),
    created_at: IsoTimestampSchema,
  })
  .strict();
export type SemanticCheckpoint = z.infer<typeof SemanticCheckpointSchema>;

export const LargeFilePolicySchema = z.enum([
  "inline",
  "git-lfs",
  "manifest-pointer",
]);
export type LargeFilePolicy = z.infer<typeof LargeFilePolicySchema>;

export const ExportBranchSchema = z
  .string()
  .regex(
    /^exorig\/cp-[A-Za-z0-9._-]+$/,
    "export_branch must use dedicated exorig/cp-* prefix and never target main"
  );

export const GitBridgeImportRequestSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    tenant_id: TenantIdSchema,
    repo_id: IdentifierSchema,
    git_url: z.string().min(1),
    ref: z.string().min(1),
    target_branch: z.string().min(1).optional(),
    requested_by: IdentifierSchema.optional(),
  })
  .strict();
export type GitBridgeImportRequest = z.infer<typeof GitBridgeImportRequestSchema>;

export const GitBridgeImportResultSchema = z
  .object({
    import_id: IdentifierSchema,
    repo_id: IdentifierSchema,
    target_branch: z.string().min(1),
    revision: z.string().min(1),
    imported_files_count: z.number().int().min(0),
    completed_at: IsoTimestampSchema,
  })
  .strict();
export type GitBridgeImportResult = z.infer<typeof GitBridgeImportResultSchema>;

export const GitBridgeExportRequestSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    tenant_id: TenantIdSchema,
    repo_id: IdentifierSchema,
    checkpoint_id: IdentifierSchema,
    target_git_url: z.string().min(1),
    base_branch: z.string().min(1).default("main").optional(),
    export_branch: ExportBranchSchema.optional(),
    large_file_policy: LargeFilePolicySchema,
    pr_title: z.string().min(1).optional(),
    pr_body: z.string().optional(),
    create_pull_request: z.boolean().default(true).optional(),
  })
  .strict();
export type GitBridgeExportRequest = z.infer<typeof GitBridgeExportRequestSchema>;

export const GitBridgeExportResultSchema = z
  .object({
    export_id: IdentifierSchema,
    checkpoint_id: IdentifierSchema,
    export_branch: ExportBranchSchema,
    commit_sha: z.string().min(7),
    large_file_policy: LargeFilePolicySchema,
    manifest_uri: S3UriSchema.optional(),
    pull_request_url: z.string().url().optional(),
    completed_at: IsoTimestampSchema,
  })
  .strict();
export type GitBridgeExportResult = z.infer<typeof GitBridgeExportResultSchema>;
