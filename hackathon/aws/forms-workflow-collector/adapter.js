/*
 * The collector's adapter for the project's own deployment (helix-deploy --adapter-file): its
 * Lambda handler serves a Function URL like the Forms Fastly service, then runs the collector.
 * Copied into the collector checkout by scripts/build.mjs, next to fss-edge.js and function-url.js.
 *
 * Environment: FORMS_SOURCE_LOCATION_CACHE (the FSS cache table), WORKFLOW_FORM_HOSTS (a regular
 * expression: the form hosts served, e.g. this site's aem.page and aem.live hosts).
 */
// eslint-disable-next-line import/no-unresolved
import { adapter } from '@adobe/helix-universal';
// eslint-disable-next-line import/no-unresolved
import { DeleteItemCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
// eslint-disable-next-line import/no-unresolved
import { createEdge } from './fss-edge.js';
import { createFunctionUrlHandler } from './function-url.js';

const dynamodb = new DynamoDBClient({});
const hosts = new RegExp(process.env.WORKFLOW_FORM_HOSTS || '^$');

export const main = adapter.openwhisk;

export const lambda = createFunctionUrlHandler({
  createEdge,
  inner: adapter.lambda.raw,
  dropFormCache: (hostname, path) => dynamodb.send(new DeleteItemCommand({
    TableName: process.env.FORMS_SOURCE_LOCATION_CACHE,
    Key: { form_coordinates: { S: `${hostname}${path}` } },
  })),
  allowHost: (hostname) => hosts.test(hostname),
  origins: [/^https:\/\/da\.live$/, /^https:\/\/[a-z0-9-]+\.aem\.(page|live)$/],
  // eslint-disable-next-line no-console
  log: (message) => console.log(`[forms-workflow-collector] ${message}`),
});
