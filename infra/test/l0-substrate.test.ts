import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ExorigL0SubstrateStack } from '../l0-substrate';
import {
  currentBillingMonth,
  estimatePerMinuteUsd,
  evaluateBudgetStatus,
} from '../l0-substrate/lambdas/budget-guard';

function synthL0Template(): Template {
  const app = new cdk.App();
  const stack = new ExorigL0SubstrateStack(app, 'TestExorigL0SubstrateStack', {
    env: { account: '908244052941', region: 'us-east-2' },
  });
  return Template.fromStack(stack);
}

describe('ExorigL0SubstrateStack', () => {
  const template = synthL0Template();

  it('provisions a multi-tenant VPC with FREE S3 & DynamoDB Gateway Endpoints and zero NAT Gateways by default', () => {
    template.resourceCountIs('AWS::EC2::VPC', 1);
    template.resourceCountIs('AWS::EC2::NatGateway', 0);

    // S3 Gateway Endpoint
    template.hasResourceProperties('AWS::EC2::VPCEndpoint', {
      VpcEndpointType: 'Gateway',
      ServiceName: {
        'Fn::Join': ['', ['com.amazonaws.', { Ref: 'AWS::Region' }, '.s3']],
      },
    });

    // DynamoDB Gateway Endpoint
    template.hasResourceProperties('AWS::EC2::VPCEndpoint', {
      VpcEndpointType: 'Gateway',
      ServiceName: {
        'Fn::Join': ['', ['com.amazonaws.', { Ref: 'AWS::Region' }, '.dynamodb']],
      },
    });
  });

  it('provisions Amazon Cognito User Pool (OIDC) with custom tenant_id attribute and Web SPA + CLI public PKCE clients', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolName: 'exorig-l0-users',
      Schema: Match.arrayWith([
        Match.objectLike({
          Name: 'tenant_id',
          AttributeDataType: 'String',
          Mutable: false,
        }),
      ]),
    });

    // Web SPA Client: public (no secret), Authorization Code Grant enabled, no implicit grant
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'exorig-web-spa',
      GenerateSecret: false,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthFlowsUserPoolClient: true,
      EnableTokenRevocation: true,
    });

    // CLI Client: public (no secret), Authorization Code Grant enabled for PKCE / Device-compatible flow
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'exorig-cli',
      GenerateSecret: false,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthFlowsUserPoolClient: true,
      EnableTokenRevocation: true,
    });
  });

  it('enforces SSL, encryption, public access blocking, and lifecycle rules on all 3 S3 buckets', () => {
    const expectedBuckets = [
      'exorig-state-908244052941-us-east-2',
      'exorig-lore-blobs-908244052941-us-east-2',
      'exorig-artifacts-908244052941-us-east-2',
    ];

    for (const bucketName of expectedBuckets) {
      template.hasResourceProperties('AWS::S3::Bucket', {
        BucketName: bucketName,
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: Match.arrayWith([
            Match.objectLike({
              BucketKeyEnabled: true,
              ServerSideEncryptionByDefault: Match.objectLike({
                SSEAlgorithm: 'aws:kms',
              }),
            }),
          ]),
        },
        LifecycleConfiguration: {
          Rules: Match.arrayWith([
            Match.objectLike({
              Status: 'Enabled',
            }),
          ]),
        },
      });
    }

    // All 3 buckets MUST have an S3 BucketPolicy denying insecure transport (aws:SecureTransport: false)
    const bucketPolicies = template.findResources('AWS::S3::BucketPolicy');
    expect(Object.keys(bucketPolicies).length).toBe(3);

    for (const policyResource of Object.values(bucketPolicies)) {
      const statements = policyResource.Properties.PolicyDocument.Statement as Array<{
        Effect: string;
        Condition?: { Bool?: Record<string, string> };
      }>;
      const sslDeny = statements.find(
        (s) => s.Effect === 'Deny' && s.Condition?.Bool?.['aws:SecureTransport'] === 'false',
      );
      expect(sslDeny).toBeDefined();
    }
  });

  it('configures S3 CORS on exorig-artifacts bucket for Web Console rich media previews and uploads', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'exorig-artifacts-908244052941-us-east-2',
      CorsConfiguration: {
        CorsRules: Match.arrayWith([
          Match.objectLike({
            AllowedMethods: ['GET', 'HEAD', 'PUT'],
            AllowedOrigins: [
              'https://app.exorig.dev',
              'https://*.exorig.dev',
              'http://localhost:5173',
              'http://127.0.0.1:5173',
            ],
            AllowedHeaders: ['*'],
            ExposedHeaders: ['ETag', 'Content-Length', 'Content-Type'],
            MaxAge: 3600,
          }),
        ]),
      },
    });
  });

  it('provisions all 6 PAY_PER_REQUEST DynamoDB tables and enables TTL on exorig-leases', () => {
    const expectedTables = [
      'exorig-tenants',
      'exorig-machines',
      'exorig-leases',
      'exorig-checkpoints',
      'exorig-workers',
      'exorig-board',
    ];

    for (const tableName of expectedTables) {
      template.hasResourceProperties('AWS::DynamoDB::Table', {
        TableName: tableName,
        BillingMode: 'PAY_PER_REQUEST',
        SSESpecification: {
          SSEEnabled: true,
          SSEType: 'KMS',
        },
        PointInTimeRecoverySpecification: {
          PointInTimeRecoveryEnabled: true,
        },
      });
    }

    // Per-project append-only board & atomic lease table schema
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'exorig-board',
      KeySchema: [
        { AttributeName: 'board_pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
    });

    // Critical invariant: exorig-leases MUST have native DynamoDB TTL enabled
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'exorig-leases',
      TimeToLiveSpecification: {
        AttributeName: 'expires_at',
        Enabled: true,
      },
    });
  });

  it('enforces per-tenant IAM ABAC and Secrets Manager prefix boundary', () => {
    template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      ManagedPolicyName: 'exorig-l0-tenant-abac-us-east-2',
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowTenantScopedSecretsRead',
            Effect: 'Allow',
            Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
            Resource: {
              'Fn::Join': [
                '',
                [
                  'arn:',
                  { Ref: 'AWS::Partition' },
                  ':secretsmanager:us-east-2:908244052941:secret:exorig/tenants/${aws:PrincipalTag/TenantId}/*',
                ],
              ],
            },
            Condition: {
              Null: {
                'aws:PrincipalTag/TenantId': 'false',
              },
              StringEquals: {
                'aws:ResourceTag/TenantId': '${aws:PrincipalTag/TenantId}',
              },
            },
          }),
        ]),
      },
    });
  });

  it('schedules the Realtime Budget Guard Lambda every 1 minute via EventBridge', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'exorig-l0-budget-guard',
      Runtime: 'nodejs22.x',
    });

    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'exorig-l0-budget-guard-1m',
      ScheduleExpression: 'rate(1 minute)',
      State: 'ENABLED',
    });
  });
});

