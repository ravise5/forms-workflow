/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
/*
 * The workflow API and its AWS helpers on a laptop, against the Forms dev account (used by
 * hackathon `npm run local:aws`). AWS credentials come from the default chain (KLAM in
 * ~/.aws/credentials). Secret values and account ids are never logged.
 *   loadAwsSettings()      the API's and the workflow service's settings from Secrets Manager
 *   readJsonSecret()       another secret's values (the demo services' mock credentials)
 *   queueConsumers()       the event source mappings on a queue (the deployed workflow service)
 *   createLocalApi()       the API's fetch handler (same code as the Lambda)
 *   createAwsTools()       FSS cache entries, the demo seed, and cleanup of a site's items
 */
import { createRequire } from 'node:module';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { createWorkflowRuntime } from '@forms-workflow/runtime';
import { createAwsClients, createAwsStores } from '@forms-workflow/runtime/aws';
import { createWorkflowApi } from '../src/api.js';

// the runtime package's AWS SDK (DynamoDB document client commands, S3)
const require = createRequire(import.meta.resolve('@forms-workflow/runtime/aws'));
const {
  DeleteCommand, GetCommand, QueryCommand, ScanCommand,
} = require('@aws-sdk/lib-dynamodb');
const { DeleteObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3');

export const API_SECRET = '/helix-deploy/vega/forms-workflow-api';
export const SERVICE_SECRET = '/helix-deploy/vega/forms-workflow-service';
export const FSS_CACHE_TABLE = 'forms-source-location-cache';

/**
 * Reads the two service secrets (as helix-shared-secrets does in the Lambdas) and the account id
 * (from a secret's ARN, so no STS call is needed).
 * @returns {Promise<{account: string, api: Object, serviceJson: string}>}
 */
export async function loadAwsSettings({ region = 'ap-south-1', client = new SecretsManagerClient({ region }) } = {}) {
  const read = (id) => client.send(new GetSecretValueCommand({ SecretId: id }));
  const [api, service] = await Promise.all([read(API_SECRET), read(SERVICE_SECRET)]);
  const account = String(api.ARN || '').split(':')[4];
  return { account, api: JSON.parse(api.SecretString), serviceJson: service.SecretString };
}

/**
 * The event source mappings that feed a queue to a Lambda function (e.g. the deployed workflow
 * service on form-submission-workflow.fifo): [{uuid, state, functionArn}].
 */
export async function queueConsumers(queueArn, { region = 'ap-south-1', client } = {}) {
  const { LambdaClient, ListEventSourceMappingsCommand } = await import('@aws-sdk/client-lambda');
  const lambda = client || new LambdaClient({ region });
  const { EventSourceMappings = [] } = await lambda.send(new ListEventSourceMappingsCommand({ EventSourceArn: queueArn }));
  return EventSourceMappings.map((m) => ({ uuid: m.UUID, state: m.State, functionArn: m.FunctionArn }));
}

/** A JSON secret's values (e.g. the demo services' mock credentials). Never logged. */
export async function readJsonSecret(id, { region = 'ap-south-1', client = new SecretsManagerClient({ region }) } = {}) {
  const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: id }));
  return JSON.parse(SecretString);
}

/**
 * The workflow API as a fetch handler: (Request) => Response.
 * @param {Object} env - The API secret's values plus the local settings
 */
export function createLocalApi(env, { log = { info: () => {}, error: () => {} } } = {}) {
  const api = createWorkflowApi();
  return (request) => api.handle(request, { env, log });
}

const siteHostPattern = (site) => {
  const [org, name] = site.split('/');
  return new RegExp(`^[a-z0-9-]+--${name}--${org}\\.aem\\.(?:page|live)$`, 'i');
};

/**
 * @param {Object} env - AWS_REGION, ATTACHMENTS_BUCKET, table names (defaults: Forms dev)
 * @param {string} site - "{org}/{site}"
 */
