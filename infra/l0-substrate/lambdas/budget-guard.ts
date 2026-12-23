import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DescribeInstancesCommand,
  EC2Client,
  Instance,
  StopInstancesCommand,
  TerminateInstancesCommand,
} from '@aws-sdk/client-ec2';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { SendCommandCommand, SSMClient } from '@aws-sdk/client-ssm';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { ScheduledEvent } from 'aws-lambda';

const region = process.env.AWS_REGION ?? 'us-east-2';
const dynamoClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
const ec2Client = new EC2Client({ region });
const ssmClient = new SSMClient({ region });
const snsClient = new SNSClient({ region });
const eventBridgeClient = new EventBridgeClient({ region });

/**
 * Reference on-demand hourly rates (USD/hr) in us-east-2 for realtime metering.
 * Spot instances apply a conservative 0.40 multiplier unless overridden by tenant record.
 * End-of-month reconciliation uses AWS Cost Allocation Tags (`TenantId`).
 */
export const HOURLY_ON_DEMAND_RATES_USD: Readonly<Record<string, number>> = {
  'c7i.medium': 0.0446,
  'c7i.large': 0.0893,
  'c7i.xlarge': 0.1785,
  'c7i.2xlarge': 0.357,
  'c7g.medium': 0.0361,
  'c7g.large': 0.0725,
  'm7i.large': 0.1008,
  'm7i.xlarge': 0.2016,
  'g6.xlarge': 0.8048,
  'g6.2xlarge': 0.9776,
  'g5.xlarge': 1.006,
  'g5.2xlarge': 1.212,
  'g5.4xlarge': 1.624,
};

const DEFAULT_FALLBACK_HOURLY_USD = 0.25;
const SPOT_RATE_MULTIPLIER = 0.4;
const WINDOWS_LICENSE_SURCHARGE_HOURLY_USD = 0.184;

export interface TenantLedgerRecord {
  readonly tenant_id: string;
  readonly budget_usd_monthly: number;
  readonly spent_usd_current_month?: number;
  readonly billing_month?: string;
  readonly alert_80_sent_month?: string;
  readonly hard_stop_triggered_month?: string;
  readonly status?: string;
}

export interface RunningInstanceSummary {
  readonly instanceId: string;
  readonly tenantId: string;
  readonly instanceType: string;
  readonly isSpot: boolean;
  readonly isWindows: boolean;
  readonly machineId?: string;
}

export interface BudgetEvaluation {
  readonly ratio: number;
  readonly shouldWarn80: boolean;
  readonly shouldHardStop: boolean;
}

