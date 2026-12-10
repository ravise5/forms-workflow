/*
 * AWS stores for the runtime and the workflow API: records in DynamoDB, attachments in S3,
 * connection credentials in Secrets Manager. Clients come from the Lambda's role (no keys in
 * code or config). One store per site ({org}/{site}): connections and automations belong to a site.
 *
 * Settings (env), with the Forms dev account's resources as defaults:
 *   WORKFLOW_AUTOMATIONS_TABLE   forms-workflow-automations (pk, sk; gsi1)
 *   WORKFLOW_RUNS_TABLE          forms-workflow-runs (pk, sk; gsi1; TTL expiresAt)
 *   WORKFLOW_CONNECTIONS_TABLE   forms-workflow-connections (pk, sk)
 *   ATTACHMENTS_BUCKET           S3 bucket for submitted files (objects expire after 7 days)
 *   ATTACHMENTS_PREFIX           key prefix (default "attachments/")
 *   SECRETS_PREFIX               Secrets Manager prefix (default /helix-deploy/vega/forms-workflow/)
 *   SECRETS_KMS_KEY_ID           optional KMS key for new secrets
 *   WORKFLOW_SITE                the site when a request doesn't name one ({org}/{site})
 *   RECORD_TTL_DAYS              how long submissions and runs are kept (default 30)
 *   AWS_REGION                   set by Lambda
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createDynamoStore, DEFAULT_TABLES, schemaFor } from './dynamodb.js';
import { createS3Blobs } from './s3.js';
import { createSecretsManagerStore, DEFAULT_SECRETS_PREFIX, withSecretEnv } from './secrets-manager.js';

export {
  createDynamoStore, createS3Blobs, createSecretsManagerStore, DEFAULT_TABLES, schemaFor, withSecretEnv,
};

/** The site ({org}/{site}) of an AEM host name ({ref}--{site}--{org}.aem.page|live), or null. */
export function siteOfHost(hostname) {
  const [, site, org] = /^[a-z0-9-]+--([a-z0-9-]+)--([a-z0-9-]+)\.aem\.(?:page|live)$/i.exec(String(hostname || '')) || [];
  return site ? `${org}/${site}`.toLowerCase() : null;
}

/** AWS SDK clients, shared by the stores of every site. */
export function createAwsClients(env) {
  const region = env.AWS_REGION;
  return {
    dynamodb: DynamoDBDocumentClient.from(new DynamoDBClient({ region }), { marshallOptions: { removeUndefinedValues: true } }),
    s3: new S3Client({ region }),
    secretsManager: new SecretsManagerClient({ region }),
  };
}

/**
 * @param {Object} env - Settings above
 * @param {Object} [options]
 * @param {Object} [options.clients] - {dynamodb, s3, secretsManager} (default: new clients)
 * @param {string} [options.site] - "{org}/{site}" (default WORKFLOW_SITE)
 * @returns {{kv, secrets, blobs, clients, site}}
 */
export function createAwsStores(env, { clients: given = {}, site = env.WORKFLOW_SITE } = {}) {
  const clients = { ...(given.dynamodb && given.secretsManager ? {} : createAwsClients(env)), ...given };
  const blobs = env.ATTACHMENTS_BUCKET
    ? createS3Blobs({ client: clients.s3, bucket: env.ATTACHMENTS_BUCKET, prefix: env.ATTACHMENTS_PREFIX ?? 'attachments/' }) : null;
  const kv = createDynamoStore({
    client: clients.dynamodb,
    tables: {
      automations: env.WORKFLOW_AUTOMATIONS_TABLE || DEFAULT_TABLES.automations,
      runs: env.WORKFLOW_RUNS_TABLE || DEFAULT_TABLES.runs,
      connections: env.WORKFLOW_CONNECTIONS_TABLE || DEFAULT_TABLES.connections,
    },
    site,
    blobs,
    ttlDays: Number(env.RECORD_TTL_DAYS) || 30,
  });
  return {
    kv,
    blobs,
    site,
    clients,
    secrets: createSecretsManagerStore({
      client: clients.secretsManager, kv, site, prefix: env.SECRETS_PREFIX || DEFAULT_SECRETS_PREFIX, kmsKeyId: env.SECRETS_KMS_KEY_ID,
    }),
  };
}
