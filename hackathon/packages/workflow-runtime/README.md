# @forms-workflow/runtime

Runs `forms-workflow/v1` definitions (the workflows the Form Automations app creates) for form
submissions. The same code runs on a laptop (the hackathon demo) and in AWS (the workflow Lambda,
`hackathon/aws/forms-workflow-service`).

## What's in it

| Module | What it does |
|---|---|
| `runtime.js` | `createWorkflowRuntime()`: processes one submission. Starts the automation's active workflow, or continues the run a review link belongs to. Idempotent on `submissionId`. Status updates, resume links, runs. |
| `interpreter.js` | Runs the steps (`update_status`, `decision`, `lookup`, `ai_assess`, `agent`, `call_action`, `human_review`). Side effects go through injected `deps`. |
| `agent.js` | Agent steps: an LLM tool-use loop over MCP tools and REST actions. |
| `steps.js` | `ai_assess` (LLM, or labeled rules when there's none) and `lookup` (JSON data tables). |
| `tools.js` | Calls MCP tools and REST actions with the connection's stored credential; `permissionsOf`/`toolScope`, the per-automation tool scope. |
| `rest.js`, `mcp-client.js`, `llm.js` | REST connectors (actions, auth, cURL import), the MCP client (Streamable HTTP), LLM APIs (OpenAI Chat, Anthropic Messages, Bedrock Converse). |
| `definition.js`, `migrate.js`, `diff.js`, `expressions.js` | Definition schema and validation, migration of older definitions, step-level diffs, `{{ templates }}` and conditions. |
| `engine-adapter.js` | The gateway's engine adapter on the runtime: Activate writes the definition into the store the runtime reads (decision D1). |
| `store.js`, `file-store.js`, `secrets.js`, `stores.js` | Local stores: records in memory or in a folder, credentials encrypted with a master key. |
| `aws/` | AWS stores: records in DynamoDB, attachments in S3, credentials in Secrets Manager. Needs the AWS SDK (`npm install` here). |
| `url-check.js`, `util.js`, `own.js`, `crypto-box.js` | Outbound URL checks (no private addresses), helpers. |

The core modules use only Web APIs and Node built-ins. The laptop demo imports them by path, so
`npm start` in `hackathon/` needs nothing installed. Only `aws/` needs the AWS SDK.

## Using it

```js
import { createWorkflowRuntime, createLlm, SubmissionRejected } from '@forms-workflow/runtime';
import { createAwsStores, withSecretEnv } from '@forms-workflow/runtime/aws';

const env = await withSecretEnv(process.env, secretsManagerClient); // LLM_API_KEY_SECRET_ID → LLM_API_KEY
const { kv, secrets, blobs } = createAwsStores(env);
const runtime = createWorkflowRuntime({
  kv, secrets, llm: createLlm(env),
  attachmentUrl: (a) => (a.s3Key ? blobs.url(null, { s3Key: a.s3Key }) : a.url),
});

try {
  const { outcome, runId, status } = await runtime.submit({
    submissionId,          // unique per submission: the SNS message id
    automationId,          // fd:submit.workflow.automationId, for new submissions
    data,                  // form data; a review form adds the hidden field resumeToken
    attachments,           // [{field, name, contentType, size, s3Key | url}]
    formPath,
  });
  // outcome: started | resumed | duplicate (a redelivery: nothing ran twice)
} catch (e) {
  if (e instanceof SubmissionRejected) { /* permanent: unknown or paused automation, bad link. Don't retry. */ }
  else throw e;            // transient: let the queue retry
}
```

## Records

All in one key/value store (one DynamoDB table in AWS, partition key `pk` = record type, sort
key `sk` = id), in the shapes the gateway uses, so the workflow API and the app read them as is.

| Key | What | Kept |
|---|---|---|
| `workflow:{automationId}` | Activated definitions: `definition`, `version`, earlier `definitions`, `active` | Always |
| `submission:{id}` | Status, public message, history, audit of tool calls, form data (never the resume token) | `RECORD_TTL_DAYS` (30) |
| `exec:{submissionId}` | Idempotency: created once, with a conditional put | `RECORD_TTL_DAYS` |
| `run:{runId}` | The run: steps (trace), variables, waiting state, lease | `RECORD_TTL_DAYS` |
| `resume:{sha256(token)}` | Review links: hashed, single use, expiry (7 days max) | Until a day after expiry |
| `connection:{id}`, `secret:{id}` | Connections and credential metadata (values in Secrets Manager) | Always |
| `counter:runs` | Run numbers (claim numbers in the demo) | Always |

## Delivery guarantees

- **At most once per submission.** `exec:{submissionId}` is created with a conditional put before
  anything runs. A redelivered message finds it and runs nothing (`outcome: 'duplicate'`).
- **A run that stopped mid-way isn't run again.** A run that stopped mid-way (the function timed out
  or crashed) is past its lease (`leaseSeconds`, 15 minutes) on the next delivery. It's marked
  failed and the submitter sees "Our team will contact you". Steps may have had side effects, so
  repeating them isn't safe. Set the queue's visibility timeout above the longest run, so a slow run
  isn't redelivered while it's still going.
- **Review links work once.** The link is claimed atomically (`usedAt`). A second submission with
  the same token is refused (410) and so is an expired one.
- Tool calls carry idempotency keys (`{submissionId}:{stepId}`) for APIs that drop duplicates.

## Tests

```bash
npm install                    # the AWS SDK, from registry.npmjs.org
npm test                       # node:test: AWS stores against in-memory fakes of the clients,
                               # the runtime on them (duplicates, resume, expiry, interrupted runs),
                               # tool scope, the engine adapter
```

`hackathon/test/runtime.test.js` (`npm test` in `hackathon/`) runs the demo's claims workflow
through the runtime on the file stores: the Acme fraud agent's MCP tool calls, the review link sent
to the mock Slack, the adjuster's submission with `resumeToken`, approval, redeliveries.

No test calls AWS. The DynamoDB, S3 and Secrets Manager fakes (`test/fake-aws.js`) implement the
commands the stores send, with DynamoDB's condition semantics.
