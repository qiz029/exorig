import * as cdk from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';
import { SubstrateAuth, SubstrateAuthProps } from './constructs/auth';
import { RealtimeBudgetGuard } from './constructs/budget-guard';
import { SubstrateNetwork, SubstrateNetworkProps } from './constructs/network';
import { SubstrateStorage } from './constructs/storage';
import { TenantIsolationBoundary, TENANT_SECRETS_PREFIX } from './constructs/tenant-isolation';

export interface ExorigL0SubstrateStackProps extends cdk.StackProps {
  readonly network?: SubstrateNetworkProps;
  readonly auth?: SubstrateAuthProps;
  /**
   * Removal policy for stateful L0 resources (KMS, S3, DynamoDB, Cognito).
   * @default RemovalPolicy.RETAIN
   */
  readonly removalPolicy?: cdk.RemovalPolicy;
}

/**
 * L0 Cloud Substrate Stack (`ExorigL0SubstrateStack`).
 *
 * Pure multi-tenant cloud foundation:
 * - VPC with FREE S3 & DynamoDB Gateway Endpoints (0 NAT Gateways by default)
 * - Amazon Cognito User Pool (OIDC) with Web SPA (PKCE) & CLI clients + `custom:tenant_id`
 * - KMS-encrypted S3 Buckets (enforceSSL) & PAY_PER_REQUEST DynamoDB tables (TTL on leases)
 * - Per-tenant IAM/ABAC boundary & Secrets Manager prefix (`exorig/tenants/{tenant_id}/*`)
 * - Realtime 1-minute Budget Guard Lambda with 80% warning and 100% hard-stop enforcement
 */
export class ExorigL0SubstrateStack extends cdk.Stack {
  public readonly encryptionKey: kms.Key;
  public readonly eventBus: events.EventBus;
  public readonly alertTopic: sns.Topic;
  public readonly network: SubstrateNetwork;
  public readonly auth: SubstrateAuth;
  public readonly storage: SubstrateStorage;
  public readonly tenantIsolation: TenantIsolationBoundary;
  public readonly budgetGuard: RealtimeBudgetGuard;

  constructor(scope: Construct, id: string, props: ExorigL0SubstrateStackProps = {}) {
    super(scope, id, props);

    const removalPolicy = props.removalPolicy ?? cdk.RemovalPolicy.RETAIN;

    cdk.Tags.of(this).add('Project', 'exorig');
    cdk.Tags.of(this).add('Layer', 'L0');
    cdk.Tags.of(this).add('ManagedBy', 'cdk');

    this.encryptionKey = new kms.Key(this, 'DataEncryptionKey', {
      alias: 'alias/exorig-l0-data-key',
      description: 'ExoRig L0 customer-managed KMS key for S3, DynamoDB, EBS, and SNS encryption',
      enableKeyRotation: true,
      removalPolicy,
    });

    this.eventBus = new events.EventBus(this, 'EventBus', {
      eventBusName: 'exorig-events',
    });

    this.alertTopic = new sns.Topic(this, 'AlertTopic', {
      topicName: 'exorig-l0-alerts',
      displayName: 'ExoRig L0 Budget and Substrate Alerts',
      masterKey: this.encryptionKey,
    });

    this.network = new SubstrateNetwork(this, 'Network', props.network);

    this.auth = new SubstrateAuth(this, 'Auth', {
      ...props.auth,
      removalPolicy,
    });

    this.storage = new SubstrateStorage(this, 'Storage', {
      encryptionKey: this.encryptionKey,
      removalPolicy,
    });

    this.tenantIsolation = new TenantIsolationBoundary(this, 'TenantIsolation', {
      stateBucket: this.storage.stateBucket,
      artifactsBucket: this.storage.artifactsBucket,
      encryptionKey: this.encryptionKey,
    });

    this.budgetGuard = new RealtimeBudgetGuard(this, 'BudgetGuard', {
      tenantsTable: this.storage.tenantsTable,
      machinesTable: this.storage.machinesTable,
      alertTopic: this.alertTopic,
      eventBus: this.eventBus,
    });

    new cdk.CfnOutput(this, 'VpcId', {
      value: this.network.vpc.vpcId,
      description: 'Multi-tenant L0 VPC ID (0 NAT Gateways by default, FREE S3/DynamoDB Gateway Endpoints)',
    });
    new cdk.CfnOutput(this, 'CognitoUserPoolId', {
      value: this.auth.userPool.userPoolId,
      description: 'Unified OIDC Cognito User Pool ID',
    });
    new cdk.CfnOutput(this, 'OidcIssuerUrl', {
      value: this.auth.oidcIssuerUrl,
      description: 'OIDC Issuer URL shared by Web, CLI, L2 VCS, and L1 DCV',
    });
    new cdk.CfnOutput(this, 'WebSpaClientId', {
      value: this.auth.webSpaClient.userPoolClientId,
      description: 'Cognito Web SPA App Client ID (Auth Code + PKCE, public)',
    });
    new cdk.CfnOutput(this, 'CliClientId', {
      value: this.auth.cliClient.userPoolClientId,
      description: 'Cognito CLI App Client ID (PKCE / Device-compatible, public)',
    });
    new cdk.CfnOutput(this, 'StateBucketName', {
      value: this.storage.stateBucket.bucketName,
    });
    new cdk.CfnOutput(this, 'LoreBlobsBucketName', {
      value: this.storage.loreBlobsBucket.bucketName,
    });
    new cdk.CfnOutput(this, 'ArtifactsBucketName', {
      value: this.storage.artifactsBucket.bucketName,
    });
    new cdk.CfnOutput(this, 'TenantSecretsPrefix', {
      value: `${TENANT_SECRETS_PREFIX}/{tenant_id}/*`,
      description: 'Enforced Secrets Manager prefix boundary per tenant',
    });
    new cdk.CfnOutput(this, 'EventBusName', {
      value: this.eventBus.eventBusName,
    });
    new cdk.CfnOutput(this, 'BoardTableName', {
      value: this.storage.boardTable.tableName,
    });
  }
}
