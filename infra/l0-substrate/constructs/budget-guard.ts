import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

export interface RealtimeBudgetGuardProps {
  readonly tenantsTable: dynamodb.ITable;
  readonly machinesTable: dynamodb.ITable;
  readonly alertTopic: sns.ITopic;
  readonly eventBus: events.IEventBus;
}

/**
 * L0 Realtime Budget Guard:
 * - Scheduled every 1 minute via EventBridge
 * - Computes active EC2 spend per tenant and writes realtime spend to DynamoDB
 * - Emits 80% alert to SNS + EventBridge
 * - Triggers 100% hard-stop: signals emergency WIP/state snapshot via SSM and stops/terminates tenant EC2 instances
 */
export class RealtimeBudgetGuard extends Construct {
  public readonly fn: NodejsFunction;
  public readonly scheduleRule: events.Rule;

  constructor(scope: Construct, id: string, props: RealtimeBudgetGuardProps) {
    super(scope, id);

    const stack = cdk.Stack.of(this);
    const logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: '/aws/lambda/exorig-l0-budget-guard',
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.fn = new NodejsFunction(this, 'BudgetGuardFunction', {
      functionName: 'exorig-l0-budget-guard',
      description: 'Realtime per-minute tenant EC2 spend metering, 80% warning, and 100% hard-stop',
      entry: path.join(__dirname, '..', 'lambdas', 'budget-guard.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.seconds(55),
      logGroup,
      environment: {
        TENANTS_TABLE_NAME: props.tenantsTable.tableName,
        MACHINES_TABLE_NAME: props.machinesTable.tableName,
        ALERT_TOPIC_ARN: props.alertTopic.topicArn,
        EVENT_BUS_NAME: props.eventBus.eventBusName,
      },
      bundling: {
        minify: true,
        sourceMap: true,
        target: 'node22',
        externalModules: [],
      },
    });

    props.tenantsTable.grantReadWriteData(this.fn);
    props.machinesTable.grantReadWriteData(this.fn);
    props.alertTopic.grantPublish(this.fn);
    props.eventBus.grantPutEventsTo(this.fn);

    // Scoped EC2 visibility & hard-stop enforcement restricted strictly to Project=exorig instances.
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'AllowDescribeProjectInstances',
        effect: iam.Effect.ALLOW,
        actions: ['ec2:DescribeInstances'],
        resources: ['*'],
      }),
    );

    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'AllowHardStopTaggedExorigInstances',
        effect: iam.Effect.ALLOW,
        actions: ['ec2:StopInstances', 'ec2:TerminateInstances'],
        resources: [`arn:${stack.partition}:ec2:${stack.region}:${stack.account}:instance/*`],
        conditions: {
          StringEquals: {
            'ec2:ResourceTag/Project': 'exorig',
          },
        },
      }),
    );

    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'AllowSsmEmergencySnapshotSignal',
        effect: iam.Effect.ALLOW,
        actions: ['ssm:SendCommand'],
        resources: [
          `arn:${stack.partition}:ssm:${stack.region}::document/AWS-RunShellScript`,
          `arn:${stack.partition}:ssm:${stack.region}::document/AWS-RunPowerShellScript`,
          `arn:${stack.partition}:ec2:${stack.region}:${stack.account}:instance/*`,
        ],
      }),
    );

    this.scheduleRule = new events.Rule(this, 'EveryMinuteSchedule', {
      ruleName: 'exorig-l0-budget-guard-1m',
      description: 'Triggers L0 realtime budget metering and hard-stop guard every 1 minute',
      schedule: events.Schedule.rate(cdk.Duration.minutes(1)),
      targets: [new targets.LambdaFunction(this.fn)],
    });
  }
}
