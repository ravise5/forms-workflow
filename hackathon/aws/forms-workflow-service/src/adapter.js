/*
 * The Lambda entry (helix-deploy adapterFile): helix-universal's adapter without its secrets
 * plugin. That plugin first reads the shared package secret /helix-deploy/vega/all, which this
 * function's role may not read; main() loads its own settings (/helix-deploy/vega/{name}) with
 * @adobe/helix-shared-secrets.
 */
import { adapter } from '@adobe/helix-universal';

export const main = adapter.openwhisk;
export const lambda = adapter.lambda.raw;