export function currentBillingMonth(now: Date = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function estimatePerMinuteUsd(
  instanceType: string,
  isSpot: boolean,
  isWindows: boolean,
): number {
  const baseHourly = HOURLY_ON_DEMAND_RATES_USD[instanceType] ?? DEFAULT_FALLBACK_HOURLY_USD;
  const computeHourly = isSpot ? baseHourly * SPOT_RATE_MULTIPLIER : baseHourly;
  const totalHourly = computeHourly + (isWindows ? WINDOWS_LICENSE_SURCHARGE_HOURLY_USD : 0);
  return Number((totalHourly / 60).toFixed(6));
}

export function evaluateBudgetStatus(
  spentUsd: number,
  budgetUsdMonthly: number,
  month: string,
  alert80SentMonth?: string,
  hardStopTriggeredMonth?: string,
): BudgetEvaluation {
  if (budgetUsdMonthly <= 0) {
    return { ratio: 1, shouldWarn80: false, shouldHardStop: true };
  }
  const ratio = spentUsd / budgetUsdMonthly;
  return {
    ratio,
    shouldWarn80: ratio >= 0.8 && ratio < 1.0 && alert80SentMonth !== month,
    shouldHardStop: ratio >= 1.0 && hardStopTriggeredMonth !== month,
  };
}

function getTagValue(instance: Instance, key: string): string | undefined {
  return instance.Tags?.find((t) => t.Key === key)?.Value;
}

async function listActiveTaggedInstances(): Promise<RunningInstanceSummary[]> {
  const instances: RunningInstanceSummary[] = [];
  let nextToken: string | undefined;

  do {
    const response = await ec2Client.send(
      new DescribeInstancesCommand({
        Filters: [
          { Name: 'tag:Project', Values: ['exorig'] },
          { Name: 'instance-state-name', Values: ['pending', 'running'] },
        ],
        NextToken: nextToken,
      }),
    );

    for (const reservation of response.Reservations ?? []) {
      for (const inst of reservation.Instances ?? []) {
        const instanceId = inst.InstanceId;
        const tenantId = getTagValue(inst, 'TenantId');
        if (!instanceId || !tenantId) {
          continue;
        }
        const platform = (inst.PlatformDetails ?? inst.Platform ?? '').toLowerCase();
        instances.push({
          instanceId,
          tenantId,
          instanceType: inst.InstanceType ?? 'c7i.large',
          isSpot: inst.InstanceLifecycle === 'spot',
          isWindows: platform.includes('windows'),
          machineId: getTagValue(inst, 'MachineId'),
        });
      }
    }

    nextToken = response.NextToken;
  } while (nextToken);

  return instances;
}

async function loadTenants(tenantsTable: string): Promise<TenantLedgerRecord[]> {
  const records: TenantLedgerRecord[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;

  do {
    const res = await dynamoClient.send(
      new ScanCommand({
        TableName: tenantsTable,
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    for (const item of res.Items ?? []) {
      records.push(item as TenantLedgerRecord);
    }
    exclusiveStartKey = res.LastEvaluatedKey;
  } while (exclusiveStartKey);

  return records;
}

async function listRegisteredActiveMachines(
  machinesTable: string,
  tenantId: string,
): Promise<Map<string, string>> {
  const instanceToMachine = new Map<string, string>();
  const res = await dynamoClient.send(
    new QueryCommand({
      TableName: machinesTable,
      KeyConditionExpression: 'tenant_id = :tid',
      ExpressionAttributeValues: {
        ':tid': tenantId,
      },
    }),
  );

  for (const item of res.Items ?? []) {
    const instanceId = typeof item.instance_id === 'string' ? item.instance_id : undefined;
    const machineId = typeof item.machine_id === 'string' ? item.machine_id : undefined;
    if (instanceId && machineId) {
      instanceToMachine.set(instanceId, machineId);
    }
  }

  return instanceToMachine;
}

async function signalEmergencySnapshot(instances: RunningInstanceSummary[]): Promise<void> {
  const linuxIds = instances.filter((i) => !i.isWindows).map((i) => i.instanceId);
  const windowsIds = instances.filter((i) => i.isWindows).map((i) => i.instanceId);

  const commands: Promise<unknown>[] = [];

  if (linuxIds.length > 0) {
    commands.push(
      ssmClient
        .send(
          new SendCommandCommand({
            InstanceIds: linuxIds,
            DocumentName: 'AWS-RunShellScript',
            Comment: 'ExoRig L0 budget hard-stop emergency snapshot',
            Parameters: {
              commands: [
                'if [ -x /opt/exorig/bin/exorig-sidecar ]; then /opt/exorig/bin/exorig-sidecar emergency-snapshot --reason budget-hard-stop || true; fi',
              ],
            },
            TimeoutSeconds: 45,
          }),
        )
        .catch((err) => console.warn('SSM Linux snapshot signal failed:', err)),
    );
  }

  if (windowsIds.length > 0) {
    commands.push(
      ssmClient
        .send(
          new SendCommandCommand({
            InstanceIds: windowsIds,
            DocumentName: 'AWS-RunPowerShellScript',
            Comment: 'ExoRig L0 budget hard-stop emergency snapshot',
            Parameters: {
              commands: [
                'if (Test-Path "C:\\ProgramData\\ExoRig\\bin\\exorig-sidecar.exe") { & "C:\\ProgramData\\ExoRig\\bin\\exorig-sidecar.exe" emergency-snapshot --reason budget-hard-stop }',
              ],
            },
            TimeoutSeconds: 45,
          }),
        )
        .catch((err) => console.warn('SSM Windows snapshot signal failed:', err)),
    );
  }

  await Promise.all(commands);
}

async function stopOrTerminateInstances(
  instances: RunningInstanceSummary[],
  machinesTable: string,
  tenantId: string,
  nowIso: string,
): Promise<void> {
  const spotIds = instances.filter((i) => i.isSpot).map((i) => i.instanceId);
  const onDemandIds = instances.filter((i) => !i.isSpot).map((i) => i.instanceId);

  if (onDemandIds.length > 0) {
    await ec2Client.send(new StopInstancesCommand({ InstanceIds: onDemandIds }));
  }
  if (spotIds.length > 0) {
    await ec2Client.send(new TerminateInstancesCommand({ InstanceIds: spotIds }));
  }

  const machineLookup = await listRegisteredActiveMachines(machinesTable, tenantId);
  for (const inst of instances) {
    const machineId = inst.machineId ?? machineLookup.get(inst.instanceId);
    if (!machineId) {
      continue;
    }
    await dynamoClient
      .send(
        new UpdateCommand({
          TableName: machinesTable,
          Key: { tenant_id: tenantId, machine_id: machineId },
          UpdateExpression: 'SET #state = :state, updated_at = :now, stop_reason = :reason',
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: {
            ':state': inst.isSpot ? 'terminating' : 'stopping',
            ':now': nowIso,
            ':reason': 'budget_hard_stop',
          },
        }),
      )
      .catch((err) => console.warn(`Failed to update machine ${machineId}:`, err));
  }
}

export async function handler(_event: ScheduledEvent): Promise<{
  readonly tenantsEvaluated: number;
  readonly activeInstances: number;
  readonly hardStopsTriggered: number;
}> {
  const tenantsTable = process.env.TENANTS_TABLE_NAME;
  const machinesTable = process.env.MACHINES_TABLE_NAME;
  const alertTopicArn = process.env.ALERT_TOPIC_ARN;
  const eventBusName = process.env.EVENT_BUS_NAME;

  if (!tenantsTable || !machinesTable || !alertTopicArn || !eventBusName) {
    throw new Error('Missing required Budget Guard environment variables');
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const month = currentBillingMonth(now);

  const [tenants, activeInstances] = await Promise.all([
    loadTenants(tenantsTable),
    listActiveTaggedInstances(),
  ]);

  const byTenant = new Map<string, RunningInstanceSummary[]>();
  for (const inst of activeInstances) {
    const list = byTenant.get(inst.tenantId) ?? [];
    list.push(inst);
    byTenant.set(inst.tenantId, list);
  }

  let hardStopsTriggered = 0;

  for (const tenant of tenants) {
    const running = byTenant.get(tenant.tenant_id) ?? [];
    const minuteDeltaUsd = running.reduce(
      (sum, inst) => sum + estimatePerMinuteUsd(inst.instanceType, inst.isSpot, inst.isWindows),
      0,
    );

    const priorSpent =
      tenant.billing_month === month ? Number(tenant.spent_usd_current_month ?? 0) : 0;
    const updatedSpentUsd = Number((priorSpent + minuteDeltaUsd).toFixed(6));

    const evaluation = evaluateBudgetStatus(
      updatedSpentUsd,
      Number(tenant.budget_usd_monthly ?? 0),
      month,
      tenant.alert_80_sent_month,
      tenant.hard_stop_triggered_month,
    );

    const updateExprParts = [
      'spent_usd_current_month = :spent',
      'running_machines = :running',
      'billing_month = :month',
      'last_metered_at = :now',
    ];
    const exprValues: Record<string, unknown> = {
      ':spent': updatedSpentUsd,
      ':running': running.length,
      ':month': month,
      ':now': nowIso,
    };

    if (evaluation.shouldWarn80) {
      updateExprParts.push('alert_80_sent_month = :month');
      const warningPayload = {
        tenant_id: tenant.tenant_id,
        billing_month: month,
        spent_usd: updatedSpentUsd,
        budget_usd_monthly: tenant.budget_usd_monthly,
        utilization_ratio: Number(evaluation.ratio.toFixed(4)),
        running_machines: running.length,
        timestamp: nowIso,
      };
      await Promise.all([
        snsClient.send(
          new PublishCommand({
            TopicArn: alertTopicArn,
            Subject: `[ExoRig] Budget 80% warning for tenant ${tenant.tenant_id}`,
            Message: JSON.stringify(warningPayload),
          }),
        ),
        eventBridgeClient.send(
          new PutEventsCommand({
            Entries: [
              {
                EventBusName: eventBusName,
                Source: 'exorig.l0.budget-guard',
                DetailType: 'exorig.budget.warning',
                Detail: JSON.stringify(warningPayload),
              },
            ],
          }),
        ),
      ]);
    }

    if (evaluation.ratio >= 1.0 && running.length > 0) {
      hardStopsTriggered += 1;
      updateExprParts.push('hard_stop_triggered_month = :month', 'hard_stopped_at = :now');

      const hardStopPayload = {
        tenant_id: tenant.tenant_id,
        billing_month: month,
        spent_usd: updatedSpentUsd,
        budget_usd_monthly: tenant.budget_usd_monthly,
        utilization_ratio: Number(evaluation.ratio.toFixed(4)),
        affected_instance_ids: running.map((i) => i.instanceId),
        action: 'snapshot_and_stop',
        timestamp: nowIso,
      };

      await Promise.all([
        snsClient.send(
          new PublishCommand({
            TopicArn: alertTopicArn,
            Subject: `[ExoRig] HARD-STOP 100% budget exceeded for tenant ${tenant.tenant_id}`,
            Message: JSON.stringify(hardStopPayload),
          }),
        ),
        eventBridgeClient.send(
          new PutEventsCommand({
            Entries: [
              {
                EventBusName: eventBusName,
                Source: 'exorig.l0.budget-guard',
                DetailType: 'exorig.budget.hard_stop',
                Detail: JSON.stringify(hardStopPayload),
              },
            ],
          }),
        ),
      ]);

      await signalEmergencySnapshot(running);
      await stopOrTerminateInstances(running, machinesTable, tenant.tenant_id, nowIso);
    }

    await dynamoClient.send(
      new UpdateCommand({
        TableName: tenantsTable,
        Key: { tenant_id: tenant.tenant_id },
        UpdateExpression: `SET ${updateExprParts.join(', ')}`,
        ExpressionAttributeValues: exprValues,
      }),
    );
  }

  return {
    tenantsEvaluated: tenants.length,
    activeInstances: activeInstances.length,
    hardStopsTriggered,
  };
}
