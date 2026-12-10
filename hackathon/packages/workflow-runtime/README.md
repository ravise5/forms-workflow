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
| `aws/` | AWS stores for the Forms dev account's resources: records in three DynamoDB tables, attachments in S3, one Secrets Manager secret per connection. Needs the AWS SDK (`npm install` here). |
| `url-check.js`, `util.js`, `own.js`, `crypto-box.js` | Outbound URL checks (no private addresses), helpers. |

The core modules use only Web APIs and Node built-ins. The laptop demo imports them by path, so
`npm start` in `hackathon/` needs nothing installed. Only `aws/` needs the AWS SDK.

## Using it

```js
import { createWorkflowRuntime, createLlm, SubmissionRejected } from '@forms-workflow/runtime';
import { createAwsStores } from '@forms-workflow/runtime/aws';

// LLM settings: context.env, from /helix-deploy/vega/{function} (helix-shared-secrets)
const { kv, secrets, blobs } = createAwsStores(env, { site: 'ravise5/forms-workflow' });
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
  // duplicate with pending: the first delivery may still be running: retry later
} catch (e) {
  if (e instanceof SubmissionRejected) { /* permanent: unknown or paused automation, bad link. Don't retry. */ }
  else throw e;            // transient: let the queue retry
}
```

## Records

Record keys (`type:id`) are the gateway's, so the workflow API and the app read them as is. The
memory and file stores keep them in one map; the DynamoDB store (`aws/dynamodb.js`) maps them to the
three tables in the Forms dev account:

| Key | Table | `pk` | `sk` | Notes |
|---|---|---|---|---|
| `automation:{id}` | `forms-workflow-automations` | `AUTOMATION#{id}` | `META` | `gsi1`: `SITE#{org}/{site}`, `AUTOMATION#{id}` (listing) |
| `workflow:{id}` | `forms-workflow-automations` | `AUTOMATION#{id}` | `ACTIVE` | the current definition, its version, `active` |
| `workflow-version:{id}/{n}` | `forms-workflow-automations` | `AUTOMATION#{id}` | `VERSION#{n}` | each version's definition (runs show the one they ran) |
| `generation:{id}`, `refinement:{id}` | `forms-workflow-automations` | `GENERATION#{id}`, `REFINEMENT#{id}` | same as pk prefix | the app's drafts |
| `submission:{id}` | `forms-workflow-runs` | `RUN#{submissionId}` | `SUBMISSION` | status, history, audit, form data (never the resume token); TTL |
| `exec:{id}` | `forms-workflow-runs` | `RUN#{submissionId}` | `EXEC` | the claim: `claimed` (with a short lease), then `executing`; TTL |
| `run:{id}` | `forms-workflow-runs` | `RUN#{submissionId}` | `RUN` | the run (id = the submission that started it); `gsi1`: `AUTOMATION#{id}`, `{startedAt}`; TTL |
| `resume:{sha256(token)}` | `forms-workflow-runs` | `RESUME#{hash}` | `RESUME` | review links: single use, expiry; TTL a day after expiry |
| `counter:runs` | `forms-workflow-runs` | `COUNTER#runs` | `COUNTER` | run numbers, a number attribute incremented atomically |
| `connection:{id}`, `secret:{id}`, `table:{name}` | `forms-workflow-connections` | `SITE#{org}/{site}` | `CONNECTION#{id}`, `SECRET#{id}`, `TABLE#{name}` | per site; credential values are in Secrets Manager |

Each item holds the record as JSON (`json`), a `version` for optimistic updates, `type`, and
`expiresAt` (epoch seconds, `RECORD_TTL_DAYS`, default 30) on records with form data. Credentials
are one secret per connection: `/helix-deploy/vega/forms-workflow/connections/{org}/{site}/{connectionId}`.

## Delivery guarantees

- **Steps run at most once per submission.** Before anything runs, the submission is claimed
  (`exec:{id}`, a conditional put). A redelivery of a submission whose run started executing runs
  nothing (`outcome: 'duplicate'`).
- **A failure before any step ran is retried.** A claim that never reached `executing` (a store
  error, a throttled call) is taken over by the next delivery once its lease (`claimSeconds`,
  default `leaseSeconds`) is over, so the queue's retry does the work and a slow first invocation
  is never overtaken. A review's link and its waiting run stay reserved for that review submission
  meanwhile, also past the link's expiry. A submission accepted before its automation was paused
  still runs on retry.
- **A run that stopped mid-way isn't run again.** A run still `running` past its lease
  (`leaseSeconds`, at least the function's timeout) is marked failed, and the submitter sees "Our
  team will contact you"; its steps may have had side effects. For an interrupted review, that's
  the original submission (the reviewer's own fails too unless it's final). A redelivery inside the
  lease is `pending`: the consumer retries it later.
- **Review links work once.** Everything that can refuse a review (unknown, used or expired link,
  a run that isn't waiting) is checked before anything is stored. The link is then claimed
  atomically and the run moves from `waiting` to `running` with a conditional update, so two
  reviews can't both continue it; a review refused after it was stored shows `REJECTED` with the
  reason. A retried review refused later (e.g. its workflow was deleted meanwhile) gives back the
  run and the link, so another review can continue the run.
- **Runs fit a DynamoDB item.** Above 350 KB, long strings in step traces (tool results, HTTP
  bodies), then in step outputs, are cut and the run is marked `trimmed`. Form data isn't cut.
- **Credentials apply at once.** The Secrets Manager store reads a credential's metadata on every
  use and its value when it changed, so a rotation or deletion in the workflow API reaches the
  runtime on the next call. Deleting a credential keeps the connection's secret while a newer
  credential of that connection still uses it.
- Tool calls carry idempotency keys (`{submissionId}:{stepId}`) for APIs that drop duplicates.

## Tests

```bash
npm install                    # the AWS SDK, from registry.npmjs.org
npm test                       # node:test: the DynamoDB key layout, conditional writes, atomic
                               # counters, listing, S3, Secrets Manager (naming, rotation, restore),
                               # all against in-memory fakes of the clients; the runtime on them:
                               # concurrent duplicates, resume and single-use links, expiry,
                               # retries after transient failures, interrupted runs, trimmed runs
```

`hackathon/test/runtime.test.js` (`npm test` in `hackathon/`) runs the demo's claims workflow
through the runtime on the file stores: the Acme fraud agent's MCP tool calls, the review link sent
to the mock Slack, the adjuster's submission with `resumeToken`, approval, redeliveries.

No test calls AWS. The DynamoDB, S3 and Secrets Manager fakes (`test/fake-aws.js`) implement the
commands the stores send, with DynamoDB's condition semantics.
