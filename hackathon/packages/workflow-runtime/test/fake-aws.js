// In-memory stand-ins for the AWS SDK clients the runtime uses: each answers send(command) for
// the commands the AWS stores send, with DynamoDB's condition semantics where they matter.
const conflict = () => Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
const kind = (command) => command.constructor.name;

/** DynamoDBDocumentClient: Get, Put (conditions), Update (SET … if_not_exists), Delete, Query (paged). */
export function fakeDynamo({ pageSize = 2 } = {}) {
  const items = new Map();
  const id = ({ pk, sk }) => `${pk}\u0000${sk}`;
  const calls = [];
  return {
    items,
    calls,
    async send(command) {
      const { input } = command;
      calls.push(kind(command));
      switch (kind(command)) {
        case 'GetCommand': {
          const item = items.get(id(input.Key));
          return { Item: item && structuredClone(item) };
        }
        case 'PutCommand': {
          const current = items.get(id(input.Item));
          if (input.ConditionExpression === 'attribute_not_exists(pk)' && current) throw conflict();
          if (input.ConditionExpression === '#version = :version' && current?.version !== input.ExpressionAttributeValues[':version']) throw conflict();
          items.set(id(input.Item), structuredClone(input.Item));
          return {};
        }
        case 'UpdateCommand': {
          const current = items.get(id(input.Key)) || { ...input.Key };
          const values = input.ExpressionAttributeValues;
          items.set(id(input.Key), {
            ...current,
            json: values[':json'],
            version: (current.version ?? values[':zero']) + values[':one'],
            ...(values[':expiresAt'] && { expiresAt: values[':expiresAt'] }),
          });
          return {};
        }
        case 'DeleteCommand': {
          const current = items.get(id(input.Key));
          items.delete(id(input.Key));
          return { Attributes: current };
        }
        case 'QueryCommand': {
          const values = input.ExpressionAttributeValues;
          const all = [...items.values()]
            .filter((i) => i.pk === values[':pk'] && (!values[':sk'] || i.sk.startsWith(values[':sk'])))
            .sort((a, b) => a.sk.localeCompare(b.sk));
          const start = input.ExclusiveStartKey ? all.findIndex((i) => i.sk === input.ExclusiveStartKey.sk) + 1 : 0;
          const page = all.slice(start, start + pageSize);
          const more = start + pageSize < all.length;
          return { Items: structuredClone(page), ...(more && { LastEvaluatedKey: { pk: values[':pk'], sk: page.at(-1).sk } }) };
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
  const calls = [];
  return {
    secrets,
    calls,
    async send(command) {
      const { input } = command;
      calls.push(kind(command));
      switch (kind(command)) {
        case 'CreateSecretCommand':
          if (secrets.has(input.Name)) throw Object.assign(new Error('exists'), { name: 'ResourceExistsException' });
          secrets.set(input.Name, input.SecretString);
          return { ARN: `arn:aws:secretsmanager:test:${input.Name}`, Name: input.Name };
        case 'PutSecretValueCommand':
          secrets.set(input.SecretId, input.SecretString);
          return {};
        case 'GetSecretValueCommand':
          if (!secrets.has(input.SecretId)) throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
          return { SecretString: secrets.get(input.SecretId) };
        case 'DeleteSecretCommand':
          secrets.delete(input.SecretId);
          return {};
        default:
          throw new Error(`fakeSecretsManager: unexpected ${kind(command)}`);
      }
    },
  };
}