describe('Realtime Budget Guard evaluation logic', () => {
  it('computes lower per-minute spend for Spot than On-Demand and accounts for Windows licensing', () => {
    const linuxOd = estimatePerMinuteUsd('g6.xlarge', false, false);
    const linuxSpot = estimatePerMinuteUsd('g6.xlarge', true, false);
    const windowsOd = estimatePerMinuteUsd('g6.xlarge', false, true);

    expect(linuxSpot).toBeLessThan(linuxOd);
    expect(windowsOd).toBeGreaterThan(linuxOd);
  });

  it('emits 80% warning once and triggers hard-stop at 100%', () => {
    const month = currentBillingMonth(new Date('2026-12-23T12:00:00Z'));
    expect(month).toBe('2026-12');

    const under80 = evaluateBudgetStatus(79.9, 100, month);
    expect(under80.shouldWarn80).toBe(false);
    expect(under80.shouldHardStop).toBe(false);

    const at80 = evaluateBudgetStatus(80.0, 100, month);
    expect(at80.shouldWarn80).toBe(true);
    expect(at80.shouldHardStop).toBe(false);

    const at80AlreadySent = evaluateBudgetStatus(85.0, 100, month, month);
    expect(at80AlreadySent.shouldWarn80).toBe(false);
    expect(at80AlreadySent.shouldHardStop).toBe(false);

    const at100 = evaluateBudgetStatus(100.0, 100, month, month);
    expect(at100.shouldWarn80).toBe(false);
    expect(at100.shouldHardStop).toBe(true);
  });
});