export function createAwsTools(env, site) {
  const clients = createAwsClients(env);
  const stores = createAwsStores(env, { clients, site });
  const db = clients.dynamodb;
  const tables = {
    automations: env.WORKFLOW_AUTOMATIONS_TABLE || 'forms-workflow-automations',
    runs: env.WORKFLOW_RUNS_TABLE || 'forms-workflow-runs',
    connections: env.WORKFLOW_CONNECTIONS_TABLE || 'forms-workflow-connections',
    cache: env.FORMS_SOURCE_LOCATION_CACHE || FSS_CACHE_TABLE,
  };
  const siteHost = siteHostPattern(site);

  async function scan(TableName, extra = {}) {
    const items = [];
    let ExclusiveStartKey;
    do {
      // eslint-disable-next-line no-await-in-loop
      const page = await db.send(new ScanCommand({ TableName, ExclusiveStartKey, ...extra }));
      items.push(...(page.Items || []));
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
  }

  async function query(TableName, pk) {
    const { Items = [] } = await db.send(new QueryCommand({
      TableName, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': pk },
    }));
    return Items;
  }

  const parse = (item) => {
    try {
      return typeof item.json === 'string' ? JSON.parse(item.json) : item.json || {};
    } catch (e) {
      return {};
    }
  };

  return {
    stores,

    /**
     * Drops a form's entry in the FSS form-configuration cache, so the collector reads the form
     * again (FSS keeps an entry for 4 hours and has no invalidation): a form the app just bound
     * to another automation is routed to it at once.
     */
    async dropFormCache(hostname, path) {
      await db.send(new DeleteCommand({ TableName: tables.cache, Key: { form_coordinates: `${hostname}${path}` } }));
    },

    async formCache(hostname, path) {
      const { Item } = await db.send(new GetCommand({ TableName: tables.cache, Key: { form_coordinates: `${hostname}${path}` } }));
      return Item || null;
    },

    /** A data table for lookup steps (`table:{name}`: {key, rows}). */
    async seedTable(name, table) {
      await stores.kv.put(`table:${name}`, table);
    },

    /**
     * An app-style automation with a fixed id (the one the demo claim form names), so the form
     * runs it without being bound again. A draft until activated through the API.
     */
    async seedAutomation(record) {
      const existing = await stores.kv.get(`automation:${record.id}`);
      if (existing) return { created: false, record: existing };
      await stores.kv.put(`automation:${record.id}`, record);
      return { created: true, record };
    },

    runtime() {
      return createWorkflowRuntime({ kv: stores.kv, secrets: stores.secrets });
    },

    /** Deletes submissions (and their runs, review links and uploaded files), e.g. a smoke test's. */
    async deleteSubmissions(ids) {
      const runs = await scan(tables.runs);
      const wanted = new Set(ids.map((id) => `RUN#${id}`));
      const runIds = new Set();
      let deleted = 0;
      for (const item of runs.filter((i) => wanted.has(i.pk))) {
        const value = parse(item);
        if (item.sk === 'RUN') runIds.add(value.id);
        for (const file of value.attachments || []) {
          if (file.s3Key && env.ATTACHMENTS_BUCKET) {
            // eslint-disable-next-line no-await-in-loop
            await clients.s3.send(new DeleteObjectCommand({ Bucket: env.ATTACHMENTS_BUCKET, Key: file.s3Key }));
          }
        }
        // eslint-disable-next-line no-await-in-loop
        await db.send(new DeleteCommand({ TableName: tables.runs, Key: { pk: item.pk, sk: item.sk } }));
        deleted += 1;
      }
      for (const item of runs.filter((i) => i.pk.startsWith('RESUME#') && runIds.has(parse(i).runId))) {
        // eslint-disable-next-line no-await-in-loop
        await db.send(new DeleteCommand({ TableName: tables.runs, Key: { pk: item.pk, sk: item.sk } }));
        deleted += 1;
      }
      return deleted;
    },

    /** Deletes automations (all their items) and generation drafts, e.g. a smoke test's. */
    async deleteAutomations(ids, { generations = [] } = {}) {
      let deleted = 0;
      for (const id of ids) {
        // eslint-disable-next-line no-await-in-loop
        for (const item of await query(tables.automations, `AUTOMATION#${id}`)) {
          // eslint-disable-next-line no-await-in-loop
          await db.send(new DeleteCommand({ TableName: tables.automations, Key: { pk: item.pk, sk: item.sk } }));
          deleted += 1;
        }
      }
      for (const id of generations) {
        // eslint-disable-next-line no-await-in-loop
        await stores.kv.delete(`generation:${id}`);
        deleted += 1;
      }
      return deleted;
    },

    /**
     * What belongs to the site: its automations (all versions), their submissions, runs and
     * review links, generation and refinement drafts, its connections, credentials (their
     * secrets are scheduled for deletion, recoverable for 7 days) and data tables, its FSS cache
     * entries and the files the collector stored for its forms.
     * @param {Object} [options]
     * @param {boolean} [options.dryRun] - Only count (default)
     * @returns {Promise<Object<string, number>>} counts by kind
     */
    async cleanup({ dryRun = true } = {}) {
      const counts = {};
      const count = (name) => { counts[name] = (counts[name] || 0) + 1; };
      const del = async (TableName, item, name) => {
        count(name);
        if (!dryRun) await db.send(new DeleteCommand({ TableName, Key: { pk: item.pk, sk: item.sk } }));
      };

      const automations = (await stores.kv.list('automation:')).map((a) => a.id);
      for (const id of automations) {
        // eslint-disable-next-line no-await-in-loop
        for (const item of await query(tables.automations, `AUTOMATION#${id}`)) {
          // eslint-disable-next-line no-await-in-loop
          await del(tables.automations, item, 'automation items');
        }
      }
      for (const item of await scan(tables.automations)) {
        if (/^(GENERATION|REFINEMENT)#/.test(item.pk)) {
          // eslint-disable-next-line no-await-in-loop
          await del(tables.automations, item, 'generation and refinement drafts');
        }
      }

      const runs = await scan(tables.runs);
      const ids = new Set(automations);
      const ours = new Set();
      runs.filter((item) => item.pk.startsWith('RUN#')).forEach((item) => {
        const value = parse(item);
        if (ids.has(value.automationId) || siteHost.test(value.site?.hostname || '')) ours.add(item.pk);
      });
      const runIds = new Set([...ours].map((pk) => pk.slice('RUN#'.length)));
      for (const item of runs) {
        const link = item.pk.startsWith('RESUME#') && runIds.has(parse(item).runId);
        if (ours.has(item.pk) || link) {
          // eslint-disable-next-line no-await-in-loop
          await del(tables.runs, item, link ? 'review links' : 'submission and run items');
        }
      }
      if (!runs.some((item) => item.pk.startsWith('RUN#') && !ours.has(item.pk))) {
        const counter = runs.find((item) => item.pk.startsWith('COUNTER#'));
        if (counter) await del(tables.runs, counter, 'run counter');
      }

      for (const item of await query(tables.connections, `SITE#${site}`)) {
        if (item.sk.startsWith('SECRET#')) {
          count('credentials (secret deletion scheduled)');
          // eslint-disable-next-line no-await-in-loop
          if (!dryRun) await stores.secrets.delete(item.sk.slice('SECRET#'.length));
        } else {
          // eslint-disable-next-line no-await-in-loop
          await del(tables.connections, item, item.sk.startsWith('TABLE#') ? 'data tables' : 'connections');
        }
      }

      const [org, name] = site.split('/');
      const cached = await scan(tables.cache, {
        FilterExpression: 'contains(form_coordinates, :host)', ExpressionAttributeValues: { ':host': `--${name}--${org}.aem.` },
      });
      for (const item of cached) {
        count('FSS cache entries');
        // eslint-disable-next-line no-await-in-loop
        if (!dryRun) await db.send(new DeleteCommand({ TableName: tables.cache, Key: { form_coordinates: item.form_coordinates } }));
      }

      if (env.ATTACHMENTS_BUCKET) {
        let ContinuationToken;
        do {
          // eslint-disable-next-line no-await-in-loop
          const page = await clients.s3.send(new ListObjectsV2Command({ Bucket: env.ATTACHMENTS_BUCKET, Prefix: 'uploads/', ContinuationToken }));
          for (const { Key } of page.Contents || []) {
            if (siteHost.test(Key.split('/')[1] || '')) {
              count('uploaded files');
              // eslint-disable-next-line no-await-in-loop
              if (!dryRun) await clients.s3.send(new DeleteObjectCommand({ Bucket: env.ATTACHMENTS_BUCKET, Key }));
            }
          }
          ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (ContinuationToken);
      }
      return counts;
    },
  };
}
