import { z } from "zod";
import {
  IdentifierSchema,
  IsoTimestampSchema,
  ResourceTagsSchema,
  SchemaVersionSchema,
  TenantIdSchema,
} from "./common.js";

export const MachineProviderSchema = z.enum([
  "aws-ec2",
  "modal",
  "bare-metal",
  "mock",
]);
export type MachineProvider = z.infer<typeof MachineProviderSchema>;

export const MachineProviderKindSchema = z.enum(["auto", "aws-ec2", "modal"]);
export type MachineProviderKind = z.infer<typeof MachineProviderKindSchema>;

export const ActualMachineProviderSchema = z.enum([
  "aws-ec2",
  "modal",
  "mock",
]);
export type ActualMachineProvider = z.infer<typeof ActualMachineProviderSchema>;

export const MachineOSSchema = z.enum(["windows", "linux"]);
export type MachineOS = z.infer<typeof MachineOSSchema>;

export const ComputeProfileSchema = z.enum([
  "cpu-small",
  "cpu-large",
  "gpu-l4",
  "gpu-a10g",
]);
export type ComputeProfile = z.infer<typeof ComputeProfileSchema>;

export const DisplayModeSchema = z.enum(["headless", "virtual-gui"]);
export type DisplayMode = z.infer<typeof DisplayModeSchema>;

export const PricingModelSchema = z.enum(["spot", "on-demand"]);
export type PricingModel = z.infer<typeof PricingModelSchema>;

export const MachineStateSchema = z.enum([
  "provisioning",
  "running",
  "stopping",
  "stopped",
  "snapshotting",
  "terminating",
  "terminated",
  "failed",
]);
export type MachineState = z.infer<typeof MachineStateSchema>;

export const MachineSpecSchema = z
  .object({
    os: MachineOSSchema,
    compute: ComputeProfileSchema,
    display: DisplayModeSchema,
    scratch_nvme: z.boolean(),
    pricing: PricingModelSchema,
    image_id: z.string().min(1),
    ttl_idle_minutes: z.number().int().min(1).default(20),
    ttl_max_minutes: z.number().int().min(1).default(240),
    provider: MachineProviderKindSchema.optional(),
    labels: ResourceTagsSchema.optional(),
  })
  .strict();
export type MachineSpec = z.infer<typeof MachineSpecSchema>;

export const MachineRecordSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    machine_id: IdentifierSchema,
    tenant_id: TenantIdSchema,
    provider: MachineProviderSchema,
    actual_provider: ActualMachineProviderSchema.optional(),
    routing_reason: z.string().min(1).max(256).optional(),
    provider_instance_id: z.string().min(1),
    spec: MachineSpecSchema,
    state: MachineStateSchema,
    private_ip: z.string().min(1).optional(),
    hourly_rate_usd: z.number().min(0).optional(),
    worker_id: IdentifierSchema.optional(),
    created_at: IsoTimestampSchema,
    last_active_at: IsoTimestampSchema,
    expires_at: IsoTimestampSchema,
    terminated_at: IsoTimestampSchema.optional(),
  })
  .strict();
export type MachineRecord = z.infer<typeof MachineRecordSchema>;

export const ExecSessionSchema = z.enum(["shell", "gui"]);
export type ExecSession = z.infer<typeof ExecSessionSchema>;

export const ExecRequestSchema = z
  .object({
    machine_id: IdentifierSchema,
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    session: ExecSessionSchema,
    cwd: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
    timeout_seconds: z.number().int().min(1).max(3600).default(300).optional(),
  })
  .strict();
export type ExecRequest = z.infer<typeof ExecRequestSchema>;

export const ExecResultSchema = z
  .object({
    machine_id: IdentifierSchema,
    exit_code: z.number().int(),
    stdout: z.string(),
    stderr: z.string(),
    duration_ms: z.number().int().min(0),
    timed_out: z.boolean(),
    completed_at: IsoTimestampSchema,
  })
  .strict();
export type ExecResult = z.infer<typeof ExecResultSchema>;

export const DisplayStreamProtocolSchema = z.enum(["nice-dcv"]);
export type DisplayStreamProtocol = z.infer<typeof DisplayStreamProtocolSchema>;

export const DisplayStreamTicketSchema = z
  .object({
    schema_version: SchemaVersionSchema,
    ticket_id: IdentifierSchema,
    machine_id: IdentifierSchema,
    tenant_id: TenantIdSchema,
    protocol: DisplayStreamProtocolSchema,
    stream_url: z.string().url(),
    auth_token: z.string().min(1),
    ttl_minutes: z.number().int().min(1).max(240).default(30),
    max_bitrate_kbps: z.number().int().min(500).optional(),
    issued_at: IsoTimestampSchema,
    expires_at: IsoTimestampSchema,
  })
  .strict();
export type DisplayStreamTicket = z.infer<typeof DisplayStreamTicketSchema>;

export interface MachineProviderClient {
  readonly provider: MachineProvider;
  spawn(tenantId: string, spec: MachineSpec): Promise<MachineRecord>;
  exec(request: ExecRequest): Promise<ExecResult>;
  screenshot(machineId: string): Promise<Uint8Array>;
  recordScreen(machineId: string, seconds: number): Promise<string>;
  getDisplayStreamUrl(
    machineId: string,
    options?: { ttl_minutes?: number; max_bitrate_kbps?: number }
  ): Promise<DisplayStreamTicket>;
  stop(machineId: string): Promise<void>;
  destroy(machineId: string): Promise<void>;
}
