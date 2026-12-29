import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface SubstrateStorageProps {
  readonly encryptionKey: kms.IKey;
  /**
   * Removal policy for buckets and tables.
   * @default RemovalPolicy.RETAIN
   */
  readonly removalPolicy?: cdk.RemovalPolicy;
}

/**
 * L0 Encrypted S3 Buckets and Serverless DynamoDB Tables.
 *
 * S3 Buckets (all enforceSSL, BlockPublicAccess.BLOCK_ALL, KMS + S3 Bucket Keys):
 * - exorig-state: Worker state snapshots & handoff manifests
 * - exorig-lore-blobs: L2 deduplicated binary object store
 * - exorig-artifacts: Visual previews, screen recordings, and build artifacts
 *
 * DynamoDB Tables (all PAY_PER_REQUEST, KMS encrypted, PITR enabled):
 * - exorig-tenants: Tenant config, monthly budget, realtime spend ledger
 * - exorig-machines: Active/stopped compute instances and TTL metadata
 * - exorig-leases: Exclusive path lease locks with native DynamoDB TTL (`expires_at`)
 * - exorig-checkpoints: Semantic revision checkpoints & preview bindings
 * - exorig-workers: Logical worker entities decoupled from underlying compute
 * - exorig-board: Per-project append-only coordination event board & atomic task leases
 */
export class SubstrateStorage extends Construct {
  public readonly stateBucket: s3.Bucket;
  public readonly loreBlobsBucket: s3.Bucket;
  public readonly artifactsBucket: s3.Bucket;

  public readonly tenantsTable: dynamodb.Table;
  public readonly machinesTable: dynamodb.Table;
  public readonly leasesTable: dynamodb.Table;
  public readonly checkpointsTable: dynamodb.Table;
  public readonly workersTable: dynamodb.Table;
  public readonly boardTable: dynamodb.Table;

  constructor(scope: Construct, id: string, props: SubstrateStorageProps) {
    super(scope, id);

    const stack = cdk.Stack.of(this);
    const removalPolicy = props.removalPolicy ?? cdk.RemovalPolicy.RETAIN;
    const autoDeleteObjects = removalPolicy === cdk.RemovalPolicy.DESTROY;
    const suffix = `${stack.account}-${stack.region}`;

    this.stateBucket = new s3.Bucket(this, 'StateBucket', {
      bucketName: `exorig-state-${suffix}`,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: props.encryptionKey,
      bucketKeyEnabled: true,
      enforceSSL: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: true,
      removalPolicy,
      autoDeleteObjects,
      lifecycleRules: [
        {
          id: 'AbortIncompleteMultipartUploads',
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(3),
        },
        {
          id: 'TransitionOlderSnapshotsToIA',
          transitions: [
            {
              storageClass: s3.StorageClass.INFREQUENT_ACCESS,
              transitionAfter: cdk.Duration.days(30),
            },
          ],
          noncurrentVersionExpiration: cdk.Duration.days(30),
        },
        {
          id: 'ExpireEmergencyWipSnapshots',
          prefix: 'wip/',
          expiration: cdk.Duration.days(14),
        },
      ],
    });

    this.loreBlobsBucket = new s3.Bucket(this, 'LoreBlobsBucket', {
      bucketName: `exorig-lore-blobs-${suffix}`,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: props.encryptionKey,
      bucketKeyEnabled: true,
      enforceSSL: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: true,
      removalPolicy,
      autoDeleteObjects,
      lifecycleRules: [
        {
          id: 'AbortIncompleteMultipartUploads',
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(3),
        },
        {
          id: 'OptimizeBlobStorageTier',
          transitions: [
            {
              storageClass: s3.StorageClass.INTELLIGENT_TIERING,
              transitionAfter: cdk.Duration.days(30),
            },
          ],
          noncurrentVersionExpiration: cdk.Duration.days(60),
        },
      ],
    });

    this.artifactsBucket = new s3.Bucket(this, 'ArtifactsBucket', {
      bucketName: `exorig-artifacts-${suffix}`,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: props.encryptionKey,
      bucketKeyEnabled: true,
      enforceSSL: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: false,
      removalPolicy,
      autoDeleteObjects,
      cors: [
        {
          allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD, s3.HttpMethods.PUT],
          allowedOrigins: [
            'https://app.exorig.dev',
            'https://*.exorig.dev',
            'http://localhost:5173',
            'http://127.0.0.1:5173',
          ],
          allowedHeaders: ['*'],
          exposedHeaders: ['ETag', 'Content-Length', 'Content-Type'],
          maxAge: 3600,
        },
      ],
      lifecycleRules: [
        {
          id: 'AbortIncompleteMultipartUploads',
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
        {
          id: 'TransitionAndExpireArtifacts',
          transitions: [
            {
              storageClass: s3.StorageClass.INFREQUENT_ACCESS,
              transitionAfter: cdk.Duration.days(30),
            },
          ],
          expiration: cdk.Duration.days(90),
        },
      ],
    });

    const commonTableProps = {
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: props.encryptionKey,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: true,
      },
      removalPolicy,
    };

    this.tenantsTable = new dynamodb.Table(this, 'TenantsTable', {
      ...commonTableProps,
      tableName: 'exorig-tenants',
      partitionKey: { name: 'tenant_id', type: dynamodb.AttributeType.STRING },
    });

    this.machinesTable = new dynamodb.Table(this, 'MachinesTable', {
      ...commonTableProps,
      tableName: 'exorig-machines',
      partitionKey: { name: 'tenant_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'machine_id', type: dynamodb.AttributeType.STRING },
    });
    this.machinesTable.addGlobalSecondaryIndex({
      indexName: 'by-instance-id',
      partitionKey: { name: 'instance_id', type: dynamodb.AttributeType.STRING },
    });
    this.machinesTable.addGlobalSecondaryIndex({
      indexName: 'by-state',
      partitionKey: { name: 'state', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'last_activity_at', type: dynamodb.AttributeType.STRING },
    });

    this.leasesTable = new dynamodb.Table(this, 'LeasesTable', {
      ...commonTableProps,
      tableName: 'exorig-leases',
      partitionKey: { name: 'lease_key', type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: 'expires_at',
    });
    this.leasesTable.addGlobalSecondaryIndex({
      indexName: 'by-tenant-worker',
      partitionKey: { name: 'tenant_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'worker_id', type: dynamodb.AttributeType.STRING },
    });

    this.checkpointsTable = new dynamodb.Table(this, 'CheckpointsTable', {
      ...commonTableProps,
      tableName: 'exorig-checkpoints',
      partitionKey: { name: 'tenant_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'checkpoint_id', type: dynamodb.AttributeType.STRING },
    });
    this.checkpointsTable.addGlobalSecondaryIndex({
      indexName: 'by-task',
      partitionKey: { name: 'task_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_at', type: dynamodb.AttributeType.STRING },
    });

    this.workersTable = new dynamodb.Table(this, 'WorkersTable', {
      ...commonTableProps,
      tableName: 'exorig-workers',
      partitionKey: { name: 'tenant_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'worker_id', type: dynamodb.AttributeType.STRING },
    });
    this.workersTable.addGlobalSecondaryIndex({
      indexName: 'by-machine',
      partitionKey: { name: 'machine_id', type: dynamodb.AttributeType.STRING },
    });

    this.boardTable = new dynamodb.Table(this, 'BoardTable', {
      ...commonTableProps,
      tableName: 'exorig-board',
      partitionKey: { name: 'board_pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
    });
  }
}
