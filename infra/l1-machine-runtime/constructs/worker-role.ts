import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface WorkerInstanceIdentityProps {
  readonly stateBucket: s3.IBucket;
  readonly artifactsBucket: s3.IBucket;
  readonly encryptionKey: kms.IKey;
  readonly permissionsBoundary?: iam.IManagedPolicy;
}

/**
 * Strict least-privilege IAM Role and EC2 Instance Profile for L1 Worker machines.
 *
 * Allowed:
 * - `AmazonSSMManagedInstanceCore` (zero-SSH Session Manager & Run Command)
 * - S3 state & artifacts read/write scoped strictly to `${aws:PrincipalTag/TenantId}/*`
 * - KMS Decrypt/GenerateDataKey strictly via S3 in this region
 * - CloudWatch Logs writes under `/exorig/workers/*`
 *
 * Explicitly DENIED (defense-in-depth):
 * - `ec2:RunInstances`, `ec2:StartInstances`, `ec2:StopInstances`, `ec2:TerminateInstances`
 * - `iam:*`, `sts:AssumeRole`, `organizations:*`
 * - Billing / Cost Explorer / Budgets APIs (`aws-portal:*`, `ce:*`, `budgets:*`, `cur:*`, `billing:*`)
 * - Cross-tenant S3 prefix access
 */
export class WorkerInstanceIdentity extends Construct {
  public readonly role: iam.Role;
  public readonly instanceProfile: iam.InstanceProfile;

  constructor(scope: Construct, id: string, props: WorkerInstanceIdentityProps) {
    super(scope, id);

    const stack = cdk.Stack.of(this);

    this.role = new iam.Role(this, 'WorkerRole', {
      roleName: `exorig-l1-worker-role-${stack.region}`,
      description: 'Strict least-privilege EC2 instance role for ExoRig L1 compute workers',
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      permissionsBoundary: props.permissionsBoundary,
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });

    this.role.addToPolicy(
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
    );

    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowTenantScopedS3StateAndArtifacts',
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
    );

    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowKmsViaS3Only',
        effect: iam.Effect.ALLOW,
        actions: ['kms:Decrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'],
        resources: [props.encryptionKey.keyArn],
        conditions: {
          Null: {
            'aws:PrincipalTag/TenantId': 'false',
          },
          StringEquals: {
            'kms:ViaService': `s3.${stack.region}.amazonaws.com`,
          },
        },
      }),
    );

    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowWorkerSidecarLogShipping',
        effect: iam.Effect.ALLOW,
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [
          `arn:${stack.partition}:logs:${stack.region}:${stack.account}:log-group:/exorig/workers/*:log-stream:*`,
        ],
      }),
    );

    // Read-only ECR image pull strictly scoped to ExoRig repositories in this account/region
    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowWorkerEcrAuthToken',
        effect: iam.Effect.ALLOW,
        actions: ['ecr:GetAuthorizationToken'],
        resources: ['*'],
      }),
    );

    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowWorkerPullExorigEcrImages',
        effect: iam.Effect.ALLOW,
        actions: [
          'ecr:BatchCheckLayerAvailability',
          'ecr:GetDownloadUrlForLayer',
          'ecr:BatchGetImage',
        ],
        resources: [
          `arn:${stack.partition}:ecr:${stack.region}:${stack.account}:repository/exorig/*`,
        ],
      }),
    );

    // Explicit defense-in-depth Deny: NO compute spawning, NO IAM, NO billing, NO cross-tenant S3.
    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyComputeProvisioningIamAndBilling',
        effect: iam.Effect.DENY,
        actions: [
          'ec2:RunInstances',
          'ec2:StartInstances',
          'ec2:StopInstances',
          'ec2:TerminateInstances',
          'ec2:CreateLaunchTemplate*',
          'ec2:ModifyInstanceAttribute',
          'iam:*',
          'sts:AssumeRole',
          'organizations:*',
          'aws-portal:*',
          'ce:*',
          'budgets:*',
          'cur:*',
          'billing:*',
        ],
        resources: ['*'],
      }),
    );

    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyCrossTenantS3Objects',
        effect: iam.Effect.DENY,
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        notResources: [
          `${props.stateBucket.bucketArn}/\${aws:PrincipalTag/TenantId}/*`,
          `${props.artifactsBucket.bucketArn}/\${aws:PrincipalTag/TenantId}/*`,
        ],
      }),
    );

    // Explicit defense-in-depth Deny: NO worker EC2 can ever access Hub tool-connector secrets.
    this.role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DenyToolConnectorSecretsAccess',
        effect: iam.Effect.DENY,
        actions: ['secretsmanager:*'],
        resources: [
          `arn:${stack.partition}:secretsmanager:${stack.region}:${stack.account}:secret:exorig/tool-connectors/*`,
        ],
      }),
    );

    this.instanceProfile = new iam.InstanceProfile(this, 'WorkerInstanceProfile', {
      instanceProfileName: `exorig-l1-worker-profile-${stack.region}`,
      role: this.role,
    });
  }
}
