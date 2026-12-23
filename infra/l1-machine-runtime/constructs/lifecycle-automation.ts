import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface MachineLifecycleAutomationProps {
  readonly machinesTable: dynamodb.ITable;
  readonly eventBus: events.IEventBus;
}

/**
 * L1 Machine Lifecycle Automation:
 * 1. Idle Reaper Lambda (every 5 min): stops/terminates machines exceeding `ttl_idle_minutes`
 *    or `ttl_max_minutes` after signalling pre-stop snapshot via SSM.
 * 2. EC2 Spot Instance Interruption Warning EventBridge rule + handler: reacts to AWS's
 *    2-minute Spot reclamation warning by triggering immediate emergency snapshot.
 */
export class MachineLifecycleAutomation extends Construct {
  public readonly idleReaperFn: NodejsFunction;
  public readonly idleReaperRule: events.Rule;
  public readonly spotInterruptionFn: NodejsFunction;
  public readonly spotInterruptionRule: events.Rule;

  constructor(scope: Construct, id: string, props: MachineLifecycleAutomationProps) {
    super(scope, id);

    const stack = cdk.Stack.of(this);

    const idleReaperLogGroup = new logs.LogGroup(this, 'IdleReaperLogGroup', {
      logGroupName: '/aws/lambda/exorig-l1-idle-reaper',
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.idleReaperFn = new NodejsFunction(this, 'IdleReaperFunction', {
      functionName: 'exorig-l1-idle-reaper',
      description: 'Reaps L1 machines exceeding ttl_idle_minutes or ttl_max_minutes',
      entry: path.join(__dirname, '..', 'lambdas', 'idle-reaper.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.seconds(60),
      logGroup: idleReaperLogGroup,
      environment: {
        MACHINES_TABLE_NAME: props.machinesTable.tableName,
        EVENT_BUS_NAME: props.eventBus.eventBusName,
      },
      bundling: {
        minify: true,
        sourceMap: true,
        target: 'node22',
        externalModules: [],
      },
    });

    props.machinesTable.grantReadWriteData(this.idleReaperFn);
    props.eventBus.grantPutEventsTo(this.idleReaperFn);

    this.idleReaperFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'AllowReapExorigInstances',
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

    this.idleReaperFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'AllowIdlePreStopSnapshot',
        effect: iam.Effect.ALLOW,
        actions: ['ssm:SendCommand'],
        resources: [
          `arn:${stack.partition}:ssm:${stack.region}::document/AWS-RunShellScript`,
          `arn:${stack.partition}:ssm:${stack.region}::document/AWS-RunPowerShellScript`,
          `arn:${stack.partition}:ec2:${stack.region}:${stack.account}:instance/*`,
        ],
      }),
    );

    this.idleReaperRule = new events.Rule(this, 'IdleReaperSchedule', {
      ruleName: 'exorig-l1-idle-reaper-5m',
      description: 'Runs L1 Idle Reaper every 5 minutes',
      schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
      targets: [new targets.LambdaFunction(this.idleReaperFn)],
    });

    const spotLogGroup = new logs.LogGroup(this, 'SpotInterruptionLogGroup', {
      logGroupName: '/aws/lambda/exorig-l1-spot-interruption',
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.spotInterruptionFn = new NodejsFunction(this, 'SpotInterruptionFunction', {
      functionName: 'exorig-l1-spot-interruption',
      description: 'Handles 2-minute EC2 Spot Instance Interruption Warning to trigger snapshot',
      entry: path.join(__dirname, '..', 'lambdas', 'spot-interruption.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.seconds(90),
      logGroup: spotLogGroup,
      environment: {
        MACHINES_TABLE_NAME: props.machinesTable.tableName,
        EVENT_BUS_NAME: props.eventBus.eventBusName,
      },
      bundling: {
        minify: true,
        sourceMap: true,
        target: 'node22',
        externalModules: [],
      },
    });

    props.machinesTable.grantReadWriteData(this.spotInterruptionFn);
    props.eventBus.grantPutEventsTo(this.spotInterruptionFn);

    this.spotInterruptionFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'AllowSpotEmergencySnapshot',
        effect: iam.Effect.ALLOW,
        actions: ['ssm:SendCommand'],
        resources: [
          `arn:${stack.partition}:ssm:${stack.region}::document/AWS-RunShellScript`,
          `arn:${stack.partition}:ssm:${stack.region}::document/AWS-RunPowerShellScript`,
          `arn:${stack.partition}:ec2:${stack.region}:${stack.account}:instance/*`,
        ],
      }),
    );

    // AWS emits EC2 Spot Instance Interruption Warning on the default EventBridge bus.
    this.spotInterruptionRule = new events.Rule(this, 'SpotInterruptionRule', {
      ruleName: 'exorig-l1-spot-interruption-warning',
      description: 'Captures EC2 Spot 2-minute interruption warnings and dispatches emergency snapshot',
      eventPattern: {
        source: ['aws.ec2'],
        detailType: ['EC2 Spot Instance Interruption Warning'],
      },
      targets: [new targets.LambdaFunction(this.spotInterruptionFn)],
    });
  }
}
