/*
 * The runtime's record store (store.js interface) on the three DynamoDB tables of the Forms dev
 * account. Records keep their store keys (`type:id`); this maps each record type to a table and
 * to its keys:
 *
 *   forms-workflow-automations   pk, sk; gsi1 (gsi1pk, gsi1sk)
 *     automation:{id}             AUTOMATION#{id}       META             gsi1: SITE#{org}/{site}, AUTOMATION#{id}
 *     workflow:{id}               AUTOMATION#{id}       ACTIVE           activated definition, version, active flag
 *     workflow-version:{id}/{n}   AUTOMATION#{id}       VERSION#{n}      one item per definition version (n zero-padded)
 *     generation:{id}             GENERATION#{id}       GENERATION       generated drafts (app)
 *     refinement:{id}             REFINEMENT#{id}       REFINEMENT
 *   forms-workflow-runs           pk, sk; gsi1 (gsi1pk, gsi1sk); TTL expiresAt
 *     submission:{id}             RUN#{submissionId}    SUBMISSION       status, history, audit, data
 *     exec:{id}                   RUN#{submissionId}    EXEC             idempotency claim
 *     run:{id}                    RUN#{submissionId}    RUN              gsi1: AUTOMATION#{automationId}, {startedAt}
 *     resume:{hash}               RESUME#{hash}         RESUME           review links (sha-256 of the token)
 *     counter:{name}              COUNTER#{name}        COUNTER          run numbers: a number attribute `n`, incremented atomically
 *   forms-workflow-connections    pk, sk
 *     connection:{id}             SITE#{org}/{site}     CONNECTION#{id}
 *     secret:{id}                 SITE#{org}/{site}     SECRET#{id}      credential metadata (values: Secrets Manager)
 *     table:{name}                SITE#{org}/{site}     TABLE#{name}     data tables for lookup steps
 *
 * A run's id is the id of the submission that started it, so a submission, its claim and its run
 * share a partition. Each item holds the record as JSON (`json`, exact round trip), a `version`
 * for optimistic updates (update() writes only if it didn't change, and retries), and `type`.
 * create() is a conditional put (attribute_not_exists): the idempotency guard for submissions.
 * Listing: connections, secrets and tables query the site's partition; automations query gsi1;
 * list('run:', {automationId}) queries gsi1; other types are scanned (dev volumes; TTL keeps the
 * runs table small). Attachments (putBlob, getBlob) go to the blob store given (S3).
 */
