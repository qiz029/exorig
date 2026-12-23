import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { SendCommandCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { EventBridgeEvent } from 'aws-lambda';

const region = process.env.AWS_REGION ?? 'us-east-2';
const dynamoClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
const ssmClient = new SSMClient({ region });
const eventBridgeClient = new EventBridgeClient({ region });

export interface SpotInterruptionDetail {
  readonly 'instance-id': string;
  readonly 'instance-action': 'hibernate' | 'stop' | 'terminate';
}

interface MachineLookupItem {
  readonly tenant_id: string;
  readonly machine_id: string;
  readonly os?: 'linux' | 'windows';
}

/**
 * Handles AWS EC2 Spot Instance Interruption Warning (2-minute notice).
 * Immediately dispatches an SSM Run Command to flush worker state & WIP snapshot
 * before EC2 reclaims the Spot capacity, and emits a domain-agnostic L1 event.
 */
export async function handler(
  event: EventBridgeEvent<'EC2 Spot Instance Interruption Warning', SpotInterruptionDetail>,
): Promise<{ readonly instanceId: string; readonly snapshotDispatched: boolean }> {
  const machinesTable = process.env.MACHINES_TABLE_NAME;
  const eventBusName = process.env.EVENT_BUS_NAME;

  if (!machinesTable || !eventBusName) {
    throw new Error('Missing required Spot Interruption handler environment variables');
  }

  const instanceId = event.detail['instance-id'];
  const instanceAction = event.detail['instance-action'];
  const nowIso = new Date().toISOString();

  const lookup = await dynamoClient.send(
    new QueryCommand({
      TableName: machinesTable,
      IndexName: 'by-instance-id',
      KeyConditionExpression: 'instance_id = :iid',
      ExpressionAttributeValues: { ':iid': instanceId },
      Limit: 1,
    }),
  );

  const machine = (lookup.Items?.[0] as MachineLookupItem | undefined) ?? undefined;
  const isWindows = machine?.os === 'windows';

  let snapshotDispatched = false;
  try {
    await ssmClient.send(
      new SendCommandCommand({
        InstanceIds: [instanceId],
        DocumentName: isWindows ? 'AWS-RunPowerShellScript' : 'AWS-RunShellScript',
        Comment: `ExoRig L1 Spot 2-minute interruption emergency snapshot (${instanceAction})`,
        Parameters: {
          commands: isWindows
            ? [
                'if (Test-Path "C:\\ProgramData\\ExoRig\\bin\\exorig-sidecar.exe") { & "C:\\ProgramData\\ExoRig\\bin\\exorig-sidecar.exe" emergency-snapshot --reason spot-interruption }',
              ]
            : [
                'if [ -x /opt/exorig/bin/exorig-sidecar ]; then /opt/exorig/bin/exorig-sidecar emergency-snapshot --reason spot-interruption || true; fi',
              ],
        },
        TimeoutSeconds: 90,
      }),
    );
    snapshotDispatched = true;
  } catch (err) {
    console.warn(`Failed to dispatch SSM snapshot for Spot instance ${instanceId}:`, err);
  }

  if (machine) {
    await dynamoClient.send(
      new UpdateCommand({
        TableName: machinesTable,
        Key: { tenant_id: machine.tenant_id, machine_id: machine.machine_id },
        UpdateExpression: 'SET #state = :state, stop_reason = :reason, updated_at = :now',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: {
          ':state': 'spot_interrupting',
          ':reason': `spot_${instanceAction}`,
          ':now': nowIso,
        },
      }),
    );
  }

  await eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: eventBusName,
          Source: 'exorig.l1.spot-interruption',
          DetailType: 'exorig.machine.spot_interruption',
          Detail: JSON.stringify({
            tenant_id: machine?.tenant_id ?? 'unknown',
            machine_id: machine?.machine_id ?? 'unknown',
            instance_id: instanceId,
            instance_action: instanceAction,
            snapshot_dispatched: snapshotDispatched,
            timestamp: nowIso,
          }),
        },
      ],
    }),
  );

  return { instanceId, snapshotDispatched };
}
