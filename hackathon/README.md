# From Submit to Done: agentic workflows for AEM Forms (hackathon)

An EDS form submission starts an external workflow that runs agents (including the customer's own)
and human-in-the-loop steps that are themselves AEM forms. Business users set it up in the
**Form Automations** app in Experience Workspace by describing the workflow in plain language.

Demo use case: Raj sets up the automation for the "Report a car claim" form (Act 1). Maya submits a
claim with photos (Act 2). The workflow assesses the damage, looks up the policy and calls the
customer-owned **Acme Fraud Check** agent over MCP. Claims under $2,000 with low risk are
auto-approved; otherwise Ana, an adjuster, gets a Slack message with a link to a prefilled AEM
review form. Her decision resumes the workflow and Maya's tracker moves to **Approved** (Act 3).

Everything runs locally with mock data. No secrets are committed; `.env` is generated locally.
Nothing is presented as AI unless an LLM actually ran: see [AI labeling](#ai-labeling).

## What's real and what's mocked

| Part | Where | Status |
|---|---|---|
| `workflow` submit action, status tracker, resume forms | `../blocks/form/workflow.js` | Real (form block code) |
| Form Automations app (EW fullscreen app) | `../tools/form-automations.html`, `../tools/form-automations/` | Real UI. Local mode tested; Experience Workspace mode (DA App SDK, IMS token, DA admin API) not run |
| Workflow gateway: submissions, status, resume, attachments, signed delivery | `gateway/` | Real, local stand-in for the Forms Submission Service |
| Config API: automations, agents, connections, secrets, generation, refinement, validation, test runs, runs | `gateway/admin.js` | Real; local dev-token auth. IMS validation written but unverified |
| Secret store (write-only, AES-256-GCM at rest, masked) | `gateway/secrets.js` | Real; master key from env instead of a secrets manager |
| Workflow definitions and generic interpreter | `workflow/`, `engine/` | Real |
| Local workflow engine (management API, webhooks, test runs, run history) | `engine/` | Real, stand-in for Workfront Fusion |
| Workfront Fusion engine adapter | `gateway/engines/fusion.js` | **Stub**: documents the Fusion API v3 mapping and its gaps |
| Text to workflow: rule-based template | `gateway/generator/claim-triage.js` | Real, deterministic, labeled "no AI" |
| Workflow diagram, editor, run overlay | `../tools/form-automations/views/diagram.js`, `workflow-editor.js`, `step-editor.js`, `runs.js` | Real, dependency-free (DOM + SVG) |
| Refine with a follow-up instruction | `gateway/generator/refine.js` (rules), `gateway/generator/llm.js` (LLM) | Rule-based refiner is real and deterministic, labeled "no AI"; it handles thresholds, the review channel, the Salesforce case and customer emails |
| Text to workflow and "Assess" steps with an LLM | `gateway/generator/llm.js`, `engine/steps.js`, `lib/llm.js` | Real code for any OpenAI-compatible endpoint, **off by default**; tested against a fake endpoint only |
| Damage assessment without an LLM | `engine/steps.js` | Rule-based estimator (keywords in the description, photos not analyzed), labeled "no AI" |
| Agent registry, MCP discovery and calls, test panel | `gateway/agents.js`, `lib/mcp-client.js` | Real (MCP Streamable HTTP, JSON responses) |
| Acme Fraud Check | `agents/acme-fraud-check/` | Mock MCP/HTTP server, deterministic (demo claim: `low_risk`, 0.91), no AI |
| Slack, email, Salesforce | `mocks/` | Mock apps. The Slack and Salesforce connectors call real API shapes (incoming webhook, REST sObject create); email uses a simple HTTP API |
| Policy lookup | `demo/data/policies.json` | Mock data table |
| Claim PDF | — | Not built; the generator says so when asked |

## Run the demo

Requires Node 22+. The services have no dependencies. The browser test needs `npm install` in the
repository root (Playwright).

```bash
cd hackathon
npm start    # creates or updates .env, starts everything, seeds the demo connections
```

`npm start` prints the links, including one that signs you into the app:

| URL | Who | What |
|---|---|---|
| `http://localhost:3001/tools/form-automations.html#token=…` | Raj | Form Automations app (local mode) |
| http://localhost:3001/hackathon/demo/claim.html | Maya | Claim form |
| http://localhost:8792/ | Ana | Mock Slack, email inbox and Salesforce cases |
| http://localhost:8790/ | everyone | Local engine executions |

If an older `npm start` is still running, stop it first (Ctrl+C); the ports are the same.

**Act 1: Raj builds the automation** (Form Automations app)

1. **Connections**: Slack, Email and Salesforce show *Connected* by "Acme admin", credentials
   masked. The LLM card says whether a provider is configured.
2. **Agents → Ready to register → Acme Fraud Check → Use**. Paste the API key
   (`ACME_FRAUD_API_KEY` in `hackathon/.env`), **Register agent**. The app discovers the MCP tool
   `check_claim_fraud`. **Test** with the sample request: `low_risk`, confidence 0.91.
3. **Automations → New automation → Report a car claim → Use the demo description → Generate
   workflow**. With no LLM configured, the badge says **Generated by rules (no AI)** and every
   sentence shows what was understood; the PDF part is flagged as unsupported. The workflow is
   shown as a diagram: the assessment step says **rules (no AI)**, the decision branches are
   labeled *Auto-approve* / *Needs adjuster*. To tweak it:
   - click a step to edit it in the side panel (threshold, agent, connection, message text,
     review form), move it up or down, or delete it; **+** on an arrow adds a step there;
   - type a follow-up such as *Auto-approve under $1,500 instead* and **Refine**: the card lists
     what changed (2000 → 1500) and the changed steps are marked in the diagram (**Undo this
     change** reverts it);
   - every edit is validated as `forms-workflow/v1` (for example, moving the assessment below the
     decision that uses its estimate is flagged on the steps that break); Save is disabled until
     it's valid.

   Check the field mapping, **Save draft and continue**.
4. **Check**: agents, connections and fields are all ✓. **Test** runs the workflow once in the engine
   with sample data and photos; the diagram lights up step by step and stops at *Adjuster review*,
   waiting (messages are marked [TEST]).
5. **Activate**: the workflow goes live in the engine and the claim form's
   `fd:submit.workflow.automationId` is set to the new automation. Toast: "Form now submits to
   workflow".

**Act 2: Maya submits.** Policy `P-88231`, "The rear bumper is dented and the tail light is
cracked", the photos from `demo/photos/`. The tracker shows Received → Automated review → In review.

**Act 3: Ana reviews.** In the mock Slack, *Claim #1043 needs review: $3,400, low risk* → **Review
claim**. The review form is prefilled, including **Assessment made by: Rule-based estimator (no
AI)**. Approve $3,150. Maya's tracker flips to **Approved** ("We'll pay $2,650 after your $500
deductible"); the mock inbox shows her email and the Salesforce case. **Runs** in the app shows the
run on the workflow diagram: the path taken in green (*Needs adjuster* → *Approve*), skipped
branches dashed, and each step's state. Click a step for its inputs, outputs and duration (the
decision lists each check with the actual value; the review shows how long Ana took). Open the run
while it's in progress to watch it update live. The step log and every agent and connection call
are listed below the diagram.

Without Act 1, the claim form uses the pre-configured automation `auto_claims_fnol`
(`config/automations.json`), which runs the same workflow (`workflows/claims-triage.json`).
Auto-approve path: policy `P-10442` and "a stone chipped the windshield" ($450). Other mock
policies: `P-66666` (fraud watchlist), `P-30017` (lapsed). `npm run reset` clears all local state
(submissions, secrets, registered agents, app-created automations, form bindings).

## Tests

```bash
npm test               # unit tests (node:test)
npm run smoke          # HTTP end to end: pre-configured path, and the app flow over the admin API
npm run smoke:browser  # Chromium end to end: Act 1 in the app, Act 2 and Act 3 through the form block
npm run lint           # repository ESLint rules (Node environment, see .eslintrc.cjs)
```

The smoke tests start their own services on ports +10000 with a temporary data folder, and never
call an LLM. Form block tests live in `../test/unit/workflow.test.js`.

## Architecture

```mermaid
flowchart LR
  subgraph Site["EDS site (local: scripts/static-server.js)"]
    F[Form block<br/>workflow submit]
    APP[Form Automations app<br/>tools/form-automations]
  end
  subgraph GW["Gateway (stand-in for FSS + config API)"]
    RT[Runtime API<br/>submit, status, resume]
    ADM[Admin API]
    SEC[(Secret store<br/>AES-GCM)]
    BR[Agent and connection broker]
  end
  ENG[Engine<br/>local now, Fusion later]
  AG[Customer agents<br/>MCP / HTTP]
  APPS[Slack, email, Salesforce]
  LLM[(Optional LLM)]
  F -->|submit, poll status| RT
  APP -->|IMS or dev token| ADM
  APP -->|bind automation| Site
  ADM --> SEC
  ADM -->|engine adapter| ENG
  ADM -.-> LLM
  RT -->|signed CloudEvent| ENG
  ENG -->|engine key: status, resume links| RT
  ENG -->|engine key: invoke, actions| BR
  ENG -.-> LLM
  BR --> SEC
  BR --> AG
  BR --> APPS
```

Secrets stay in the gateway. The engine gets only the per-automation webhook secret and engine key
it needs to verify events and call back; it reaches agents and apps through the gateway's broker
routes, which inject the stored credentials. The browser never receives a stored secret: the API
returns masked values and secret ids only.

### Workflow definitions

App-created automations and the pre-configured one are `forms-workflow/v1` JSON definitions
(`workflow/definition.js`), run by the generic interpreter (`engine/interpreter.js`):

| Step | Does |
|---|---|
| `update_status` | Sets the submission's status and public message (and outputs) |
| `ai_assess` | Runs a task with the LLM provider; without one, the task's rule-based fallback (labeled) |
| `lookup` | Reads a row from a data table (mock `policies`) |
| `agent` | Calls a registered agent with the agent task contract |
| `decision` | `when` condition → `then` / `else` steps; records the reasons a condition failed |
| `human_review` | Creates a prefilled resume link, notifies a reviewer, waits; continues with `on[<decision>]`, then the steps after it |
| `notify` | Sends a message through a connection (Slack, email) |
| `create_record` | Creates a record through a connection (Salesforce) |

Values use a small expression language (`lib/expressions.js`): `{{ steps.damage.output.estimate | usd }}`,
`{{ review.data.approvedAmount | default: steps.damage.output.estimate }}`. No `eval`; roots and
filters are fixed. Conditions are JSON (`{"all": [{"path", "op", "value", "reason"}]}`), so they can
be validated, generated and explained.

### Text to workflow

`POST /admin/automations/generate` returns a definition, the field mapping (inside `inputs`), the
requirements and `generatedBy`:

- **Rule-based template** (default; no AI): keyword rules for the "Claim triage" template. It
  reports, per sentence, what it understood, what isn't supported (PDF, SMS, Teams) and what it
  didn't understand. Agents are matched by name; an unregistered agent becomes a placeholder and a
  missing requirement.
- **LLM** (when configured): the model gets the schema, the registered agents and connections, the
  form's fields and an example; its output is validated and its references checked. Invalid output
  is rejected; in automatic mode the template is used instead and the UI says why.

`generatedBy` is set by the gateway from its stored generation, never by the client, and edits
after generation are marked.

Editing and refining (the review screen of the wizard, or **Edit workflow** on an automation):

- `POST /admin/automations/validate {definition, form}` returns `errors: [{message, stepId}]` and
  the requirements. Besides the schema, it checks that a step only uses outputs of steps that run
  before it, which catches reorders that would break a run.
- `POST /admin/automations/refine {definition, instruction, form, generator}` applies a follow-up
  instruction to the current definition (so manual edits are kept) and returns the new definition,
  `changes` (per step: added, removed, moved, changed settings with before/after; see
  `workflow/diff.js`) and `refinedBy`: **Rule-based refiner (no AI)**, or the LLM when configured,
  with the rules as a labeled fallback. Saving with `refinementIds` records the refinements on the
  automation; like `generatedBy`, their labels come from the gateway.
- The definition is the single source of truth: the diagram and side panel only read it, every
  edit produces a new definition (with undo), and saving validates it again on the server.

### AI labeling

- The app header shows "No LLM: rule-based, no AI" or the configured model.
- Generated workflows carry **Generated by rules (no AI)** or **Generated by AI** (model and host).
- Refinements carry **Refined by rules (no AI)** or **Refined by AI**.
- In the diagram, an assessment step says **rules (no AI)** unless an LLM is configured (then
  `AI: <model>`); in a run it shows what actually ran.
- Each run step records what it ran on: `Rule-based estimator (no AI)`, `AI: <model> via <host>`,
  `Agent …`, `Mock data table …`. The review form shows it as "Assessment made by".
- The claim tracker's step is "Automated review", which is true either way.

### Agents, connections and secrets

- **Agents** (`/admin/agents`): MCP (Streamable HTTP) or HTTP, auth by Bearer token or a custom
  header. Registering stores the key in the secret store; discovery lists MCP tools; the test panel
  sends an agent task request and checks the response against the contract. Engines call
  `POST /agents/{id}/invoke` with the engine key; the gateway checks the automation may use that
  agent, injects the key and records the call (decision, confidence, contract warnings) on the
  submission.
- **Connections** (`/admin/connections`): typed (Slack incoming webhook, HTTP email API,
  Salesforce), shared by all automations, connected by an admin. Engines call
  `POST /connections/{id}/actions/{notify|create_record}`. Test runs prefix messages with [TEST].
- **Secrets** (`/admin/secrets`): write-only (`PUT …/credential {value}`), AES-256-GCM with
  `SECRETS_MASTER_KEY`, bound to their record id, listed with a masked value and owner. Automation
  webhook secrets, engine keys and engine webhook URLs live here too.

### Engine adapter

`gateway/engines/index.js` defines the interface: `createWorkflow`, `updateWorkflow`, `activate`,
`deactivate`, `testRun`, `listRuns`, `getRun`. `ENGINE_TYPE` selects the adapter:

- `local` (default): `engine/`, over its management API (`/api/workflows/{id}`, `/api/runs`).
  Workflow secrets are encrypted at rest with `ENGINE_MASTER_KEY`.
- `fusion`: a stub. See [Connecting Workfront Fusion](#connecting-workfront-fusion).

### Binding an automation to a form

Activating writes only `fd:submit.workflow.automationId` (and `actionName: workflow`) into the form
definition. The app does it with the user's credentials:

- **Local**: the dev server's `/dev-content/source/{path}` (a subset of the DA admin API), which
  stores the change in `.data/content/` as an override of the committed fixture.
- **Experience Workspace** (not run): `GET https://admin.da.live/source/{org}/{site}/{path}.json`,
  set the property, `POST` it back as multipart `data` with the IMS token, then preview and publish
  (`https://admin.hlx.page/preview|live/{org}/{site}/main/{path}`). This assumes the form definition
  is a JSON file in DA. Universal Editor forms keep `fd:submit` in AEM instead, so binding them
  means writing the property through AEM (for example the UE/Sling API) rather than DA.

## Gateway API

All routes are under `/adobe/forms/af`, mirroring the FSS layout.

| Method | Path | Caller | Purpose |
|---|---|---|---|
| POST | `/submit/{base64(formPath)}?automationId=…` | Browser | New submission (multipart or JSON); files stored, sent as expiring signed URLs |
| POST | `/submit/{base64(formPath)}?resume={token}` | Browser | Resumed submission; single-use token, released again if delivery fails |
| GET | `/submissions/{id}/status?token=…` | Browser | `{status, publicMessage, history, updatedAt}` |
| GET | `/submissions/{id}/attachments/{attachmentId}?expires=…&sig=…` | Signed URL | Attachment download |
| GET | `/resume/{token}` | Browser | `{submissionId, data, expiresAt}`; 404 unknown, 410 used or expired |
| PATCH | `/submissions/{id}` | Engine | `{status?, publicMessage?, outputs?, executionRef?}` |
| POST | `/resume-links` | Engine | `{submissionId, formUrl, prefill, expiresIn?}` → `{token, url, expiresAt}` |
| POST | `/agents/{agentId}/invoke` | Engine | Agent task request → response |
| POST | `/connections/{id}/actions/{action}` | Engine | `{submissionId, …}`; `notify` or `create_record` |
| * | `/admin/…` | App | Config API, see `gateway/admin.js` |

Engine calls use `Authorization: Bearer <engine key>` of the automation that owns the submission.
Admin calls use the dev token locally or an IMS token in Experience Workspace.

### Event contract

CloudEvents 1.0, structured mode, `application/json`. Types `com.adobe.forms.submission.created`
and `com.adobe.forms.submission.resumed` (`correlation.resumeOf` = the original submission). Test
runs add `"test": true` to `data`.

```json
{
  "specversion": "1.0",
  "type": "com.adobe.forms.submission.created",
  "source": "urn:adobe:forms:acme/insurance/hackathon/demo/forms/claim",
  "id": "evt_…",
  "subject": "sub_…",
  "datacontenttype": "application/json",
  "dataschema": "https://forms.adobe.com/schemas/submission/v1",
  "data": {
    "submissionId": "sub_…",
    "automationId": "auto_…",
    "form": { "id": "hackathon/demo/forms/claim", "locale": "en" },
    "data": { "policyNumber": "P-88231", "photos": [{ "attachmentId": "att_…", "name": "bumper-1.svg", "url": "…" }] },
    "attachments": [{ "id": "att_…", "field": "photos", "name": "bumper-1.svg", "contentType": "image/svg+xml",
      "size": 860, "url": "…?expires=…&sig=…", "expiresAt": "…" }],
    "correlation": { "resumeOf": null, "parentSubmissionId": null, "executionRef": null },
    "links": { "self": "…/submissions/sub_…", "status": "…/submissions/sub_…/status?token=…" }
  }
}
```

Headers ([Standard Webhooks](https://www.standardwebhooks.com)): `webhook-id` (stable across
retries), `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256(id.timestamp.body)>`,
`Idempotency-Key: <submissionId>`. At-least-once delivery: 5xx, 408, 429 and network errors are
retried with back-off; other 4xx fail fast. Redirects aren't followed.

### Agent task contract

- request `{task, instructions, submission: {id, form, data, attachments[]}, context}`
- response `{decision, confidence, summary, fields, nextAction: continue|needs_human|request_more_info|reject, audit}`

## Configuration

`.env` (from `.env.example`; `npm start` or `npm run init` generates secrets and adds new keys to an
existing file). Main settings: `SECRETS_MASTER_KEY`, `ENGINE_MASTER_KEY` (32-byte base64 keys),
`ADMIN_DEV_TOKEN`, `ENGINE_TYPE`, `ENGINE_ADMIN_KEY`, `LLM_*` (optional), mock app tokens, ports.
`GATEWAY_ALLOW_LOCAL_TARGETS=true` allows `http://` and localhost targets for local development;
without it, every outgoing target must be HTTPS and not a private address (checked by name, not DNS).
Services listen on `127.0.0.1` unless `BIND_HOST` is set.

`config/automations.json` holds the pre-configured automation, with `env:` references only; the
gateway refuses literal secrets in it. Its `workflow` names the definition file the local engine
runs, so the app can show it as a (read-only) diagram.

## Connecting Workfront Fusion

The adapter (`gateway/engines/fusion.js`) is a stub because the sandbox isn't provisioned. From the
published Fusion API v3 (experimental, `https://fusion.adobe.io/api/v3`):

| Adapter method | Fusion API v3 | Status |
|---|---|---|
| auth | OAuth Server-to-Server token (`ims/token/v3`), headers `x-api-key`, `x-gw-region`, `x-organization-id` | Documented |
| `createWorkflow` | `POST /hooks/{id}/clone` for a new custom webhook, then `POST /scenarios/{templateId}/clone` with a hook replacement | Documented, untested |
| `updateWorkflow` | No update endpoint; re-clone and `DELETE /scenarios/{id}` | Workaround |
| `activate` / `deactivate` | Not in the API | Manual in Fusion, or via the Adobe Fusion connector (unverified) |
| `testRun` | Not in the API | Post the signed sample event to the hook while the scenario runs |
| `listRuns` / `getRun` | `GET /logs?scenarioId=…`, `GET /logs/{executionId}/details` | Documented, untested |

The API can't create a scenario from a blueprint (`POST /scenarios/validate` only validates), so a
`forms-workflow/v1` definition can't be uploaded as is. What's needed:

1. A provisioned Fusion sandbox and an OAuth Server-to-Server credential with access to a team.
2. A template scenario per workflow template (claim triage first), built by hand: custom webhook
   with **JSON pass-through** and **Get request headers**, signature check, then HTTP modules calling
   the gateway with the engine key (`PATCH /submissions/{id}`, `POST /agents/{id}/invoke`,
   `POST /connections/{id}/actions/{action}`, `POST /resume-links`). Parameters (threshold, agent
   id, connection ids, review form URL) come from a data store keyed by automationId, or from the
   event. Fusion has no "wait for form": route `submission.resumed` (same webhook, router on `type`)
   and look up the claim by `correlation.resumeOf`.
3. Check whether Fusion's `sha256()` accepts a base64-decoded HMAC key; if not, verify signatures in a
   small proxy in front of Fusion.
4. Implement the adapter with the calls above, set `ENGINE_TYPE=fusion`, and expose the gateway on
   public HTTPS (`GATEWAY_PUBLIC_URL`) so Fusion can call back and download attachments.
5. For the run diagram, `getRun` has to return trace entries keyed by the definition's step ids
   (`{stepId, status, branch, input, output, durationMs}`), for example by naming each Fusion module
   after its step id and mapping the execution log details. Until then, runs show the automation's
   definition without the step states.

## Using a real LLM provider

1. Pick a provider approved for this data (e.g. an Adobe-approved Azure OpenAI deployment).
2. Set on the gateway and the engine (`.env`): `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`; for
   Azure also `LLM_API_KEY_HEADER=api-key` and `LLM_QUERY=api-version=…`. `LLM_VISION=true` sends
   PNG, JPEG, WebP and GIF photos (not the SVG samples) to the model.
3. Restart. The app header, the generator and every assessment step then show the model; the
   template stays as the fallback.

Still to do with a real provider: prompt tuning and evaluation against sample prompts, and checking
the generated workflows a model produces for other forms (the template only covers claim triage).

## Production mapping

| Hackathon | Production |
|---|---|
| Gateway runtime routes | FSS collector + `workflow` validator in `aem-forms-shared`'s `aem-forms-submissionconfig-reader` (reads `fd:submit` from the published form instead of trusting `?automationId`) |
| In-process delivery with retries | SNS → SQS FIFO workflow queue (filter on `submit-route`), workflow consumer Lambda, DLQ |
| `MemoryStore` / `FileStore` | Submission Store and Automation Config Store |
| Secret store with `SECRETS_MASTER_KEY` | Secrets manager / KMS |
| Admin API with dev token | Config API with IMS auth and org/site permissions |
| Local engine | Workfront Fusion (or another engine) behind the adapter |

## Limitations

- Single-process store; `update()` is atomic only in memory.
- No captcha, rate limiting or per-tenant caps; CORS allows any origin by default.
- Only the `full` payload mode; no attachment URL re-issue endpoint, no DLQ replay.
- Resume tokens are random, stored hashed, not tied to the user.
- The SSRF check is name-based and doesn't resolve DNS.
- Admin auth is a single dev token locally; IMS validation (`gateway/auth.js`) is unverified, needs
  `ADMIN_ALLOWED_EMAIL_DOMAINS`, and there are no per-user permissions.
- One generator template (claim triage). The step language has no loops or parallel branches.
- The Experience Workspace mode of the app (SDK handshake, DA list/source calls) hasn't been run.
- Workflow submit is for adaptive (JSON) forms; document-based forms aren't supported.
