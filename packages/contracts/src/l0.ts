import { z } from "zod";
import {
  IdentifierSchema,
  IsoTimestampSchema,
  ResourceTagsSchema,
  S3UriSchema,
  SchemaVersionSchema,
  TenantIdSchema,
} from "./common.js";

export const IsolationModeSchema = z.enum([
  "single-account-bridge",
  "aws-organizations",
  "byoc",
]);
export type IsolationMode = z.infer<typeof IsolationModeSchema>;

export const BudgetPolicySchema = z
  .object({
    tenant_id: TenantIdSchema,
    budget_usd_monthly: z.number().positive(),
    warning_threshold_pct: z.number().min(1).max(100).default(80),
    hard_stop_threshold_pct: z.number().min(1).max(100).default(100),
    max_concurrent_machines: z.number().int().min(1),
    enforce_hard_stop: z.boolean().default(true),
  })
  .strict();
export type BudgetPolicy = z.infer<typeof BudgetPolicySchema>;

export const TenantContextSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    tenant_id: TenantIdSchema,
    display_name: z.string().min(1).max(128).optional(),
    isolation_mode: IsolationModeSchema,
    aws_account_id: z.string().regex(/^[0-9]{12}$/),
    aws_region: z.string().min(1),
    vpc_id: z.string().min(1),
    security_group_id: z.string().min(1),
    iam_role_arn: z.string().min(1),
    s3_prefix: S3UriSchema,
    secrets_prefix: z.string().min(1),
    budget_policy: BudgetPolicySchema,
    tags: ResourceTagsSchema.optional(),
    created_at: IsoTimestampSchema,
  })
  .strict();
export type TenantContext = z.infer<typeof TenantContextSchema>;

export const RealtimeUsageSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    tenant_id: TenantIdSchema,
    billing_period: z.string().regex(/^[0-9]{4}-[0-9]{2}$/),
    spent_usd: z.number().min(0),
    budget_usd_monthly: z.number().positive(),
    utilization_pct: z.number().min(0),
    running_machines: z.number().int().min(0),
    max_concurrent_machines: z.number().int().min(1),
    quota_remaining_usd: z.number().min(0),
    warning_triggered: z.boolean().optional(),
    hard_stop_triggered: z.boolean().optional(),
    computed_at: IsoTimestampSchema,
  })
  .strict();
export type RealtimeUsage = z.infer<typeof RealtimeUsageSchema>;

export const HardStopActionSchema = z.enum(["snapshot_and_stop", "terminate_all"]);
export type HardStopAction = z.infer<typeof HardStopActionSchema>;

export const BudgetHardStopEventSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    event_id: IdentifierSchema,
    event_type: z.literal("budget.hard_stop"),
    tenant_id: TenantIdSchema,
    spent_usd: z.number().min(0),
    budget_usd_monthly: z.number().positive(),
    utilization_pct: z.number().min(0),
    action: HardStopActionSchema,
    affected_machine_ids: z.array(IdentifierSchema),
    reason: z.string().min(1),
    triggered_at: IsoTimestampSchema,
  })
  .strict();
export type BudgetHardStopEvent = z.infer<typeof BudgetHardStopEventSchema>;

export const BootstrapWorkspaceRequestSchema = z
  .object({
    workspace_name: z.string().min(1).max(128),
    budget_usd_monthly: z.number().positive(),
    max_concurrent_machines: z.number().int().min(1),
  })
  .strict();
export type BootstrapWorkspaceRequest = z.infer<
  typeof BootstrapWorkspaceRequestSchema
>;
