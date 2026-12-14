/*
 * Workfront Fusion engine adapter: STUB. The Fusion sandbox isn't provisioned, so nothing here
 * has been run. It records how each adapter method maps to the Fusion API v3
 * (https://developer.adobe.com/workfront-fusion-apis/, OpenAPI in AdobeDocs/workfront-fusion-apis,
 * "experimental"), as read from the published spec in December 2026.
 *
 * Auth (documented): OAuth Server-to-Server token from https://ims-na1.adobelogin.com/ims/token/v3
 * (client_credentials), then on every call: Authorization: Bearer <token>, x-api-key: <client id>,
 * x-gw-region: <region, e.g. or2>, x-organization-id: <numeric Fusion org id>.
 * Base URL in the spec: https://fusion.adobe.io/api/v3.
 *
 * Method mapping:
 *  createWorkflow  POST /scenarios/{templateScenarioId}/clone with
 *                  {name, teamId, folderId, replacements: [{kind: "hook", sourceId, targetId}]}
 *                  after POST /hooks/{templateHookId}/clone for a fresh custom webhook;
 *                  GET /hooks/{id} returns `udid`, the last segment of the webhook URL.
 *                  UNVERIFIED: the API has no "create scenario from blueprint" endpoint
 *                  (POST /scenarios/validate only validates), so a forms-workflow/v1 definition
 *                  can't be uploaded. Options: one hand-built template scenario per template
 *                  (claim triage, ...) that reads its parameters from the event or a data store,
 *                  or a generic "interpreter" scenario. Both need the sandbox to prove out.
 *  updateWorkflow  UNVERIFIED: no update endpoint; re-clone and delete the old scenario
 *                  (DELETE /scenarios/{id}).
 *  activate /      NOT AVAILABLE in API v3 (scenario start/stop isn't listed). Manual in the
 *  deactivate      Fusion UI for now, or via the "Adobe Fusion" connector if it exposes it.
 *  testRun         NOT AVAILABLE as an API. Workaround: POST the signed sample event to the
 *                  hook URL while the scenario is active or in "Run once" mode.
 *  listRuns        GET /logs?scenarioId={id}&limit=… (documented).
 *  getRun          GET /logs/{executionId} and /logs/{executionId}/details (documented).
 *
 * Webhook verification inside the scenario: enable "JSON pass-through" and "Get request headers"
 * on the custom webhook, then compare HMAC-SHA256(base64-decoded key, `${id}.${timestamp}.${body}`)
 * with the webhook-signature header. UNVERIFIED whether Fusion's sha256() accepts a binary key.
 */
import { HttpError } from '../http.js';

const notAvailable = (what) => async () => {
  throw new HttpError(501, 'engine_not_available', `Workfront Fusion adapter: ${what}`);
};

export function createFusionAdapter(env) {
  const configured = Boolean(env.FUSION_CLIENT_ID && env.FUSION_ORG_ID && env.FUSION_TEMPLATE_SCENARIO_ID);
  return {
    info: {
      type: 'fusion',
      label: 'Workfront Fusion',
      available: false,
      verified: false,
      notes: [
        configured ? 'Configured, but the adapter is a stub until the sandbox is provisioned.' : 'Not configured: the Fusion sandbox is not provisioned.',
        'Fusion API v3 can clone scenarios and hooks and read execution logs.',
        'It has no endpoints to create a scenario from a blueprint, start or stop a scenario, or run one once.',
      ],
    },
    createWorkflow: notAvailable('creating scenarios needs a template scenario to clone (not provisioned)'),
    updateWorkflow: notAvailable('updating means re-cloning the template scenario (not provisioned)'),
    activate: notAvailable('starting scenarios is not in the Fusion API v3'),
    deactivate: notAvailable('stopping scenarios is not in the Fusion API v3'),
    deleteWorkflow: notAvailable('DELETE /api/v3/scenarios/{id} (not wired up yet)'),
    testRun: notAvailable('there is no run-once API; post a signed sample event to the hook instead'),
    listRuns: notAvailable('GET /api/v3/logs?scenarioId=… (not wired up yet)'),
    getRun: notAvailable('GET /api/v3/logs/{executionId}/details (not wired up yet)'),
  };
}
