import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export const TENANT_SECRETS_PREFIX = 'exorig/tenants';

export interface TenantIsolationProps {
  readonly stateBucket: s3.IBucket;
  readonly artifactsBucket: s3.IBucket;
  readonly encryptionKey: kms.IKey;
}

export interface TenantScopedRoleProps {
  readonly tenantId: string;
  readonly assumedBy: iam.IPrincipal;
  readonly allowSecretRead?: boolean;
  readonly description?: string;
}

/**
 * Multi-tenant IAM ABAC & Secrets Manager prefix boundary construct.
 *
 * Enforces strict tenant isolation using `aws:PrincipalTag/TenantId`:
 * - S3 access scoped strictly to `{bucket}/${aws:PrincipalTag/TenantId}/*`
 * - Secrets Manager access scoped strictly to `exorig/tenants/${aws:PrincipalTag/TenantId}/*`
 * - Explicit `Null: { 'aws:PrincipalTag/TenantId': 'false' }` guard preventing untagged access
 * - Permissions boundary blocking IAM escalation, billing APIs, and unauthorized EC2 launches
 */
export class TenantIsolationBoundary extends Construct {
  public readonly tenantAbacPolicy: iam.ManagedPolicy;
  public readonly tenantPermissionsBoundary: iam.ManagedPolicy;
  private readonly stateBucket: s3.IBucket;
  private readonly artifactsBucket: s3.IBucket;
  private readonly encryptionKey: kms.IKey;

