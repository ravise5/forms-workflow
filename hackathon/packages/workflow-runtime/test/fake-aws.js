// In-memory stand-ins for the AWS SDK clients the runtime uses: each answers send(command) for
// the commands the AWS stores send, with DynamoDB's condition semantics where they matter.
const conflict = () => Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
const kind = (command) => command.constructor.name;

/**
 * DynamoDBDocumentClient over several tables: Get, Put (conditions), Update (SET with
 * if_not_exists, UPDATED_NEW), Delete, Query (table or gsi1, begins_with, order, Limit, pages) and
 * Scan (FilterExpression on #type). Optional latency, to exercise concurrency.
 */
export function fakeDynamo({ pageSize = 2, latencyMs = 0 } = {}) {
  const tables = new Map();
  const table = (name) => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };
  const id = ({ pk, sk }) => `${pk}\u0000${sk}`;
  const calls = [];
  const wait = () => (latencyMs ? new Promise((r) => { setTimeout(r, Math.random() * latencyMs); }) : null);
  const resolveName = (names, token) => (token.startsWith('#') ? names[token] : token);

  function query(input, all) {
    const names = input.ExpressionAttributeNames || {};
    const values = input.ExpressionAttributeValues;
    const [, pkName, pkValue] = /^(\S+) = (:\w+)/.exec(input.KeyConditionExpression);
    const begins = /begins_with\((\S+), (:\w+)\)/.exec(input.KeyConditionExpression);
    const pkAttr = resolveName(names, pkName);
    const sortKey = input.IndexName ? 'gsi1sk' : 'sk';
    const skAttr = begins ? resolveName(names, begins[1]) : sortKey;
    const items = all.filter((i) => i[pkAttr] === values[pkValue] && (!begins || String(i[skAttr]).startsWith(values[begins[2]])))
      .sort((x, y) => String(x[skAttr]).localeCompare(String(y[skAttr])));
    return input.ScanIndexForward === false ? items.reverse() : items;
  }

  function page(items, input) {
    const size = Math.min(pageSize, input.Limit ?? Infinity);
    const start = input.ExclusiveStartKey ? items.findIndex((i) => id(i) === id(input.ExclusiveStartKey)) + 1 : 0;
    const slice = items.slice(start, start + size);
    const more = start + size < items.length;
    return { Items: structuredClone(slice), ...(more && { LastEvaluatedKey: { pk: slice.at(-1).pk, sk: slice.at(-1).sk } }) };
  }

  return {
    tables,
    calls,
    item: (name, pk, sk) => table(name).get(id({ pk, sk })),
    async send(command) {
      const { input } = command;
      calls.push(kind(command));
      await wait();
      const rows = table(input.TableName);
      switch (kind(command)) {
        case 'GetCommand': {
          const found = rows.get(id(input.Key));
          return { Item: found && structuredClone(found) };
        }
        case 'PutCommand': {
          const current = rows.get(id(input.Item));
          if (input.ConditionExpression === 'attribute_not_exists(pk)' && current) throw conflict();
          if (input.ConditionExpression === '#version = :version' && current?.version !== input.ExpressionAttributeValues[':version']) throw conflict();
          rows.set(id(input.Item), structuredClone(input.Item));
          return {};
        }
        case 'UpdateCommand': {
          const names = input.ExpressionAttributeNames;
          const values = input.ExpressionAttributeValues;
          const next = { ...(rows.get(id(input.Key)) || input.Key) };
          const updated = {};
          input.UpdateExpression.replace(/^SET /, '').split(/, (?=#)/).forEach((part) => {
            const counter = /^(#\w+) = if_not_exists\(#\w+, (:\w+)\) \+ (:\w+)$/.exec(part);
            const [, nameToken, valueToken] = /^(#\w+) = (:\w+)$/.exec(part) || [];
            if (counter) {
              const attr = names[counter[1]];
              next[attr] = (next[attr] ?? values[counter[2]]) + values[counter[3]];
              updated[attr] = next[attr];
            } else {
              next[names[nameToken]] = values[valueToken];
              updated[names[nameToken]] = values[valueToken];
            }
          });
          rows.set(id(input.Key), next);
          return input.ReturnValues === 'UPDATED_NEW' ? { Attributes: updated } : {};
        }
        case 'DeleteCommand': {
          const current = rows.get(id(input.Key));
          rows.delete(id(input.Key));
          return { Attributes: current };
        }
        case 'QueryCommand':
          return page(query(input, [...rows.values()]), input);
        case 'ScanCommand': {
          const value = input.ExpressionAttributeValues[':type'];
          const items = [...rows.values()].filter((i) => i.type === value).sort((x, y) => id(x).localeCompare(id(y)));
          return page(items, input);
        }
        default:
          throw new Error(`fakeDynamo: unexpected ${kind(command)}`);
      }
    },
  };
}

export function fakeS3() {
  const objects = new Map();
  return {
    objects,
    async send(command) {
      const { input } = command;
      if (kind(command) === 'PutObjectCommand') {
        objects.set(input.Key, {
          bytes: new Uint8Array(input.Body), contentType: input.ContentType, metadata: input.Metadata,
        });
        return {};
      }
      if (kind(command) === 'GetObjectCommand') {
        const object = objects.get(input.Key);
        if (!object) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
        return { Body: { transformToByteArray: async () => object.bytes }, ContentType: object.contentType, Metadata: object.metadata };
      }
      throw new Error(`fakeS3: unexpected ${kind(command)}`);
    },
  };
}

export function fakeSecretsManager(initial = {}) {
  const secrets = new Map(Object.entries(initial));
  const deleted = new Set();
  const calls = [];
  return {
    secrets,
    deleted,
    calls,
    async send(command) {
      const { input } = command;
      calls.push(kind(command));
      switch (kind(command)) {
        case 'CreateSecretCommand':
          if (deleted.has(input.Name)) {
            throw Object.assign(new Error("You can't create this secret because a secret with this name is already scheduled for deletion."), { name: 'InvalidRequestException' });
          }
          if (secrets.has(input.Name)) throw Object.assign(new Error('exists'), { name: 'ResourceExistsException' });
          secrets.set(input.Name, input.SecretString);
          return { ARN: `arn:aws:secretsmanager:test:${input.Name}`, Name: input.Name };
        case 'RestoreSecretCommand':
          deleted.delete(input.SecretId);
          return {};
        case 'PutSecretValueCommand':
          secrets.set(input.SecretId, input.SecretString);
          return {};
        case 'GetSecretValueCommand':
          if (!secrets.has(input.SecretId) || deleted.has(input.SecretId)) throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
          return { SecretString: secrets.get(input.SecretId) };
        case 'DeleteSecretCommand':
          deleted.add(input.SecretId);
          return {};
        default:
          throw new Error(`fakeSecretsManager: unexpected ${kind(command)}`);
      }
    },
  };
}
