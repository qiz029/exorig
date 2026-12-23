import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { EC2Client, StopInstancesCommand, TerminateInstancesCommand } from '@aws-sdk/client-ec2';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { SendCommandCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { ScheduledEvent } from 'aws-lambda';

const region = process.env.AWS_REGION ?? 'us-east-2';
const dynamoClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
const ec2Client = new EC2Client({ region });
const ssmClient = new SSMClient({ region });
const eventBridgeClient = new EventBridgeClient({ region });

export const DEFAULT_TTL_IDLE_MINUTES = 20;
export const DEFAULT_TTL_MAX_MINUTES = 240;

export interface MachineRecord {
  readonly tenant_id: string;
  readonly machine_id: string;
  readonly instance_id?: string;
  readonly os?: 'linux' | 'windows';
  readonly pricing?: 'spot' | 'on-demand';
  readonly state: string;
  readonly started_at?: string;
  readonly last_activity_at?: string;
  readonly ttl_idle_minutes?: number;
  readonly ttl_max_minutes?: number;
}

export type ReapReason = 'idle_timeout' | 'max_ttl_exceeded';

export interface ReapDecision {
  readonly shouldReap: boolean;
  readonly reason?: ReapReason;
  readonly idleMinutes: number;
  readonly uptimeMinutes: number;
}

export function evaluateMachineReap(machine: MachineRecord, now: Date = new Date()): ReapDecision {
  const nowMs = now.getTime();
  const startedMs = machine.started_at ? Date.parse(machine.started_at) : nowMs;
  const lastActivityMs = machine.last_activity_at
    ? Date.parse(machine.last_activity_at)
    : startedMs;

  const uptimeMinutes = Math.max(0, (nowMs - startedMs) / 60_000);
  const idleMinutes = Math.max(0, (nowMs - lastActivityMs) / 60_000);

  const ttlMax = machine.ttl_max_minutes ?? DEFAULT_TTL_MAX_MINUTES;
  const ttlIdle = machine.ttl_idle_minutes ?? DEFAULT_TTL_IDLE_MINUTES;

  if (uptimeMinutes >= ttlMax) {
    return { shouldReap: true, reason: 'max_ttl_exceeded', idleMinutes, uptimeMinutes };
  }
  if (idleMinutes >= ttlIdle) {
    return { shouldReap: true, reason: 'idle_timeout', idleMinutes, uptimeMinutes };
  }
  return { shouldReap: false, idleMinutes, uptimeMinutes };
}

async function queryMachinesByState(
  machinesTable: string,
  state: string,
): Promise<MachineRecord[]> {
  const results: MachineRecord[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;

  do {
    const res = await dynamoClient.send(
      new QueryCommand({
        TableName: machinesTable,
        IndexName: 'by-state',
        KeyConditionExpression: '#state = :state',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':state': state },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    for (const item of res.Items ?? []) {
      results.push(item as MachineRecord);
    }
    exclusiveStartKey = res.LastEvaluatedKey;
  } while (exclusiveStartKey);

  return results;
}

async function sendPreStopSnapshot(machine: MachineRecord, reason: ReapReason): Promise<void> {
  if (!machine.instance_id) {
    return;
  }
  const isWindows = machine.os === 'windows';
  await ssmClient
    .send(
      new SendCommandCommand({
        InstanceIds: [machine.instance_id],
        DocumentName: isWindows ? 'AWS-RunPowerShellScript' : 'AWS-RunShellScript',
        Comment: `ExoRig L1 Idle Reaper snapshot (${reason})`,
        Parameters: {
          commands: isWindows
            ? [
                `if (Test-Path "C:\\ProgramData\\ExoRig\\bin\\exorig-sidecar.exe") { & "C:\\ProgramData\\ExoRig\\bin\\exorig-sidecar.exe" emergency-snapshot --reason ${reason} }`,
              ]
            : [
                `if [ -x /opt/exorig/bin/exorig-sidecar ]; then /opt/exorig/bin/exorig-sidecar emergency-snapshot --reason ${reason} || true; fi`,
              ],
        },
        TimeoutSeconds: 45,
      }),
    )
    .catch((err) =>
      console.warn(`Pre-stop snapshot signal failed for ${machine.instance_id}:`, err),
    );
}

export async function handler(_event: ScheduledEvent): Promise<{
  readonly inspected: number;
  readonly reaped: number;
}> {
  const machinesTable = process.env.MACHINES_TABLE_NAME;
  const eventBusName = process.env.EVENT_BUS_NAME;

  if (!machinesTable || !eventBusName) {
    throw new Error('Missing required Idle Reaper environment variables');
  }

  const now = new Date();
  const nowIso = now.toISOString();

  const [running, idle] = await Promise.all([
    queryMachinesByState(machinesTable, 'running'),
    queryMachinesByState(machinesTable, 'idle'),
  ]);
  const candidates = [...running, ...idle];

  let reaped = 0;

  for (const machine of candidates) {
    const decision = evaluateMachineReap(machine, now);
    if (!decision.shouldReap || !decision.reason) {
      continue;
    }

    reaped += 1;
    await sendPreStopSnapshot(machine, decision.reason);

    const terminate = machine.pricing === 'spot' || decision.reason === 'max_ttl_exceeded';
    if (machine.instance_id) {
      if (terminate) {
        await ec2Client.send(
          new TerminateInstancesCommand({ InstanceIds: [machine.instance_id] }),
        );
      } else {
        await ec2Client.send(new StopInstancesCommand({ InstanceIds: [machine.instance_id] }));
      }
    }

    await dynamoClient.send(
      new UpdateCommand({
        TableName: machinesTable,
        Key: { tenant_id: machine.tenant_id, machine_id: machine.machine_id },
        UpdateExpression: 'SET #state = :state, stop_reason = :reason, updated_at = :now',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: {
          ':state': terminate ? 'terminating' : 'stopping',
          ':reason': decision.reason,
          ':now': nowIso,
        },
      }),
    );

    await eventBridgeClient.send(
      new PutEventsCommand({
        Entries: [
          {
            EventBusName: eventBusName,
            Source: 'exorig.l1.idle-reaper',
            DetailType: 'exorig.machine.reaped',
            Detail: JSON.stringify({
              tenant_id: machine.tenant_id,
              machine_id: machine.machine_id,
              instance_id: machine.instance_id,
              reason: decision.reason,
              action: terminate ? 'terminate' : 'stop',
              idle_minutes: Number(decision.idleMinutes.toFixed(1)),
              uptime_minutes: Number(decision.uptimeMinutes.toFixed(1)),
              timestamp: nowIso,
            }),
          },
        ],
      }),
    );
  }

  return { inspected: candidates.length, reaped };
}
