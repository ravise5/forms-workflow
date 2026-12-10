/*
 * AWS stores for the runtime and the workflow API: records in DynamoDB, attachments in S3,
 * connection credentials in Secrets Manager. Clients come from the Lambda's role (no keys in
 * code or config).
 *
 * Settings (env):
 *   WORKFLOW_TABLE          DynamoDB table (pk S, sk S; TTL attribute expiresAt)
 *   ATTACHMENTS_BUCKET      S3 bucket for submitted files
 *   ATTACHMENTS_PREFIX      key prefix (default "forms-workflow/")
 *   SECRETS_PREFIX          Secrets Manager name prefix (default "forms-workflow/")
 *   SECRETS_KMS_KEY_ID      optional KMS key for new secrets
 *   RECORD_TTL_DAYS         how long submissions, runs and resume links are kept (default 30)
 *   AWS_REGION              set by Lambda
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createDynamoKv } from './dynamodb.js';
import { createS3Blobs } from './s3.js';
import { createSecretsManagerStore, withSecretEnv } from './secrets-manager.js';

export {
  createDynamoKv, createS3Blobs, createSecretsManagerStore, withSecretEnv,
};

/** Expiry (epoch seconds) of the records that hold form data: submissions, runs, resume links. */
export function recordTtl(days = 30) {
  const after = (value) => {
    const at = Date.parse(value?.createdAt || value?.startedAt || '');
    return Number.isFinite(at) ? at / 1000 + days * 86400 : undefined;
  };
  return {
    submission: after,
    run: after,
    exec: after,
    resume: (value) => {
      const at = Date.parse(value?.expiresAt || '');
      return Number.isFinite(at) ? at / 1000 + 86400 : undefined;
    },
  };
}

/**
 * @param {Object} env - Settings above
 * @param {Object} [clients] - {dynamodb, s3, secretsManager}, for tests
 * @returns {{kv, secrets, blobs, clients}}
 */
export function createAwsStores(env, clients = {}) {
  if (!env.WORKFLOW_TABLE) throw new Error('WORKFLOW_TABLE is required');
  const region = env.AWS_REGION;
  const dynamodb = clients.dynamodb || DynamoDBDocumentClient.from(new DynamoDBClient({ region }), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const s3 = clients.s3 || (env.ATTACHMENTS_BUCKET ? new S3Client({ region }) : null);
  const secretsManager = clients.secretsManager || new SecretsManagerClient({ region });
  const blobs = s3 ? createS3Blobs({ client: s3, bucket: env.ATTACHMENTS_BUCKET, prefix: env.ATTACHMENTS_PREFIX ?? 'forms-workflow/' }) : null;
  const kv = createDynamoKv({
    client: dynamodb, tableName: env.WORKFLOW_TABLE, blobs, ttl: recordTtl(Number(env.RECORD_TTL_DAYS) || 30),
  });
  return {
    kv,
    blobs,
    secrets: createSecretsManagerStore({
      client: secretsManager, kv, prefix: env.SECRETS_PREFIX ?? 'forms-workflow/', kmsKeyId: env.SECRETS_KMS_KEY_ID,
    }),
    clients: { dynamodb, s3, secretsManager },
  };
}
