import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { ArtifactError } from '../artifacts/index.js';

export class CatalogConflict extends ArtifactError {
  constructor() {
    super('Concurrent asset change, refresh and retry', 409);
  }
}
export interface Change {
  key: string;
  value: unknown;
  revision: number;
}
export interface RecordValue<T> {
  value: T;
  revision: number;
}
export class Catalog {
  private memory = new Map<string, RecordValue<unknown>>();
  private db?: DynamoDBDocumentClient;
  constructor(
    private table?: string,
    region?: string,
  ) {
    if (table)
      this.db = DynamoDBDocumentClient.from(new DynamoDBClient({ region }), {
        marshallOptions: { removeUndefinedValues: true },
      });
  }
  async get<T>(tenant: string, key: string): Promise<RecordValue<T> | undefined> {
    if (!this.db)
      return structuredClone(this.memory.get(JSON.stringify([tenant, key]))) as
        RecordValue<T> | undefined;
    const { Item } = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { tenant, key }, ConsistentRead: true }),
    );
    return Item as RecordValue<T> | undefined;
  }
  async list<T>(tenant: string, prefix: string): Promise<T[]> {
    const rows: T[] = [];
    if (!this.db) {
      for (const [id, row] of this.memory) {
        const [owner, key] = JSON.parse(id);
        if (owner === tenant && key.startsWith(prefix)) rows.push(structuredClone(row.value) as T);
      }
      return rows;
    }
    let cursor: import('@aws-sdk/lib-dynamodb').QueryCommandOutput['LastEvaluatedKey'];
    do {
      const page = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: '#tenant = :tenant AND begins_with(#k, :prefix)',
          ExpressionAttributeNames: { '#k': 'key', '#tenant': 'tenant' },
          ExpressionAttributeValues: { ':tenant': tenant, ':prefix': prefix },
          ExclusiveStartKey: cursor,
          ConsistentRead: true,
        }),
      );
      for (const row of page.Items ?? []) rows.push(row.value as T);
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    return rows;
  }
  async commit(tenant: string, changes: Change[]) {
    const conflict = () => new CatalogConflict();
    if (!this.db) {
      for (const c of changes)
        if ((this.memory.get(JSON.stringify([tenant, c.key]))?.revision ?? 0) !== c.revision)
          throw conflict();
      for (const c of changes)
        this.memory.set(JSON.stringify([tenant, c.key]), {
          revision: c.revision + 1,
          value: structuredClone(c.value),
        });
      return;
    }
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: changes.map((c) => ({
            Put: {
              TableName: this.table,
              Item: { tenant, key: c.key, value: c.value, revision: c.revision + 1 },
              ConditionExpression: c.revision ? 'revision = :revision' : 'attribute_not_exists(#k)',
              ExpressionAttributeNames: c.revision ? undefined : { '#k': 'key' },
              ExpressionAttributeValues: c.revision ? { ':revision': c.revision } : undefined,
            },
          })),
        }),
      );
    } catch (e) {
      if (e instanceof Error && e.name === 'TransactionCanceledException') {
        const reasons = (e as { CancellationReasons?: { Code: string }[] }).CancellationReasons;
        if (
          reasons?.some((r) => ['ConditionalCheckFailed', 'TransactionConflict'].includes(r.Code))
        )
          throw conflict();
      }
      throw e;
    }
  }
}