  constructor(scope: Construct, id: string, props: TenantIsolationProps) {
    super(scope, id);

    this.stateBucket = props.stateBucket;
    this.artifactsBucket = props.artifactsBucket;
    this.encryptionKey = props.encryptionKey;

    const stack = cdk.Stack.of(this);
    const tenantSecretsArnPattern = `arn:${stack.partition}:secretsmanager:${stack.region}:${stack.account}:secret:${TENANT_SECRETS_PREFIX}/\${aws:PrincipalTag/TenantId}/*`;
    const allTenantSecretsArnPattern = `arn:${stack.partition}:secretsmanager:${stack.region}:${stack.account}:secret:${TENANT_SECRETS_PREFIX}/*`;

    this.tenantAbacPolicy = new iam.ManagedPolicy(this, 'TenantAbacPolicy', {
      managedPolicyName: `exorig-l0-tenant-abac-${stack.region}`,
      description: 'ABAC policy scoping S3 and Secrets Manager access to principal TenantId tag',
      statements: [
        new iam.PolicyStatement({
          sid: 'AllowTenantScopedS3List',
          effect: iam.Effect.ALLOW,
          actions: ['s3:ListBucket'],
          resources: [props.stateBucket.bucketArn, props.artifactsBucket.bucketArn],
          conditions: {
            StringLike: {
              's3:prefix': ['${aws:PrincipalTag/TenantId}/*'],
            },
            Null: {
              'aws:PrincipalTag/TenantId': 'false',
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'AllowTenantScopedS3ObjectAccess',
          effect: iam.Effect.ALLOW,
          actions: [
            's3:GetObject',
            's3:PutObject',
            's3:DeleteObject',
            's3:AbortMultipartUpload',
            's3:ListMultipartUploadParts',
          ],
          resources: [
            `${props.stateBucket.bucketArn}/\${aws:PrincipalTag/TenantId}/*`,
            `${props.artifactsBucket.bucketArn}/\${aws:PrincipalTag/TenantId}/*`,
          ],
          conditions: {
            Null: {
              'aws:PrincipalTag/TenantId': 'false',
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'AllowTenantScopedSecretsRead',
          effect: iam.Effect.ALLOW,
          actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
          resources: [tenantSecretsArnPattern],
          conditions: {
            Null: {
              'aws:PrincipalTag/TenantId': 'false',
            },
            StringEquals: {
              'aws:ResourceTag/TenantId': '${aws:PrincipalTag/TenantId}',
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'AllowTenantKmsViaS3AndSecrets',
          effect: iam.Effect.ALLOW,
          actions: ['kms:Decrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'],
          resources: [props.encryptionKey.keyArn],
          conditions: {
            Null: {
              'aws:PrincipalTag/TenantId': 'false',
            },
            StringEquals: {
              'kms:ViaService': [
                `s3.${stack.region}.amazonaws.com`,
                `secretsmanager.${stack.region}.amazonaws.com`,
              ],
            },
          },
        }),
        new iam.PolicyStatement({
          sid: 'DenyCrossTenantSecretsAccess',
          effect: iam.Effect.DENY,
          actions: ['secretsmanager:*'],
          resources: [allTenantSecretsArnPattern],
          conditions: {
            StringNotEquals: {
              'aws:ResourceTag/TenantId': '${aws:PrincipalTag/TenantId}',
            },
          },
        }),
      ],
    });

    this.tenantPermissionsBoundary = new iam.ManagedPolicy(this, 'TenantPermissionsBoundary', {
      managedPolicyName: `exorig-l0-tenant-boundary-${stack.region}`,
      description: 'Maximum permissions boundary for tenant-scoped principals',
      statements: [
        new iam.PolicyStatement({
          sid: 'AllowScopedTenantServices',
          effect: iam.Effect.ALLOW,
          actions: [
            's3:ListBucket',
            's3:GetObject',
            's3:PutObject',
            's3:DeleteObject',
            's3:AbortMultipartUpload',
            's3:ListMultipartUploadParts',
            'secretsmanager:GetSecretValue',
            'secretsmanager:DescribeSecret',
            'kms:Decrypt',
            'kms:GenerateDataKey',
            'kms:DescribeKey',
            'ssm:UpdateInstanceInformation',
            'ssmmessages:*',
            'ec2messages:*',
            'logs:CreateLogStream',
            'logs:PutLogEvents',
            'ecr:GetAuthorizationToken',
            'ecr:BatchCheckLayerAvailability',
            'ecr:GetDownloadUrlForLayer',
            'ecr:BatchGetImage',
          ],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          sid: 'DenyPrivilegeEscalationAndComputeProvisioning',
          effect: iam.Effect.DENY,
          actions: [
            'iam:*',
            'sts:AssumeRole',
            'organizations:*',
            'ec2:RunInstances',
            'ec2:StartInstances',
            'ec2:StopInstances',
            'ec2:TerminateInstances',
            'ec2:CreateLaunchTemplate*',
            'aws-portal:*',
            'ce:*',
            'budgets:*',
            'cur:*',
            'billing:*',
          ],
          resources: ['*'],
        }),
        new iam.PolicyStatement({
          sid: 'DenySecretsOutsideTenantPrefix',
          effect: iam.Effect.DENY,
          actions: ['secretsmanager:*'],
          notResources: [tenantSecretsArnPattern],
        }),
      ],
    });
  }

  /**
   * Builds a static secret prefix string for a specific tenant:
   * `exorig/tenants/{tenantId}/`
   */
  public static secretPrefixForTenant(tenantId: string): string {
    return `${TENANT_SECRETS_PREFIX}/${tenantId}/`;
  }

  /**
   * Mints a dedicated per-tenant IAM role tagged with `TenantId` and constrained
   * by the L0 permissions boundary and Secrets Manager prefix boundary.
   */
  public createTenantRole(scope: Construct, id: string, props: TenantScopedRoleProps): iam.Role {
    const stack = cdk.Stack.of(this);
    const role = new iam.Role(scope, id, {
      assumedBy: props.assumedBy,
      description: props.description ?? `Tenant-scoped role for ${props.tenantId}`,
      permissionsBoundary: this.tenantPermissionsBoundary,
    });

    cdk.Tags.of(role).add('TenantId', props.tenantId);
    cdk.Tags.of(role).add('Project', 'exorig');
    cdk.Tags.of(role).add('Layer', 'L0');

    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowOwnTenantS3List',
        effect: iam.Effect.ALLOW,
        actions: ['s3:ListBucket'],
        resources: [this.stateBucket.bucketArn, this.artifactsBucket.bucketArn],
        conditions: {
          StringLike: {
            's3:prefix': [`${props.tenantId}/*`],
          },
        },
      }),
    );

    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowOwnTenantS3Objects',
        effect: iam.Effect.ALLOW,
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        resources: [
          `${this.stateBucket.bucketArn}/${props.tenantId}/*`,
          `${this.artifactsBucket.bucketArn}/${props.tenantId}/*`,
        ],
      }),
    );

    if (props.allowSecretRead ?? true) {
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'AllowOwnTenantSecrets',
          effect: iam.Effect.ALLOW,
          actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
          resources: [
            `arn:${stack.partition}:secretsmanager:${stack.region}:${stack.account}:secret:${TENANT_SECRETS_PREFIX}/${props.tenantId}/*`,
          ],
          conditions: {
            StringEquals: {
              'aws:ResourceTag/TenantId': props.tenantId,
            },
          },
        }),
      );
    }

    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowOwnTenantKms',
        effect: iam.Effect.ALLOW,
        actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
        resources: [this.encryptionKey.keyArn],
        conditions: {
          StringEquals: {
            'kms:ViaService': [
              `s3.${stack.region}.amazonaws.com`,
              `secretsmanager.${stack.region}.amazonaws.com`,
            ],
          },
        },
      }),
    );

    return role;
  }
}