import {
  DeleteCommand, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

const MAX_ATTEMPTS = 8;
const DAY = 86400;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export const DEFAULT_TABLES = {
  automations: 'forms-workflow-automations',
  runs: 'forms-workflow-runs',
  connections: 'forms-workflow-connections',
};

export function splitKey(key) {
  const text = String(key);
  const index = text.indexOf(':');
  if (index <= 0) throw new Error(`Record keys look like type:id (got "${text}")`);
  return { type: text.slice(0, index), id: text.slice(index + 1) };
}

const epoch = (iso) => {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
};

/**
 * Where each record type lives. key(id, site) → {pk, sk}; gsi(value, site) → {gsi1pk, gsi1sk};
 * ttl(value, days) → epoch seconds; partition(idPrefix, site) → the Query (table or gsi1) that
 * lists the type.
 */
export function schemaFor(tables) {
  const after = (field) => (value, days) => {
    const at = epoch(value?.[field]);
    return at === undefined ? undefined : at + days * DAY;
  };
  const sitePartition = (prefix) => (id, site) => ({ pk: ['pk', `SITE#${site}`], sk: ['sk', `${prefix}#${id}`] });
  return {
    automation: {
      table: tables.automations,
      key: (id) => ({ pk: `AUTOMATION#${id}`, sk: 'META' }),
      gsi: (value, site) => ({ gsi1pk: `SITE#${site}`, gsi1sk: `AUTOMATION#${value.id}` }),
      partition: (id, site) => ({ index: 'gsi1', pk: ['gsi1pk', `SITE#${site}`], sk: ['gsi1sk', `AUTOMATION#${id}`] }),
    },
    workflow: { table: tables.automations, key: (id) => ({ pk: `AUTOMATION#${id}`, sk: 'ACTIVE' }) },
    'workflow-version': {
      table: tables.automations,
      key: (id) => {
        const [automationId, n] = id.split('/');
        return { pk: `AUTOMATION#${automationId}`, sk: `VERSION#${String(n).padStart(6, '0')}` };
      },
    },
    generation: { table: tables.automations, key: (id) => ({ pk: `GENERATION#${id}`, sk: 'GENERATION' }) },
    refinement: { table: tables.automations, key: (id) => ({ pk: `REFINEMENT#${id}`, sk: 'REFINEMENT' }) },
    submission: { table: tables.runs, key: (id) => ({ pk: `RUN#${id}`, sk: 'SUBMISSION' }), ttl: after('createdAt') },
    exec: { table: tables.runs, key: (id) => ({ pk: `RUN#${id}`, sk: 'EXEC' }), ttl: after('at') },
    run: {
      table: tables.runs,
      key: (id) => ({ pk: `RUN#${id}`, sk: 'RUN' }),
      gsi: (value) => (value.automationId ? { gsi1pk: `AUTOMATION#${value.automationId}`, gsi1sk: value.startedAt || '' } : {}),
      ttl: after('startedAt'),
    },
    resume: {
      table: tables.runs,
      key: (id) => ({ pk: `RESUME#${id}`, sk: 'RESUME' }),
      // a day after the link expires
      ttl: (value) => {
        const at = epoch(value?.expiresAt);
        return at === undefined ? undefined : at + DAY;
      },
    },
    counter: { table: tables.runs, key: (id) => ({ pk: `COUNTER#${id}`, sk: 'COUNTER' }) },
    connection: {
      table: tables.connections, key: (id, site) => ({ pk: `SITE#${site}`, sk: `CONNECTION#${id}` }), partition: sitePartition('CONNECTION'),
    },
    secret: {
      table: tables.connections, key: (id, site) => ({ pk: `SITE#${site}`, sk: `SECRET#${id}` }), partition: sitePartition('SECRET'),
    },
    table: {
      table: tables.connections, key: (id, site) => ({ pk: `SITE#${site}`, sk: `TABLE#${id}` }), partition: sitePartition('TABLE'),
    },
  };
}

const isConflict = (e) => e?.name === 'ConditionalCheckFailedException';

/**
 * @param {Object} options
 * @param {Object} options.client - DynamoDBDocumentClient (or anything with send(command))
 * @param {Object} [options.tables] - {automations, runs, connections} table names
 * @param {string} options.site - "{org}/{site}": the site connections, secrets and automations belong to
 * @param {Object} [options.blobs] - {put(key, bytes, meta), get(key)}
 * @param {number} [options.ttlDays] - How long submissions and runs are kept (default 30)
 */
export function createDynamoStore({
  client, tables = {}, site, blobs = null, ttlDays = 30,
}) {
  if (!site || !/^[\w.-]+\/[\w.-]+$/.test(site)) throw new Error(`The store needs the site as "{org}/{site}" (got "${site}")`);
  const schema = schemaFor({ ...DEFAULT_TABLES, ...tables });

  function locate(key) {
    const { type, id } = splitKey(key);
    const kind = schema[type];
    if (!kind) throw new Error(`No table for "${type}" records`);
    return {
      type, kind, table: kind.table, keys: kind.key(id, site),
    };
  }

  function item(where, value, version) {
    const ttl = where.kind.ttl?.(value, ttlDays);
    return {
      ...where.keys,
      ...(where.kind.gsi ? where.kind.gsi(value, site) : {}),
      type: where.type,
      json: JSON.stringify(value),
      version,
      ...(ttl !== undefined && { expiresAt: ttl }),
    };
  }

  async function read(where) {
    const { Item } = await client.send(new GetCommand({ TableName: where.table, Key: where.keys, ConsistentRead: true }));
    if (!Item) return null;
    return { value: Item.json ? JSON.parse(Item.json) : { value: Item.n }, version: Number(Item.version) || 0 };
  }

  async function pages(params, { scan = false, limit = Infinity } = {}) {
    const values = [];
    let ExclusiveStartKey;
    do {
      const input = { ...params, ExclusiveStartKey, ...(Number.isFinite(limit) && { Limit: limit - values.length }) };
      // eslint-disable-next-line no-await-in-loop
      const page = await client.send(scan ? new ScanCommand(input) : new QueryCommand(input));
      (page.Items || []).forEach((i) => values.push(JSON.parse(i.json)));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey && values.length < limit);
    return values;
  }

  return {
    site,

    async get(key) {
      return (await read(locate(key)))?.value ?? null;
    },

    async put(key, value) {
      const where = locate(key);
      const {
        pk, sk, version, ...rest
      } = item(where, value, 0);
      const names = Object.keys(rest);
      // keeps `version` increasing, so a concurrent update() notices the change
      await client.send(new UpdateCommand({
        TableName: where.table,
        Key: { pk, sk },
        UpdateExpression: `SET ${names.map((n, i) => `#a${i} = :a${i}`).join(', ')}, #version = if_not_exists(#version, :zero) + :one`,
        ExpressionAttributeNames: { ...Object.fromEntries(names.map((n, i) => [`#a${i}`, n])), '#version': 'version' },
        ExpressionAttributeValues: { ...Object.fromEntries(names.map((n, i) => [`:a${i}`, rest[n]])), ':zero': version, ':one': 1 },
      }));
    },

    /** Adds one to a counter (starting from `start`) and returns the new value: one atomic update. */
    async increment(key, start = 0) {
      const where = locate(key);
      const { Attributes } = await client.send(new UpdateCommand({
        TableName: where.table,
        Key: where.keys,
        UpdateExpression: 'SET #n = if_not_exists(#n, :start) + :one, #type = :type',
        ExpressionAttributeNames: { '#n': 'n', '#type': 'type' },
        ExpressionAttributeValues: { ':start': start, ':one': 1, ':type': where.type },
        ReturnValues: 'UPDATED_NEW',
      }));
      return Number(Attributes.n);
    },

    async create(key, value) {
      const where = locate(key);
      try {
        await client.send(new PutCommand({
          TableName: where.table, Item: item(where, value, 1), ConditionExpression: 'attribute_not_exists(pk)',
        }));
        return true;
      } catch (e) {
        if (isConflict(e)) return false;
        throw e;
      }
    },

    async update(key, fn) {
      const where = locate(key);
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        const current = await read(where);
        if (!current) return null;
        const next = fn(structuredClone(current.value));
        try {
          // eslint-disable-next-line no-await-in-loop
          await client.send(new PutCommand({
            TableName: where.table,
            Item: item(where, next, current.version + 1),
            ConditionExpression: '#version = :version',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':version': current.version },
          }));
          return next;
        } catch (e) {
          if (!isConflict(e)) throw e;
          // eslint-disable-next-line no-await-in-loop
          await sleep(Math.random() * 25 * attempt);
        }
      }
      throw new Error(`Too many concurrent updates of ${key}`);
    },

    async delete(key) {
      const where = locate(key);
      const { Attributes } = await client.send(new DeleteCommand({ TableName: where.table, Key: where.keys, ReturnValues: 'ALL_OLD' }));
      return Boolean(Attributes);
    },

    /**
     * Records whose key starts with `prefix` ("type:" or "type:idPrefix").
     * @param {Object} [options] - {automationId, limit}: the newest runs of one automation (gsi1)
     */
    async list(prefix, { automationId, limit } = {}) {
      const { type, id } = splitKey(prefix);
      const kind = schema[type];
      if (!kind) throw new Error(`No table for "${type}" records`);
      if (type === 'run' && automationId) {
        return pages({
          TableName: kind.table,
          IndexName: 'gsi1',
          KeyConditionExpression: 'gsi1pk = :pk',
          ExpressionAttributeValues: { ':pk': `AUTOMATION#${automationId}` },
          ScanIndexForward: false,
        }, { limit: limit || Infinity });
      }
      if (kind.partition) {
        const { index, pk, sk } = kind.partition(id, site);
        return pages({
          TableName: kind.table,
          ...(index && { IndexName: index }),
          KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :sk)',
          ExpressionAttributeNames: { '#pk': pk[0], '#sk': sk[0] },
          ExpressionAttributeValues: { ':pk': pk[1], ':sk': sk[1] },
          // GSIs are eventually consistent
          ...(!index && { ConsistentRead: true }),
        });
      }
      const values = await pages({
        TableName: kind.table,
        FilterExpression: '#type = :type',
        ExpressionAttributeNames: { '#type': 'type' },
        ExpressionAttributeValues: { ':type': type },
        ConsistentRead: true,
      }, { scan: true });
      return id ? values.filter((v) => String(v.id ?? '').startsWith(id)) : values;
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
