import { z } from "zod";

export const CONTRACT_SCHEMA_VERSION = "1.0" as const;

export const SchemaVersionSchema = z.literal(CONTRACT_SCHEMA_VERSION);
export type SchemaVersion = z.infer<typeof SchemaVersionSchema>;

export const TenantIdSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]{1,63}$/, "Invalid tenant_id format");
export type TenantId = z.infer<typeof TenantIdSchema>;

export const IdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/, "Invalid identifier format");
export type Identifier = z.infer<typeof IdentifierSchema>;

export const IsoTimestampSchema = z.string().datetime({ offset: true });
export type IsoTimestamp = z.infer<typeof IsoTimestampSchema>;

export const S3UriSchema = z
  .string()
  .regex(/^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](\/.*)?$/, "Invalid S3 URI");
export type S3Uri = z.infer<typeof S3UriSchema>;

export const ResourceTagsSchema = z.record(z.string(), z.string().max(256));
export type ResourceTags = z.infer<typeof ResourceTagsSchema>;

export const ErrorPayloadSchema = z
  .object({
    code: z.string().min(1),
    message: z.string().min(1),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type ErrorPayload = z.infer<typeof ErrorPayloadSchema>;
