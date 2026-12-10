/*
 * The runtime's record store (store.js interface) on one DynamoDB table.
 *   Table: partition key `pk` (S), sort key `sk` (S). A record key `type:id` is stored as
 *   pk = type, sk = id, so list('type:') is a query on one partition.
 *   Item: {pk, sk, json: the record as JSON, version: N, expiresAt?: N (epoch seconds, for TTL)}.
 *   The record is kept as a JSON string: it round-trips exactly (no type mapping) and stays well
 *   under the 400 KB item limit for submissions and runs of the demo size.
 * update(key, fn) is optimistic: read, apply fn, write only if `version` didn't change; retried
 * on a conflict. create(key, value) is a conditional put (attribute_not_exists): the idempotency
 * guard for submissions.
 * Attachments (putBlob, getBlob) go to the blob store given (S3), for the gateway's store interface.
 */
import {
  DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

const MAX_ATTEMPTS = 8;

export function splitKey(key) {
  const text = String(key);
  const index = text.indexOf(':');
  if (index <= 0) throw new Error(`Record keys look like type:id (got "${text}")`);
  return { pk: text.slice(0, index), sk: text.slice(index + 1) };
}

const isConflict = (e) => e?.name === 'ConditionalCheckFailedException';

/**
 * @param {Object} options
 * @param {Object} options.client - DynamoDBDocumentClient (or anything with send(command))
 * @param {string} options.tableName
 * @param {Object} [options.blobs] - {put(key, bytes, meta), get(key)}
 * @param {Object<string, Function>} [options.ttl] - Per record type: (value) → epoch seconds to expire at
 */
export function createDynamoKv({
  client, tableName, blobs = null, ttl = {},
}) {
  const expiry = (pk, value) => {
    const at = ttl[pk]?.(value);
    return Number.isFinite(at) ? { expiresAt: Math.floor(at) } : {};
  };

  async function read(key) {
    const { Item } = await client.send(new GetCommand({ TableName: tableName, Key: splitKey(key), ConsistentRead: true }));
    return Item ? { value: JSON.parse(Item.json), version: Number(Item.version) || 0 } : null;
  }

  return {
    async get(key) {
      return (await read(key))?.value ?? null;
    },

    async put(key, value) {
      const { pk, sk } = splitKey(key);
      const { expiresAt } = expiry(pk, value);
      await client.send(new UpdateCommand({
        TableName: tableName,
        Key: { pk, sk },
        UpdateExpression: `SET #json = :json, #version = if_not_exists(#version, :zero) + :one${expiresAt ? ', #expiresAt = :expiresAt' : ''}`,
        ExpressionAttributeNames: { '#json': 'json', '#version': 'version', ...(expiresAt && { '#expiresAt': 'expiresAt' }) },
        ExpressionAttributeValues: {
          ':json': JSON.stringify(value), ':zero': 0, ':one': 1, ...(expiresAt && { ':expiresAt': expiresAt }),
        },
      }));
    },

    async create(key, value) {
      const { pk, sk } = splitKey(key);
      try {
        await client.send(new PutCommand({
          TableName: tableName,
          Item: {
            pk, sk, json: JSON.stringify(value), version: 1, ...expiry(pk, value),
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        }));
        return true;
      } catch (e) {
        if (isConflict(e)) return false;
        throw e;
      }
    },

    async update(key, fn) {
      const { pk, sk } = splitKey(key);
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        const current = await read(key);
        if (!current) return null;
        const next = fn(structuredClone(current.value));
        try {
          // eslint-disable-next-line no-await-in-loop
          await client.send(new PutCommand({
            TableName: tableName,
            Item: {
              pk, sk, json: JSON.stringify(next), version: current.version + 1, ...expiry(pk, next),
            },
            ConditionExpression: '#version = :version',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':version': current.version },
          }));
          return next;
        } catch (e) {
          if (!isConflict(e)) throw e;
        }
      }
      throw new Error(`Too many concurrent updates of ${key}`);
    },

    async delete(key) {
      const { Attributes } = await client.send(new DeleteCommand({ TableName: tableName, Key: splitKey(key), ReturnValues: 'ALL_OLD' }));
      return Boolean(Attributes);
    },

    /** Records whose key starts with `prefix` ("type:" or "type:idPrefix"). */
    async list(prefix) {
      const { pk, sk } = splitKey(prefix);
      const values = [];
      let ExclusiveStartKey;
      do {
        // eslint-disable-next-line no-await-in-loop
        const page = await client.send(new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: sk ? '#pk = :pk AND begins_with(#sk, :sk)' : '#pk = :pk',
          ExpressionAttributeNames: { '#pk': 'pk', ...(sk && { '#sk': 'sk' }) },
          ExpressionAttributeValues: { ':pk': pk, ...(sk && { ':sk': sk }) },
          ConsistentRead: true,
          ExclusiveStartKey,
        }));
        (page.Items || []).forEach((item) => values.push(JSON.parse(item.json)));
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return values;
    },

    async putBlob(key, bytes, meta) {
      if (!blobs) throw new Error('No blob store is configured');
      return blobs.put(key, bytes, meta);
    },

    async getBlob(key) {
      return blobs ? blobs.get(key) : null;
    },
  };
}
