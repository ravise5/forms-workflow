# From Submit to Done: agentic workflows for AEM Forms (hackathon)

An EDS form submission starts an external workflow that runs agents (including the customer's own)
and human-in-the-loop steps that are themselves AEM forms. Business users set it up in the
**Form Automations** app in Experience Workspace by describing the workflow in plain language.

Demo use case: Raj sets up the automation for the "Report a car claim" form (Act 1). Maya submits a
claim with photos (Act 2). The workflow assesses the damage, looks up the policy and runs an
**agent step**: an LLM that uses the tools of the customer's **Acme Fraud Check** MCP server.
Claims under $2,000 with low risk are auto-approved; otherwise Ana, an adjuster, gets a Slack
message with a link to a prefilled AEM review form. Her decision resumes the workflow and Maya's
tracker moves to **Approved** (Act 3). Third-party services are added as MCP connections (HubSpot in
the demo), and agent steps use their tools. APIs with no MCP server (the insurer's core system,
"Acme Policy Admin") are added as **custom REST connectors**: you define the actions, and
`call_action` steps run them without AI.

Everything runs locally with mock data. No secrets are committed; `.env` is generated locally.
Nothing is presented as AI unless an LLM actually ran: see [AI labeling](#ai-labeling).

**Contents**: [Ways to run](#ways-to-run) · [Overview: architecture, decisions, AWS status](#overview-architecture-decisions-and-aws-status) · [Features](#features) · [Changelog](#changelog) · [Getting started](#getting-started) · [Demo walkthrough](#demo-walkthrough) · [Run in the cloud](#run-in-the-cloud) · [Run in Experience Workspace](#run-in-experience-workspace) · [Authoring workflow forms in DA](#authoring-workflow-forms-in-da) · [Test the full flow locally](#test-the-full-flow-locally) · [Local end-to-end with Verdaccio](#local-end-to-end-with-verdaccio-per-create-submission-processor) · [Troubleshooting](#troubleshooting) · [Enabling a real LLM](#enabling-a-real-llm) · [Architecture](#architecture) · [Target architecture (proposal)](#target-architecture-the-workflow-engine-at-scale-proposal) · [Reference](#reference) · [Connecting Workfront Fusion](#connecting-workfront-fusion) · [Production mapping](#production-mapping) · [Limitations](#limitations)

**Quick start**: `cd hackathon && npm start` (Node 22+), open the printed app link and follow the
[Demo walkthrough](#demo-walkthrough). On the Forms dev account: `npm run local:aws -- --seed` and
[Test the full flow locally](#test-the-full-flow-locally).

> **Keeping this README current.** Every change on this branch updates this file in the same commit: the
> feature under [Features](#features) (what it does, code, real or mocked, how to try it), the steps to
> run it, and an entry in the [Changelog](#changelog).

## Ways to run

The same form block, app and workflow definitions run in three setups. Every step of the demo
works in all three; the third is the target, all in AWS.

| | 1. Laptop demo | 2. Local + dev AWS | 3. Target: all in AWS |
|---|---|---|---|
| **Start** | `npm start` | `npm run local:aws` ([walkthrough](#test-the-full-flow-locally)) | Deployed in the Forms dev account ([Run in the cloud](#run-in-the-cloud), [status](#aws-deployment-status)) |
| **Needs** | Node 22+ | Node 22+, KLAM credentials for the Forms dev account, a patched collector checkout | The FSS team's release with `workflow`, the IAM roles, the deploys |
| **Form submit** | Form block → gateway `:8787` | Form block in **FSS mode** → local edge `:3100` → collector `:3106` → dev SNS → dev SQS | Form block → `forms.adobe.com` (Fastly) → the FSS collector Lambda (`workflow` submit type, files to S3) → SNS `form-submission.fifo` → the workflow queue |
| **Runs the workflow** | Engine `:8790`, notified by a signed webhook | `forms-workflow-service` (the Lambda's code, dev server `:3101`), **polling** the queue | `forms-workflow-service` Lambda, SQS event source mapping |
| **App backend, tracker, review prefill** | Gateway `:8787` | `forms-workflow-api` (the Lambda's code, `:3103`) | `forms-workflow-api` Lambda, Function URL |
| **Definitions, runs, review links** | JSON files in `.data/` | Dev DynamoDB (three tables) | Same |
| **Photos** | `.data/blobs/` | Dev S3 bucket | Same |
| **Connection credentials** | `.data/`, encrypted with `SECRETS_MASTER_KEY` | Dev Secrets Manager, one secret per connection | Same |
| **LLM** | Bedrock, with the key in `.env` (rules without one) | Bedrock, with the key in the dev service and API secrets | Same |
| **Mock apps, Acme Fraud Check** | `:8792`, `:8791` | `:3104`, `:3105` | [Demo services Lambdas](#aws-demo-services-mocks-and-acme-fraud-check) |
| **Forms** | `localhost:3001/hackathon/demo/…`, or the DA forms after `?workflow-env=gateway` | The DA forms on aem.page after `?workflow-env=local` ([the form JSON inline](#authoring-workflow-forms-in-da)) | The same DA forms on aem.page and aem.live, no switch |
| **App** | `localhost:3001`, or Experience Workspace `?ref=local` | Experience Workspace `?ref=local` or `localhost:3107`, pointed at `:3103` | Experience Workspace, pointed at the API Lambda |
| **Checked by** | `npm run smoke`, `smoke:browser`, `smoke:ew` | `npm run smoke:local-aws` | `npm run smoke:cloud` |

### 1. Laptop demo: `npm start`

Everything on the laptop, no AWS account. The gateway stands in for FSS and the API, and the engine
for the runtime Lambda. What runs where: [Today](#today-what-runs-where). Steps:
[Getting started](#getting-started) and [Demo walkthrough](#demo-walkthrough).

```mermaid
flowchart LR
  subgraph Browser
    APP[Form Automations app]
    FORM[Demo or DA forms<br/>gateway mode]
  end
  subgraph Laptop["Laptop: npm start"]
    GW[Gateway :8787<br/>intake, status, resume,<br/>admin API, credential broker]
    ENG[Engine :8790]
    MOCKS[Mock apps :8792<br/>Acme Fraud Check :8791]
    DATA[(.data/ files)]
  end
  FORM -->|submit, status, resume| GW
  APP -->|admin API| GW
  GW -->|signed CloudEvent| ENG
  ENG -->|tool calls| GW
  GW -->|credentials injected| MOCKS
  GW --> DATA
  ENG --> DATA
  ENG -.->|LLM, optional| BR[Amazon Bedrock]
```

### 2. Local + dev AWS: `npm run local:aws`

The real FSS path and the two Lambdas' code, running on the laptop against the **Forms dev
account** (ap-south-1). Use it to test the whole flow in a browser before anything is deployed.

```mermaid
flowchart LR
  subgraph Browser["Browser (Chrome)"]
    APP[Form Automations app<br/>EW ?ref=local or :3107]
    FORM[DA claim and review forms<br/>on aem.page, FSS mode]
  end
  subgraph Laptop["Laptop: npm run local:aws"]
    EDGE[Local edge :3100<br/>stand-in for Fastly]
    COLL[FSS collector :3106<br/>garage-week branch + patch]
    SVC[forms-workflow-service :3101<br/>+ polling loop]
    API[forms-workflow-api :3103]
    MOCKS[Mock apps :3104<br/>Acme Fraud Check :3105]
  end
  subgraph AWS["Forms dev account, ap-south-1"]
    SNS[(SNS form-submission.fifo)]
    Q[(SQS form-submission-workflow.fifo)]
    DDB[(DynamoDB: workflow tables<br/>+ FSS form cache)]
    S3[(S3 attachments)]
    SM[(Secrets Manager)]
    BR[Amazon Bedrock]
  end
  FORM -->|"POST submit/{base64 path}"| EDGE --> COLL
  COLL -->|publish| SNS
  SNS -->|submit-route = workflow| Q
  COLL --> S3
  COLL --> DDB
  SVC -->|receive, long poll| Q
  SVC --> DDB
  SVC --> S3
  SVC --> SM
  SVC -->|LLM| BR
  SVC -->|tools| MOCKS
  FORM -->|status, review prefill| API
  APP -->|admin API| API
  API --> DDB
  API --> SM
  APP -->|Activate: fd:submit| DA[(DA content)]
```

| Piece | Where | What it does here |
|---|---|---|
| Form block, **FSS mode** | Browser: the DA forms on `agentic-forms--forms-workflow--ravise5.aem.page` | Switched once per browser with `?workflow-env=local` (kept in localStorage; the pages carry no endpoints). Posts like any FSS form to `:3100`; the tracker reads the API `:3103` ([details](#form-block-workflow-submit-status-tracker-resume)) |
| Local edge `:3100` | Laptop, in process | Stands in for the Forms Fastly service with the `workflow` change: decodes the base64 path, takes the host from `x-adobe-form-hostname` (else Referer), answers CORS and Private Network Access preflights for da.live, `*.aem.page`, `*.aem.live` and localhost, exposes `x-message-id`. It also drops the form's FSS cache entry, so a form Activate just bound is read again (FSS caches it for 4 hours) |
| Collector `:3106` | Laptop, its dev server | `aem-forms-collector`, garage-week branch plus the attachments patch, with the shared library `1.7.0-workflow.2`. Reads the form (adaptive form or DA sheet) on a cache miss, stores files in S3, publishes to SNS |
| Workflow service `:3101` | Laptop, the consumer template's dev server | The runtime Lambda's code. A loop posts `{"source":"aws.events"}` continuously (one message per call, 10-second long poll, back-off on errors) in place of the event source mapping |
| Workflow API `:3103` | Laptop, in process | The API Lambda's code: the app's admin API (IMS sign-in, or the dev token), status and review prefill. Test runs go to `:3101` over HTTP instead of a Lambda invocation |
| Mock apps `:3104`, Acme Fraud Check `:3105` | Laptop | What the workflow's tools call. Localhost targets are allowed on these dev servers only |
| SNS, SQS and DLQ, DynamoDB (three workflow tables, the FSS form cache), S3, Secrets Manager | Forms dev account | The existing dev resources ([list](#aws-deployment-status)). Nothing is created, except one secret per connection you add |
| LLM | Amazon Bedrock | The key from `/helix-deploy/vega/forms-workflow-service` and `/helix-deploy/vega/forms-workflow-api` |
| App | da.live `?ref=local` (`localhost:3000`), or `localhost:3107` | **Platform ▾ › Gateway** points it at `:3103` |

**How the laptop reaches AWS.** Each local service uses the AWS SDK's default credential chain:
the KLAM session in `~/.aws/credentials`, region ap-south-1. Every call goes out from the laptop:
SNS publish, SQS receive and delete, DynamoDB, S3 (uploads and presigned links), Secrets Manager,
Bedrock. AWS can't call the laptop, so nothing is pushed to it: the workflow service polls the
queue, where the deployed Lambda would be triggered by it. The browser reaches the laptop through
localhost, so Chrome asks once whether aem.page may access devices on your local network. The SDK
reads credentials when a service starts: restart `local:aws` after renewing KLAM.

**What Verdaccio is for.** The collector and the workflow service depend on
`@aemformssubmission/aem-forms-submissionconfig-reader` with the `workflow` submit type. That's our
patch, not yet released by the FSS team, and we can't publish to Artifactory. Verdaccio is a local
npm registry (`:4873`) that serves the patched build `1.7.0-workflow.2` to `npm install`. It's
**install-time only**: nothing calls it at run time, and `local:aws` starts it only when a package
is missing, then stops it. Once the FSS team publishes a build with `workflow`, pin that and
Verdaccio isn't needed ([details](#local-end-to-end-with-verdaccio-per-create-submission-processor)).

### 3. Target: all in AWS

The same code deployed: the form block posts to FSS (`forms.adobe.com`), the queue triggers the
runtime Lambda, and the app and tracker call the API Lambda through the same edge. Detailed
diagram, and how each laptop piece maps to AWS: [Target: AWS](#target-aws). **Deployed in the
Forms dev account**: [Run in the cloud](#run-in-the-cloud).

```mermaid
flowchart LR
  FORM[Form block] -->|submit, multipart| EDGE[forms.adobe.com<br/>Fastly]
  EDGE --> COLL[FSS collector Lambda<br/>workflow submit type] --> SNS[(SNS form-submission.fifo)] -->|submit-route = workflow| Q[(workflow queue)]
  Q -->|event source mapping| RT[forms-workflow-service Lambda]
  APP[App in Experience Workspace] -->|"/adobe/forms/af/workflow/*"| EDGE
  FORM -->|status, review prefill| EDGE
  EDGE -->|"/adobe/forms/af/workflow/*"| API[forms-workflow-api Lambda]
  RT --> STORES[(DynamoDB, S3, Secrets Manager)]
  API --> STORES
  RT --> BR[Amazon Bedrock]
  RT --> TOOLS[MCP servers, REST APIs, demo services Lambdas]
```

### Switching between the cloud and `local:aws`

The deployed workflow service (through its SQS event source mapping) and `local:aws` (through its
polling loop) both consume `form-submission-workflow.fifo`. **They must not run together**: each
would take some of the submissions, and resumes could land on the other side. So `local:aws`
refuses to start while the mapping is on. Mapping `6d711101-a881-4629-8279-5bd39a314d69`
(`aws lambda list-event-source-mappings --region ap-south-1 --function-name
vega--forms-workflow-service:0_1_0` lists it).

The demo's mock connections (`slack`, `email`, `salesforce`, `acme-fraud-check`) are shared too:
the site has one set in the dev tables. For the cloud they point at the demo services' Lambdas,
since a Lambda can't reach the laptop. `local:aws` works with those as well, but then Ana's inbox
is the cloud mocks page; `npm run aws:connections -- local` moves them to the laptop's mocks
(needed for `smoke:local-aws`, which reads the laptop's inbox). It changes only connections that
are on a mock, so a real Slack or Resend connection stays as it is.

**To `local:aws`**:

```bash
cd hackathon
# 1. switch the cloud consumer off; wait until this shows "Disabled"
aws lambda update-event-source-mapping --region ap-south-1 --no-enabled --uuid 6d711101-a881-4629-8279-5bd39a314d69
aws lambda get-event-source-mapping --region ap-south-1 --uuid 6d711101-a881-4629-8279-5bd39a314d69 --query State
# 2. start the laptop stack
npm run local:aws
# 3. optional, in another terminal while it runs: the mock connections on the laptop's mocks
npm run aws:connections -- local          # lists the changes
npm run aws:connections -- local --yes    # applies them
```

**Back to the cloud**:

```bash
# 1. Ctrl+C in the local:aws terminal
# 2. if you moved them: the mock connections on the cloud mocks (with the demo secret's credentials)
npm run aws:connections -- cloud --yes
# 3. switch the cloud consumer on
aws lambda update-event-source-mapping --region ap-south-1 --enabled --uuid 6d711101-a881-4629-8279-5bd39a314d69
```

Submissions made while neither consumer runs wait in the queue and are processed by the next one
(the queue sends a message to its dead-letter queue after 5 failed receives).

## Overview: architecture, decisions and AWS status

What this project is, how it runs today (everything on a laptop), where it's going (the authored
workflow runs in AWS after every form submit, through the Forms Submission Service, FSS), what was
decided and why, and what exists in AWS so far. Details of each feature are under
[Features](#features); what changed when is in the [Changelog](#changelog); the local services in
depth are under [Architecture](#architecture).

### Today: what runs where

| Piece | Code | Runs today | Kind |
|---|---|---|---|
| **Form Automations app** (Automations, wizard and diagram, Connections, Runs) | `tools/form-automations/` | Browser: localhost, or inside Experience Workspace (`?ref=local`) | Frontend |
| **Form block `workflow` submit action** (submit, status tracker, review form opened from its link) | `blocks/form/workflow.js`, `constant.js`, `form.js` | Browser, on the EDS site | Frontend |
| **Demo forms** (claim, review) | `hackathon/demo/forms/`, or DA documents (`npm run da:seed`) | localhost:3001, or aem.page | Content |
| **Gateway** (`:8787`), five jobs: submission intake and attachments; signed event delivery to the engine; status and resume API; admin API (automations, connections, credentials, generate, refine, validate, test runs, runs); credential broker for tool calls | `hackathon/gateway/` | Laptop (Node) | Backend |
| **Engine** (`:8790`): interpreter, agent loop, run state (runs waiting for a review included) | `hackathon/engine/` on `hackathon/packages/workflow-runtime/` | Laptop (Node, state in a JSON file) | Backend: the workflow runtime |
| Mock Slack, email, Salesforce, HubSpot, Acme Policy Admin; Acme Fraud Check MCP server | `hackathon/mocks/`, `hackathon/agents/` | Laptop | Demo-only backend |
| LLM | Amazon Bedrock (Claude Opus 5.5, Anthropic Messages API) | AWS (external) | External |

**Workflows are data.** A workflow (`forms-workflow/v1` JSON: steps, conditions, connection ids, no
secrets, no code) isn't deployed as code. One runtime runs every workflow; **Activate** stores the
definition where that runtime reads it.

### Target: AWS

```mermaid
flowchart LR
  subgraph Browser
    APP[Form Automations app<br/>tools/form-automations]
    FORM[EDS form block<br/>workflow action + tracker]
  end
  subgraph FSS["Forms Submission Service (existing)"]
    EDGE[forms.adobe.com<br/>Fastly] --> COLL[Collector Lambda<br/>workflow submit type in aem-forms-shared]
    COLL --> SNS[(SNS form-submission.fifo)]
    SNS -->|submit-route = spreadsheet, email, ...| OTHER[(other consumers' queues)]
  end
  subgraph NEW["New: forms-workflow"]
    SNS -->|submit-route = workflow| Q[(form-submission-workflow.fifo<br/>+ DLQ)]
    Q -->|SQS event source mapping| RT[forms-workflow-service Lambda<br/>runtime package]
    API[forms-workflow-api Lambda<br/>admin, status, resume links]
    DDB[(DynamoDB<br/>automations, runs, connections)]
    S3[(S3 attachments)]
    SM[(Secrets Manager<br/>connection credentials, settings)]
  end
  FORM -->|submit, actionName workflow| EDGE
  COLL -.files.-> S3
  RT --> DDB & S3 & SM
  RT -->|tools| EXT[MCP servers, REST APIs]
  RT -->|LLM| BR[Amazon Bedrock]
  APP -->|IMS| EDGE
  FORM -->|status, review prefill| EDGE
  EDGE -->|"/adobe/forms/af/workflow/*"| API
  API --> DDB & SM
  APP -->|fd:submit binding| DA[(DA content)]
```

- A form whose `fd:submit` action is `workflow` submits to FSS like any form, multipart with its
  files, to `https://forms.adobe.com/adobe/forms/af/submit/{base64 form path}`. The edge (Fastly)
  passes multipart bodies, lets the browser read `x-message-id` (the tracker's submission id) and
  routes `/adobe/forms/af/workflow/*` to the workflow API. The shared FSS collector, with
  `workflow` registered as a submit type in `aem-forms-shared` (its validator reads
  `fd:submit.workflow.automationId`), stores the files in S3 and publishes the submission to SNS
  `form-submission.fifo` with `submit-route` = `workflow`; that route delivers it to
  `form-submission-workflow.fifo`, and the queue triggers the **runtime Lambda** (`forms-workflow-service`, built on the FSS consumer
  template). It reads the automation's active definition from DynamoDB, runs the steps (agents call
  tools with credentials from Secrets Manager, and Bedrock), and stores the run, the status and any
  review links in DynamoDB.
- **Human review resumes by submission.** A `human_review` step stores the run as waiting and sends
  the reviewer a link to an AEM review form. That form's submission carries a hidden `resumeToken`
  and goes through FSS and the same queue like any other; the runtime claims the link (hashed,
  single use, with an expiry) and continues the run. No process waits for days, no webhook.
- The **workflow API Lambda** (`forms-workflow-api`) is the gateway's admin API (IMS sign-in) and
  public status and review-prefill routes, on the same stores, at
  `https://forms.adobe.com/adobe/forms/af/workflow/` through the edge's route. Activate writes the definition
  version to DynamoDB; Test runs the runtime.

| Today (laptop) | Target (AWS) |
|---|---|
| Gateway submission intake | The FSS edge (multipart, `x-message-id`) and collector (exists), with `workflow` registered as a submit type in `aem-forms-shared`; the collector stores the files in S3 (new) |
| Gateway → engine signed webhook | Gone: SNS → SQS → runtime Lambda reads the submission directly |
| Engine interpreter and run state | `forms-workflow-service` Lambda (runtime package), state in DynamoDB |
| Review wait and resume (`?resume=` on the gateway) | Run stored as waiting; the review form's submission carries `resumeToken` through FSS and the queue |
| Gateway admin API, generate and refine, status and resume API | `forms-workflow-api` Lambda behind `forms.adobe.com/adobe/forms/af/workflow/*` (IMS for admin; a status link for the tracker) |
| Gateway credential broker | Inside the runtime Lambda (`tools.js`): credentials from Secrets Manager, the automation's tool scope kept |
| Engine adapter `local` | Runtime engine adapter: Activate writes the definition version, Test runs the runtime, Runs read the runs table |
| Mocks (`:8792`) and the Acme Fraud Check MCP server (`:8791`) | Two demo Lambdas behind Function URLs ([demo services](#aws-demo-services-mocks-and-acme-fraud-check)): the API's `DEMO_MOCKS_URL`, and the connections' URLs |

### Decision log

| When | Decision | Why |
|---|---|---|
| 12-07 | Engine-neutral event contract (CloudEvents 1.0, Standard Webhooks signing) and agent task contract (`decision, confidence, summary, fields, nextAction`) | Works with any engine; agents are interchangeable |
| 12-07 | No n8n (licensing); Workfront Fusion not the engine | Fusion scenarios can't wait days for a review, need a separate licence and have a limited connector set |
| 12-08 | LLM: Amazon Bedrock, Claude Opus 5.5 via the Anthropic Messages API; failures fall back to rules, labeled "rules (no AI)" | Opus 5.5 isn't on Bedrock's OpenAI-compatible routes; nothing is called AI that wasn't |
| 12-08 | Workflow diagram with an editable review after Generate; Refine with follow-up instructions | User request |
| 12-08 | No A2A: agent steps are an LLM tool-use loop over **MCP connections**; deterministic steps stay | "Agent nodes that can access third-party MCPs"; A2A was overkill |
| 12-08 | Positioning: forms-native case flow (human steps are AEM forms; status and resume), not a general workflow engine | Honest comparison with n8n and Fusion |
| 12-09 | **Custom REST connectors** configured by hand (no AI generation), plus **Import from cURL** | "A custom connector, not a generator" |
| 12-09 | Services the description names but that aren't connected become **placeholder steps**, connected in place (MCP, REST connector or cURL) | User request |
| 12-09 | Slack, Email and Salesforce are **REST presets**; `notify` and `create_record` became `call_action` | Two connection kinds only: MCP server and REST API |
| 12-09 | Connections tab as a **catalog** (Option A) | User's choice of three mockups |
| 12-09 | Generate, Refine and Test show **real progress phases** with Cancel | User request |
| 12-10 | Experience Workspace site `ravise5/forms-workflow` (public); code on branch `agentic-forms`; app via `?ref=local` (Chrome won't let a public origin reach localhost); IMS client `darkalley` with an `adobe.com` allowlist | The user's site; public is fine for the hackathon |
| 12-10 | AWS target: one runtime Lambda from the FSS consumer template; workflows are data; review resumes via a submission with `resumeToken` | Fits the FSS consumer model; no long-running processes |
| 12-10 | D1 activated definitions in **DynamoDB**, via the workflow API | Published DA and aem.live content is public; definitions hold business rules (thresholds, prompts) |
| 12-10 | D2 **Forms dev account** only | Hackathon; no production |
| 12-10 | D3 **SQS event source mapping**, not the template's EventBridge one-minute poll | Near-instant tracker updates; the Handler gets a records path with partial batch failures |
| 12-10 | D4 **Bedrock API key in Secrets Manager** | Works now; IAM-role access to Bedrock can replace it later |
| 12-10 | D5 **real changes** to the FSS shared library, collector and edge routing, in dev | The `workflow` submit type must exist end to end |
| 12-10 | DLQ after **5** receives (other consumers use 10) | A failing run shouldn't repeat side effects 10 times |
| 12-10 | **One secret per connection**; service settings in `/helix-deploy/vega/{function}` loaded by `@adobe/helix-shared-secrets` | Least privilege, no read-modify-write races on a shared per-host secret; same convention as the collector |

### AWS deployment status

**Created in the Forms dev account** (ap-south-1), tagged `project=forms-workflow`, `env=dev`; no
existing resource was changed:

| Resource | Name | Settings |
|---|---|---|
| SQS FIFO | `form-submission-workflow.fifo` | Visibility 900 s, retention 4 days, max message 1 MB, SSE-SQS, redrive to the DLQ after 5 receives; only `form-submission.fifo` may send |
| SQS FIFO (DLQ) | `form-submission-workflow-dlq.fifo` | Retention 4 days, SSE-SQS |
| SNS subscription | `form-submission.fifo` → the workflow queue | `FilterPolicy {"submit-route":["workflow"]}`, raw message delivery off (SNS envelope, like the other consumers) |
| DynamoDB | `forms-workflow-automations` | On demand; `pk`, `sk` (strings); GSI `gsi1` (`gsi1pk`, `gsi1sk`, all attributes) |
| DynamoDB | `forms-workflow-runs` | On demand; `pk`, `sk`; GSI `gsi1`; TTL attribute `expiresAt` |
| DynamoDB | `forms-workflow-connections` | On demand; `pk`, `sk` |
| S3 | `forms-workflow-attachments-{account}-ap-south-1` | Private, owner-enforced, SSE-S3, objects expire after 7 days |
| Secrets Manager | `/helix-deploy/vega/forms-workflow-service` | The runtime Lambda's settings (LLM API, base URL, model, key; the test-run key) |
| Secrets Manager | `/helix-deploy/vega/forms-workflow-api` | The API Lambda's settings (signing secret, test-run key, IMS client and email domains, LLM) |
| IAM role + policy | `vega-service-role-forms-workflow-consumer` / `vega-service-policy-forms-workflow-consumer` | Trust: Lambda only. [Policy](aws/forms-workflow-service/iam/): its log group, the workflow queue, the three workflow tables, FSS cache read, `uploads/*` read, its settings secret, connection secrets read (2026-12-11) |
| IAM role + policy | `vega-service-role-forms-workflow-api` / `vega-service-policy-forms-workflow-api` | [Policy](aws/forms-workflow-api/iam/): its log group, the three tables, `attachments/*`, its settings secret, connection secrets read and write, invoking the workflow Lambda (2026-12-11) |
| IAM role + policy | `vega-service-role-forms-workflow-demo` / `vega-service-policy-forms-workflow-demo` | [Policy](aws/forms-workflow-demo-services/iam/): the two demo functions' log groups and the demo secret (2026-12-11) |
| Secrets Manager | `/helix-deploy/vega/forms-workflow-demo` | The demo services' mock credentials: six random values, not real credentials (2026-12-11) |
| Lambda + Function URL | `forms-workflow-demo-mocks` | Mock Slack, Email, Salesforce, HubSpot (MCP), Acme Policy Admin (REST) and the inbox page: https://jj7qpa7wplc55g6z3thczcnp3e0jfujv.lambda-url.ap-south-1.on.aws/ . Node 22, 256 MB, 10 s, reserved concurrency 1 (the inbox is in memory). URL auth `NONE`; each mock checks its credential (2026-12-11) |
| Lambda + Function URL | `forms-workflow-demo-acme-fraud` | The customer's Acme Fraud Check MCP server: https://yi2maasirmmby3xbtclyqbhabm0nvrin.lambda-url.ap-south-1.on.aws/mcp (Bearer), `/health`. Node 22, 256 MB, 10 s (2026-12-11) |
| CloudWatch Logs | `/aws/lambda/forms-workflow-demo-mocks`, `/aws/lambda/forms-workflow-demo-acme-fraud` | Retention 14 days (2026-12-11) |
| Lambda | `vega--forms-workflow-service`, alias `0_1_0` | The workflow runtime (helix-deploy). Node 22, 2048 MB, 600 s. Settings from `/helix-deploy/vega/forms-workflow-service` (2026-12-11) |
| SQS event source mapping | `form-submission-workflow.fifo` → `vega--forms-workflow-service:0_1_0` | Batch size 1, `ReportBatchItemFailures`, maximum concurrency 5. Created disabled; **enabled** after the connections moved to the cloud mocks (2026-12-11). Off while `local:aws` runs: [switching](#switching-between-the-cloud-and-localaws) |
| Lambda + Function URL | `vega--forms-workflow-api`, alias `0_1_0` | The workflow API: https://q3xhmo63bhbqk4jurr6gdgrmbu0ndqid.lambda-url.ap-south-1.on.aws/adobe/forms/af/ . Node 22, 1024 MB, 120 s; URL auth `NONE`, buffered; the API checks IMS sign-in for admin calls and answers CORS itself (2026-12-11). Version 3 adds `DEMO_MOCKS_URL` and `MOCK_CREDENTIALS_IN`; version 4 adds the origin `https://*.preview.da.live` to `CORS_ALLOWED_ORIGINS`, where Experience Workspace frames the app (2026-12-11); version 5 has the cURL import's `$'…'` quoting and values list; version 6 counts runs by outcome; version 7 deletes automations (2026-12-14) |
| Connections (data) | `slack`, `email`, `salesforce`, `acme-fraud-check` of `ravise5/forms-workflow` | On the demo services' Lambdas, with the demo secret's mock credentials (their secrets updated in place), by `npm run aws:connections -- cloud --yes`. Acme Fraud Check's tools rediscovered there. Other connections untouched (2026-12-11) |
| CloudWatch Logs | `/aws/lambda/vega--forms-workflow-service`, `-api` | Retention 14 days (2026-12-11) |

**DynamoDB key layout** (implemented by the runtime package's AWS store):

| Table | Record | `pk` | `sk` | `gsi1pk` / `gsi1sk` |
|---|---|---|---|---|
| automations | automation (app) | `AUTOMATION#{id}` | `META` | `SITE#{org}/{site}` / `AUTOMATION#{id}` |
| automations | active definition | `AUTOMATION#{id}` | `ACTIVE` | |
| automations | definition version | `AUTOMATION#{id}` | `VERSION#{n}` | |
| runs | submission, its claim, its run (a run's id is the submission that started it) | `RUN#{submissionId}` | `SUBMISSION`, `EXEC`, `RUN` | run: `AUTOMATION#{id}` / `{startedAt}` |
| runs | run numbers | `COUNTER#runs` | `COUNTER` | |
| runs | review link | `RESUME#{sha256(token)}` | `RESUME` | |
| automations | generated and refined drafts (app) | `GENERATION#{id}`, `REFINEMENT#{id}` | `GENERATION`, `REFINEMENT` | |
| connections | connection, credential metadata, data table | `SITE#{org}/{site}` | `CONNECTION#{id}`, `SECRET#{id}`, `TABLE#{name}` | |

Records with form data (submissions, runs, review links) expire through `expiresAt`.

**Secrets conventions**: the runtime and API Lambdas read their settings from
`/helix-deploy/vega/forms-workflow-service` and `/helix-deploy/vega/forms-workflow-api`
(`@adobe/helix-shared-secrets` loads them into `ctx.env`, like the collector's). Connection
credentials are **one secret per connection** at
`/helix-deploy/vega/forms-workflow/connections/{org}/{site}/{connectionId}`: the API Lambda writes
them, the runtime reads them, and IAM is scoped to that prefix.

The roles are defined in the repository (a trust policy and a permissions policy each, `ACCOUNT_ID`
placeholders); they use no shared policy, unlike the FSS roles' `vega-service-policy-basic`.

**Finding these resources in the AWS console**:
1. In KLAM, get credentials for the Forms dev account and choose **Go to AWS Console**.
2. Switch the region to **Asia Pacific (Mumbai) ap-south-1**.
3. Open **Resource Groups & Tag Editor › Tag Editor**:
   - regions: `ap-south-1`, plus **Global** for the IAM roles and policies;
   - resource types: **All supported resource types**;
   - tag key `project`, value `forms-workflow`;
   - **Search resources**.
4. That lists the roles and policies, secrets, functions, the event source mapping and the log
   groups. Function versions and aliases are found under each function (Lambda › Functions).
   The queue, tables and bucket of the earlier setup are tagged `project=forms-workflow` too.
   CloudWatch log groups are named `/aws/lambda/{function}`.

**helix-deploy notes**, for redeploys:
- It always adds an invoke permission for the shared FSS API Gateway on the alias, even with
  `--aws-create-routes false` (no route is created). Remove that statement after each deploy:
  `aws lambda remove-permission --function-name {function}:{alias} --statement-id {sid}`. The Sid
  is the statement whose principal is `apigateway.amazonaws.com`.
- The functions use `src/adapter.js`, helix-universal's adapter without its secrets plugin. That
  plugin reads the shared `/helix-deploy/vega/all` first, which our roles may not read; `main`
  loads the function's own secret.
- `--update-package` and `--aws-update-secrets` stay off: they would write
  `/helix-deploy/vega/all` and the function's secret.

**Deploying in phases, each approved before it runs** (decided 2026-12-11):
1. ~~IAM roles~~ (done).
2. ~~Demo services: secret `/helix-deploy/vega/forms-workflow-demo` with the mock credentials,
   functions `forms-workflow-demo-mocks` and `forms-workflow-demo-acme-fraud` with public Function
   URLs~~ (done).
3. ~~Runtime: `vega--forms-workflow-service` and its SQS event source mapping, and
   `vega--forms-workflow-api` with a Function URL. Deploys use the dev deploy bucket
   `helix-deploy-bucket-{account}`~~ (done; the event source mapping is disabled until phase 4).
4. ~~Data: the demo's connections pointed at the cloud mocks; the API redeployed with
   `DEMO_MOCKS_URL`; the event source mapping enabled~~ (done).
5. ~~A cloud end-to-end smoke test~~ (passed, runs #1058 and #1060 on the pushed code;
   `npm run smoke:cloud`), then the README's
   ~~"Run in the cloud"~~ ([done](#run-in-the-cloud)).

**Blockers:**
- New repositories for the runtime and API Lambdas.
- The FSS team's release of the shared library with the `workflow` submit type (patch handed
  over), a redeploy of the dev collector with it and the attachments change, and the edge changes
  (multipart, `x-message-id`, the `/adobe/forms/af/workflow/*` route).
- Short-lived AWS credentials (KLAM) expire every few hours.

**Remaining tasks, in order:**

1. ~~Runtime package review fixes: recoverable claims, atomic run numbers, bounded run size,
   credential cache; the Forms dev table layout.~~ Done.
2. ~~`forms-workflow-service`: the runtime Lambda from the consumer template (`WorkflowSubmitProcessor`,
   SQS records path with partial batch failures, `processSinglePost` for test runs).~~ Code done
   ([details](#aws-workflow-lambda-forms-workflow-service)); deploy pending.
3. ~~`forms-workflow-api`: the gateway's admin, status and review routes as a Lambda on the AWS
   stores, with a Function URL that streams Generate and Refine progress.~~ Code done
   ([details](#aws-workflow-api-forms-workflow-api)); its secret exists; deploy pending.
4. ~~FSS changes, as patches for the FSS team:~~ Prepared (kept outside this repository, since
   those repositories are private), on the FSS team's garage-week branches; their review and
   release are pending:
   - shared library: `workflow` type and validator, additive so it also applies to the latest
     garage build; DA sheet forms (`submit-action-workflow` tab, builder and row validation);
   - collector: workflow submissions' files go to S3 (`uploads/…`) and the message references them;
   - edge: `workflow` in the supported types, multipart submissions, `x-message-id` readable by the
     browser, and a `/adobe/forms/af/workflow/*` route to the API Lambda;
   - infrastructure definitions: queue, DLQ, SNS filter subscription, event source mapping, bucket,
     tables, roles.
5. ~~Demo services (mock apps, Acme Fraud Check MCP) as Lambda handlers with Function URLs: a Lambda
   can't reach the laptop.~~ Code done ([details](#aws-demo-services-mocks-and-acme-fraud-check));
   deploy pending (role, the `/helix-deploy/vega/forms-workflow-demo` secret, two functions).
6. Deploy (needs the approvals above):
   - runtime Lambda and event source mapping;
   - API Lambda;
   - the app and form block pointing at AWS (the form posts to FSS; the tracker and review form use the API).
7. End to end in dev:
   - DA claim form → FSS → runtime → agent and tools → review form → resume → Approved; done
     locally on 2026-12-10 in a browser with the full demo workflow (Bedrock, the Acme Fraud Check
     agent, Slack, Email, Salesforce), the collector, the workflow service and the API on the
     laptop, and the shared library from a local Verdaccio
     ([how](#test-the-full-flow-locally)); the deployed functions and the event source mapping
     remain;
   - confirmed in the downstream systems;
   - dashboards and alarms (failure rate, DLQ depth);
   - security review.

### Related work

Other garage-week teams built FSS consumers in the same dev account: a **webhook consumer** (posts
the submission JSON to a URL) and an **OpenAPI-based REST consumer** (calls one operation of a stored
spec, with credentials per form host). This project is the orchestration layer on top: agent steps,
branching, human review through AEM forms, status and resume. We don't depend on either. Our REST
connector stays compatible where it's cheap: basic credentials have the same shape
(`{username, password}`); an API key is one value (theirs: `{value}`); OAuth client credentials use
`clientId`/`clientSecret` (theirs: `client_id`/`client_secret`, plus `scope` and `token_auth`, which
our connector has as connector settings). Importing an operation from their stored spec isn't built.

## Features

Each area says what it does, where the code is, what's real and what's mocked, and how to try it.
Paths are relative to `hackathon/`; paths starting with `../` are relative to the repository root.

### Form block: workflow submit, status tracker, resume

**What it does**

- A form whose `fd:submit.actionName` is `workflow` (or a DA sheet form with a
  `submit-action-workflow` tab, below) hands its submission to a workflow. Files are uploaded with
  the submission. Other submit actions (spreadsheet, AEP, …) are unchanged; the workflow code is
  loaded only for workflow forms.
- **Where it submits, without page configuration**: like any Forms Submission Service form (FSS
  mode, below) to `https://forms.adobe.com/adobe/forms/af/submit/{base64(formPath)}`, with status
  and review prefill from the workflow API at `https://forms.adobe.com/adobe/forms/af/workflow/`.
  Pages carry no endpoints, so DA content is the same for local testing and production.
- **Switching a browser for local testing**: open a form page once with
  - `?workflow-env=local`: the FSS collector `:3100` and workflow API `:3103` of
    `npm run local:aws`;
  - `?workflow-env=gateway`: the laptop gateway `:8787` of `npm start` (gateway mode);
  - `?workflow-env=prod`: back to production.

  The choice is kept in this browser's localStorage, per site host, so review links opened later
  use it too. Only loopback URLs are accepted (a loopback `?workflow-collector=` or `?gateway=`
  changes a port), and a stored value that isn't loopback is ignored. While switched, the form
  shows a "Test mode" note naming the endpoint.
- Overrides, first match wins: `setWorkflowGatewayUrl()` (`constant.js`); loopback query
  parameters `?workflow-submit=`, `?workflow-collector=`, `?gateway=`; the browser switch; page
  metadata `workflow-submit`, `workflow-collector`, `workflow-gateway` (e.g. from a bulk metadata
  sheet; da:seed sets none). A page that names a gateway but no mode uses gateway mode: the laptop
  demo's pages (`hackathon/demo/*.html`) have `workflow-gateway` set to `:8787`.
- **Gateway mode**: `POST {gateway}/submit/{base64(formPath)}?automationId=…`, with the automation
  from `fd:submit.workflow.automationId`, answered with `{submissionId, statusUrl}`.
- On success (`{submissionId, statusUrl}`) the form is replaced by a status tracker: Received →
  Processing → In review → Completed (or Rejected). It polls `statusUrl` every 3 seconds until a
  final status, shows the workflow's public message, and marks skipped and failed steps.
  `fd:submit.workflow.statusLabels` (or a sheet's `workflow-labels` tab) renames steps; the claim
  form uses "Automated review" and "Approved".
- Resume mode: a page opened with `?resume=<token>` loads the prefill from
  `GET {gateway}/resume/{token}`, fills the form and submits it as a resumed submission. Forms with
  `"resumeOnly": true` (the review form) refuse to open without a token. Invalid, used and expired
  links are explained to the user.
- **DA sheet forms** (document-based), usually placed on a page whose form block only links the
  sheet: a sheet form whose submit row's `Action` isn't a SharePoint or Google spreadsheet may keep
  its submit configuration in its own workbook. The block then reads
  `{form}.json?sheet=submit-action-workflow&sheet=workflow-labels`. With a row in the first
  (`AutomationId`, or `ResumeOnly`), the form is a workflow form:
  - same submit modes, tracker and resume as above; `workflow-labels` (`Step | Label`) renames the
    tracker's steps;
  - it submits multipart with its files: `data` holds the fields, each file field as
    `[{name, size, mediaType}]`, and one part per file is named `/{field}/{fileName}` (the
    boilerplate's sheet submit sends JSON without files);
  - review links prefill its rows' values; in FSS mode it adds a hidden `resumeToken` row;
  - radio and checkbox groups are sent under their own name (the boilerplate names their inputs
    `{id}_{name}`), and a sheet radio group no longer crashes the block (`fd.properties` was
    assumed).

  Other sheet forms are unchanged, and only DA-configured ones cost the extra request. How to
  author them: [Authoring workflow forms in DA](#authoring-workflow-forms-in-da).
- **FSS mode** (the default): the form posts like any Forms Submission Service form, to
  `{collector}submit/{base64(formPath)}`, multipart with the files. FSS answers 201 with the
  submission id in `x-message-id`; the tracker polls `{api}submissions/{id}/status?site=` (the
  workflow API) and shows **Received** while the message is still on its way (404). A review form
  adds its token to the data as a hidden `resumeToken` field, so the review travels the same path
  as the claim.

**Code**: `../blocks/form/workflow.js`, `../blocks/form/form.js` (`setupForm`),
`../blocks/form/submit.js`, `../blocks/form/constant.js`, `../blocks/form/form.css`. Tests:
`../test/unit/workflow.test.js`.

**Real or mocked**: real form block code. In production the gateway is the Forms Submission
Service, whose `workflow` route doesn't exist yet; locally the hackathon gateway stands in (gateway
mode), or the FSS collector run on the laptop (FSS mode, `npm run local:aws`).

**Try it**: [Act 2 and Act 3](#demo-walkthrough); FSS mode:
[Test the full flow locally](#test-the-full-flow-locally). Opening
http://localhost:3001/hackathon/demo/review.html without a token shows "This form can only be
opened from a review link."

### Gateway and event contract

**What it does**

- Accepts submissions (multipart or JSON) for an automation that's allowed on the form. Files are
  stored (`.data/blobs/`) and passed on as expiring signed URLs, never inline.
- Delivers a CloudEvents 1.0 `com.adobe.forms.submission.created` event to the automation's
  engine webhook, signed with Standard Webhooks headers plus `Idempotency-Key: <submissionId>`,
  with retries and back-off.
- Serves the status the tracker polls; the engine updates it (`PATCH /submissions/{id}`) and
  creates single-use resume links for reviewers (`POST /resume-links`).
- Accepts the reviewer's resumed submission and delivers `com.adobe.forms.submission.resumed`
  with `correlation.resumeOf`.
- Brokers the engine's MCP tool calls and connection actions: checks that the automation's
  definition uses that connection and tool, injects the stored credential and records the call on
  the submission (shown in Runs as "Calls made through the gateway"). Engines never see
  credentials.
- Hosts the [admin API](#admin-api) used by the Form Automations app.
- Each automation maps to a webhook URL and a secret reference: app-created ones in the store, the
  pre-configured `auto_claims_fnol` in `config/automations.json` (only `env:` references).

**Code**: `gateway/handler.js` (runtime routes; Web APIs only, so it could run as an edge worker),
`gateway/server.js` (Node adapter), `gateway/admin.js`, `gateway/automations.js`,
`gateway/config.js`, `packages/workflow-runtime/src/store.js`, `packages/workflow-runtime/src/file-store.js`, `lib/webhooks.js`. Tests:
`test/gateway.test.js`, `test/webhooks.test.js`.

**Real or mocked**: real; a local stand-in for the Forms Submission Service workflow consumer and
its status and resume API, with a single-process file store.

**Try it**: during Act 2 the `npm start` output shows `[gateway] accepted created submission` and
`[gateway] delivered com.adobe.forms.submission.created`. `npm run smoke` calls every route over
HTTP. Contracts: [Gateway API](#gateway-api), [Event contract](#event-contract),
[Agent task contract](#agent-task-contract) (the agent step's result).

### Form Automations app

An Experience Workspace fullscreen app (DA App SDK) served from the site code. Opened directly, it
runs in **local mode** against the hackathon gateway and signs in with the dev token; framed in
Experience Workspace, it uses the SDK's IMS token and site, and lists and updates forms stored in DA
([details](#experience-workspace-mode); [how to run it](#run-in-experience-workspace)).

| Screen | What you can do |
|---|---|
| **Automations** (`#automations`) | List: form, status, generator, and runs by outcome with the success rate, e.g. *2 finished · 1 approved · 1 rejected (100% succeeded)*. An outcome is the workflow's `decision.outcome` output (else its final status); a rejection is an outcome, not a failure, so the rate counts runs that failed (`FAILED`, `DELIVERY_FAILED`) against those that finished. Waiting, running and failed runs are listed only when there are some. In **Runs**, `rejected` is a neutral badge, not red. Detail: the workflow as a read-only diagram (click a step for its settings), field mapping, requirements, recent runs; **Edit workflow**, **Pause** / **Activate**, **Continue setup** for drafts, **Delete…** ([Deleting an automation](#deleting-an-automation)). The pre-configured automation is read-only. |
| **New automation** (`#new`) | The wizard below. |
| **Connections** (`#connections`) | A catalog of everything automations can use, connected once by an admin ([details](#connections-catalog)). Tiles grouped **Needs attention** (errors, missing credentials, and services automations are waiting for), **Connected** and **Available** (presets and mock services not added yet), with search (names, tools and actions) and filter chips; each tile opens a **drawer** with Test, tools or actions, credentials, *Used by* and activity. One **Add connection** picker: suggested services, then **MCP server**, **REST API**, **REST preset…** or **Import from cURL**. Two kinds of connection: MCP servers and REST APIs. The tab shows how many need attention. |
| Header | **Platform chip**: `✦ AI: <model> · Local engine ▾` (or `No AI · rules`) on every tab; its popover shows the LLM provider and the engines, and opens **All secrets** (every secret the gateway holds, masked). |
| **Runs** (`#runs`) | Every submission, filterable by automation; a deleted automation's runs keep its name, marked *deleted*. Detail: the run on the workflow diagram ([below](#workflow-diagram-editor-refine-and-validation)), status history, delivery, step log, gateway calls, the related review submission, submitted data and outputs. Updates live. |

The **New automation** wizard has three steps: **Describe → Review → Test and activate**. Each
step has the same frame: **← Automations** and the title (the automation's name, ✎ to rename, its
status pill and "saved just now"), the stepper centered on its own row, the step, and a **sticky
bottom bar** with one status line on the left and the one primary action on the right. There's no
right rail: step settings open beside the diagram only while a step is selected.

1. **Describe** (one centered card):
   - **Which form?**: one row per form, its name and a *Sheet*, *Document* or *Form JSON* pill. The
     selected row adds its path, field count and what it submits to today ("Submits to “…”
     (active) today: activating this one replaces it."). Review forms aren't offered as triggers.
     Sheets that can't submit to a workflow (a SharePoint or Google submit, no `default` tab, no
     submit button) are one muted line, "1 more form can't submit to a workflow. **Why?**".
   - **What should happen after it's submitted?**: the description, **Try an example** links
     (*Claim triage (demo)*, *Confirm and record*, *Escalate large claims*), and one line when it
     names a service that isn't connected yet ("○ HubSpot and Acme Policy Admin aren't connected
     yet. You can connect them after generating.").
   - **Options**, closed, with a one-line summary ("AI, rules as fallback · reviews in Claim
     review"): the generator (Automatic: AI, rules as fallback · Rules only (no AI) · AI only) and
     **Reviewers decide in** (the review forms, or another page's URL).
   - The bar: "Pick a form and describe what should happen." and **Generate workflow**.
2. **Review**:
   - While generating, the [progress panel](#progress-while-generating-refining-and-testing) takes
     the step's place under the stepper (phases, bar, elapsed time, skeleton, **Cancel**, which
     returns to Describe with the text kept). The draft is saved as soon as it's generated.
   - One row above the diagram: the **Generated by AI** pill (*refined by AI*, *edited*; or
     *Generated by rules (no AI)*, plus *LLM failed (…) → rules*), which opens how it was made,
     what it understood per sentence and the notes, and the **Ask for a change** box.
   - The editable diagram at full width ([below](#workflow-diagram-editor-refine-and-validation)),
     sized to the window. A step's settings, or the **Trigger**'s field mapping (which form field
     feeds each workflow input, `*` required), open beside it while selected.
   - The bar is the old Check step, live: the first kind of problem with a count, or **✓ Ready to
     test**. "✗ 2 problems to fix" (jumps to the first; the list in a popover), "⚠ 2 steps need a
     connection" with **Connect HubSpot**, **Connect Acme Policy Admin**, "⚠ Policy number isn't
     mapped to a form field" with **Map fields**, or a connection or tool the gateway's
     requirements check finds missing. No LLM is a warning, not a blocker ("No LLM: agent steps
     hand runs to a person", **LLM settings**). **Continue to test** stays disabled with the
     reason on the left.
   - **Connect *service*** opens the Connections tab's own **Add connection** form over the
     wizard, prefilled from the "Ready to connect" suggestion, with a **Connect with** switch (MCP
     server · REST API · Import from cURL), "For “*step*” in “*automation*”…" and **Open in
     Connections**. When it's added, the placeholder is connected in place (`automations/bind`):
     the node changes, its settings open, and you stay in the wizard. A REST connector added
     without actions opens its drawer to import them from cURL; closing the drawer connects the
     step. If a matching connection exists already, Connect uses it directly.
   - The draft is **saved a moment after each valid change** ("saved just now"), so Undo keeps
     working. A live automation (**Edit workflow** on an active one) is never saved that way: the
     title says "changes not published" and the primary becomes **Publish changes**, which asks
     first ("new submissions use version N").
3. **Test and activate**:
   - **Sample**: one line ("Maya Lopez · P-88231 · Rear-ended… · 2 photos") with **Edit**: the
     fields prefilled from the form's mapped fields, a scenario (rear-ended, small scratch,
     severe), the sample damage photos with **Attach**, and **Edit as JSON**. Test calls are
     flagged; the mock apps mark them [TEST] (REST calls carry `X-Adobe-Forms-Test: true`).
   - **Run test** (the bar's primary; **Activate without testing** is quiet): a compact progress
     line (the current phase, **Stop watching**), and the diagram lights up in place. Agent steps
     really run on the LLM and call MCP tools.
   - The result is one line: "✓ **Test passed** ran until “Adjuster review” · 14.5 s" (a run that
     waits at a person's review passed), or "✗ **Test failed** at “…”: HTTP 401" with **Check the
     connection**; **Details** (status, step log, calls made through the gateway, data) and **Open
     in Runs**. Click a step for its inputs, outputs and duration.
   - The bar says what activating changes ("Activating switches “Report a car claim” from “…” to
     this automation."). **Activate** opens a confirmation of what it will do: deploy the workflow
     to the engine and turn it on (a webhook signing secret and an engine key are created in the
     secret store), then point the form at it (a sheet: its `submit-action-workflow` tab, previewed
     and published; a document or form JSON: `fd:submit.workflow.automationId`, previewed;
     [how](#binding-an-automation-to-a-form)), the automation it **replaces** on the form, and
     whether it was tested. Then a progress panel, and one **Active** line with **Watch runs**,
     **Open the form ↗** and **View automation** (or "Active, but the form couldn't be updated: …"
     with **Retry**).
   - Links to the old steps keep working: `#new/<id>?step=form|check|activate` open Describe,
     Review and Test and activate.

Text to workflow (`POST /admin/automations/generate`) returns a definition, the field mapping
(inside `inputs`), the requirements and `generatedBy`:

- **Rule-based template** (default without an LLM; no AI): keyword rules for the "Claim triage"
  template. It reports, per sentence, what it understood, what isn't supported (PDF, SMS, Teams)
  and what it didn't understand. It emits **agent steps** too: "Run Acme Fraud Check" becomes an
  agent step with the tools of the MCP connection named like it (fraud, history and risk tools),
  before the decision; "Add the customer to HubSpot" becomes a HubSpot agent step at the end
  (search, then create the contact; `onError: continue`); other named services with an MCP
  connection get a generic agent step. A service without a connection gets the note "X isn't
  connected: add it as an MCP connection, then generate again."
- **LLM** (when configured): the model gets the schema, the MCP connections with their tool lists,
  the REST connectors with their actions, the REST presets that aren't connected yet (usable by
  id), the form's fields and an example; its output is validated and its
  connection and tool references checked. Invalid output is rejected; in automatic mode the
  template is used instead and the UI says why.
- Both report `services`: the third-party services the description names (a fixed list of SaaS
  names plus "Run/Use/Check with/Add … to <Name>"), and whether a connection exists for each
  (`gateway/generator/services.js`, deterministic).

`generatedBy` is set by the gateway from its stored generation, never by the client, and edits
after generation are marked.

**Code**: `../tools/form-automations.html`; `../tools/form-automations/form-automations.js`
(shell, routing, SDK detection, sign-in), `api.js`, `dom.js`, `views/automations.js`,
`views/wizard.js`, `views/connections.js`, `views/runs.js`, `form-automations.css`. Server side:
`gateway/admin.js`, `gateway/connections.js`, `gateway/generator/` (`index.js`, `claim-triage.js`,
`llm.js`, `services.js`, `demo.js`), `packages/workflow-runtime/src/mcp-client.js`, `scripts/static-server.js`
(`/dev-content/…` for local forms).
Tests: `test/admin.test.js`, `scripts/smoke.js`, `scripts/browser-smoke.js`.

**Real or mocked**: real UI and API. Local mode is tested end to end. Experience Workspace mode
(SDK handshake, IMS token validation, DA admin API) is written but hasn't been run. MCP
connections and the MCP client are real (Streamable HTTP, JSON or SSE-framed responses); the MCP
servers in the demo are mocks.
The rule-based template is real and deterministic; the LLM generator is tested against fake
endpoints and was verified against Amazon Bedrock (Claude Opus 5.5).

**Try it**: [Act 1](#demo-walkthrough).

### Experience Workspace mode

The app runs inside Experience Workspace at `https://da.live/app/{org}/{site}/tools/form-automations`
(registered in the site's `apps` sheet). Code: `tools/form-automations/form-automations.js`
(SDK, gateway URL, sign-in screens), `ew.js` (gateway URL rules, forms as DA documents),
`api.js` (`createContent`), `hackathon/gateway/auth.js` (IMS), `hackathon/scripts/da-seed.js`.

- **SDK**: da.live frames the app and posts `{token, email, context: {org, repo, ref, path, …}}`
  over a `MessageChannel` (`https://da.live/nx/utils/sdk.js`). The header shows
  `Experience Workspace · {org}/{site}`; the badge's tooltip shows the gateway URL.
- **Where the app comes from**: with `?ref=local`, da.live frames
  `http://localhost:3000/tools/form-automations.html` plus its own query and hash (da-nx
  `shell.js`), so `npm start` also serves the site on port 3000 (`EW_APP_PORT`). With any other
  ref, it frames `https://{ref}--{site}--{org}.aem.live/…` (or `preview.da.live`).
- **Gateway URL**: `?gateway=` (localhost only, so a link can't send your token elsewhere), the
  URL saved on the "gateway unreachable" screen or in **Platform ▾ › Gateway**, the
  `workflow-gateway` meta tag the local server adds, the cloud deployment's workflow API
  (`WORKFLOW_CLOUD.api` in `../blocks/form/constant.js`, when set), else
  `http://localhost:8787/adobe/forms/af/` (the hackathon default; production would be the Forms
  Submission Service). The unreachable
  screen explains the usual causes and takes a localhost or https URL (saved in `localStorage`),
  with **Retry**. **Platform ▾ › Gateway** shows the URL in use, **Change** saves another one
  (e.g. the local workflow API of `npm run local:aws`, `:3103`) and **Use the default** forgets it;
  both reload the app.
- **Sign-in**: the gateway accepts the da.live IMS token ([how](#ims-sign-in)); a rejection shows
  the gateway's reasons (client, expiry, email domain, IMS answer, never the token) and offers the
  gateway's admin token instead, for that tab (DA calls keep the IMS token).
- **Forms in DA**, two kinds ([compared](#authoring-workflow-forms-in-da)). The wizard lists both
  from `admin.da.live/list` and `/source`:
  - **Sheets** (recommended), usually placed on a page whose form block only links the published
    sheet: a tab with Name and Type columns (badge "Sheet"). The wizard lists the sheet once, under
    its `.json` path, also when only the page is in `/forms`; a page that links a sheet isn't a
    form of its own. Fields come from its rows (Type `file` → `file-input`, `textarea` →
    `multiline-input`, …), the title from a `title` plain-text row. **Activate** writes the
    `submit-action-workflow` tab (`Id | AutomationId`), points the submit row's `Action` at the
    workbook if it has none, previews and **publishes** the sheet (`admin.hlx.page/live/…`). A
    single-tab sheet gets its tab named `default`. The app refuses: sheets that aren't forms; forms
    whose submit row sends to a SharePoint or Google spreadsheet; and workbooks whose form tab
    isn't `default`.
  - **Documents** under `/forms` whose `form` block holds the adaptive form JSON as code
    (`<pre><code>`), which the form block renders like a Universal Editor embed. `.json` files
    that are adaptive forms are listed too. **Activate** writes `fd:submit.workflow.automationId`
    into the embedded JSON (`PUT /source`, multipart `data`, `text/html`), keeps the rest of the
    document and previews it.
  - Preview and publish send both `Authorization` and `x-content-source-authorization`.
  - **Open the form** links to the page: the one that links the sheet, or the document.
- **Demo forms**: `npm run da:seed -- --site {org}/{site}` creates the documents `/forms/claim`
  and `/forms/review` with the form JSON inline in a form block (previewed; published when the
  sheets they replace were); no page metadata ([layout](#authoring-workflow-forms-in-da)).
  `--force --remove-sheets` migrates the earlier sheet layout and removes it. It asks for your
  IMS token and never stores it.
- **Caveat**: Adaptive Forms authoring in DA isn't supported by AEM Forms; the supported path is
  Universal Editor plus the embed. Editing documents with the JSON inline in the DA editor can
  break the JSON; sheets are edited as sheets.
- **Real or mocked**: the app, gateway, IMS check and DA calls are real code. Tested against local
  stand-ins for da.live, DA, admin.hlx.page and IMS (`npm run smoke:ew`); the real da.live, IMS and
  DA need your sign-in ([what only you can check](#what-only-a-signed-in-user-can-verify)).

### Connections catalog

The Connections tab as a catalog (Option A of the design exploration): what's connected, what's
broken, and what automations are waiting for, at a glance.

**What it does**

- **Tiles**, grouped:
  - **Needs attention**: connections whose tool discovery failed (`Error · 401`, with the
    message), that have no credential, or whose last test failed (**Fix** opens the drawer), and
    **services automations are waiting for**: a placeholder step (`Needed by 1 automation`,
    "Waiting: <automation> · <step>") or a connection id that doesn't exist yet, such as a preset
    a generated workflow uses. **Connect** opens the picker on that service.
  - **Connected**: each tile says what it is and provides (`MCP · 3 tools`, `REST · 2 actions`)
    and how many automations use it.
  - **Available**: the presets and mock services that aren't added yet, with **Connect**.
  - Every local mock says **Mock · no AI**; presets say **Preset**.
- **Search** over names, ids, descriptions, tools and actions (`claim_history` finds Acme Fraud
  Check); **filter chips** All / Connected / Needs attention / Available with counts; **Group by**
  status or kind (MCP servers, REST APIs, not connected yet). The Connections tab shows the
  number that need attention.
- **A drawer per connection**, from the right: what it is (kind, status, Mock, Preset), its main
  actions (**▷ Test a tool** and **↻ Refresh tools** for MCP; **▷ Test action**, **+ Add
  action**, **Import from cURL** for REST; **⋯** → Replace credential, Remove connection), what's
  wrong and which automations it affects, then sections: Tools or Actions, **Credentials**
  (masked, who stored it and when, **Replace**, **All secrets**), **Used by** (automations and
  their steps), **Activity** (added, credential stored, tools discovered or failed, tests, and
  calls made by runs) and Details. Test panels, the credential form and the action editor open
  at the top of the drawer. Escape or the backdrop closes it.
- **One Add connection picker**: a search box (pasting a `curl …` command, an MCP URL or an API
  URL jumps to the matching form), **Suggested** services (needed ones first; already-added ones
  are marked ✓), then **MCP server**, **REST API**, **REST preset…** and **Import from cURL**.
  A service an automation waits for offers **Connect with MCP**, **Add custom REST connector**
  or **Import from cURL**, with "For <automation> (step …)".
- **Header platform chip** instead of the Platform section: `✦ AI: <model> | Local engine ▾`, or
  `No AI · rules`, on every tab. Its popover shows the LLM provider and the engines, with one-line
  explanations behind ⓘ, and **All secrets** (the former Stored secrets table).
- **Links keep working**: the wizard now opens the Add connection form over itself (**Connect
  *service*** in its bottom bar). The deep links
  (`#connections?add=<id>&kind=mcp|rest|curl&name=…&from=new&bind=…`, and **Open in
  Connections** in that form) still open the picker on the prefilled form, with **Back to the
  automation**. `#connections?open=<id>` opens a drawer.
- One-line copy, with longer explanations in ⓘ tips. Positive pills and badges use `#0e6e4f` for
  4.5:1 contrast at 12 px.

**Code**: app `views/connections.js` (catalog, drawer, picker), `views/platform.js` (header chip,
All secrets), `views/rest-connector.js` (`restDetail`), `dom.js` (`openOverlay`, `openPopover`,
`logo`, `pill`, `tip`), `form-automations.js` (header, tab count), `form-automations.css`;
gateway `gateway/admin.js` (`connectionsOverview`, `connectionActivity`), `gateway/connections.js`
(`discoveryError`). Tests: `test/admin.test.js` (overview, needed, health, activity),
`scripts/browser-smoke.js`.

**Real or mocked**: real; *Used by*, needed services and activity come from the automations and
the runs' audit records.

**Try it**: Act 1 step 1. To see **Needs attention**: add an MCP server with a wrong token
(**Add connection → Suggested → HubSpot**, any token), or save a draft whose description names a
service that isn't connected (*Open a ticket in Zendesk*).

### Agent steps and MCP connections

An **agent step** (`type: agent`) is the workflow step that works with third-party services. It's an
LLM tool-use loop over the tools of MCP servers that an admin connected once.

**What it does**

- **Settings**:
  - `instructions` in plain language and `input` (expressions, e.g. `{{ input.policyNumber }}`);
  - `tools`: the MCP connections it may use, each with a tool filter (`mode`: `all`, `selected` or
    `except`, with `names`), like n8n's MCP Client Tool;
  - `output.fields`: extra fields to return (name, type, description);
  - `maxToolCalls` (default 8), `timeoutSeconds` (default 120);
  - `onError`: `human_review` (default), `continue` or `fail`; `escalateTo` names the review step.
- **Model**: the configured LLM, with native tool calling for all three `LLM_API`s (OpenAI
  `tools`/`tool_calls`, Anthropic `tool_use`/`tool_result`, Bedrock Converse
  `toolUse`/`toolResult`). Tools are exposed as `<connection>__<tool>`, plus `submit_result`, whose
  schema is the [agent task contract](#agent-task-contract) response (`decision`, `confidence`,
  `summary`, `nextAction`, `fields`). Later steps use `steps.<id>.output.decision`,
  `….fields.riskScore` and so on.
- **Brokered tool calls**: the engine lists and calls tools only through the gateway
  (`GET /connections/{id}/tools`, `POST /connections/{id}/tools/{tool}`), with its engine key. The
  gateway checks that the automation's definition uses that connection and allows that tool (403
  otherwise), adds the stored credential, bounds the result to 20 kB and records the call.
- **Handing to a person**: `nextAction: needs_human` or `request_more_info` sends the run to the
  review step (`escalateTo`, or the first `human_review` after the agent step). The steps in
  between are skipped; after the review, the run continues after it. The review message and form
  get the agent's reason (`escalation.reason`).
- **No LLM, never faked**: without an LLM, or when the loop fails (LLM error, timeout, tool listing
  failure, invalid result, no result), the step follows `onError`: by default it hands the run to
  the review with "Acme Fraud Check couldn't run: no LLM is configured". There's no rule-based
  stand-in for agent steps. The wizard and Check say "requires an LLM" when none is configured.
- **Review requests without an LLM**: a `human_review` step sends the review link with a REST action
  (`notify: {connection, action, input}`, e.g. the Slack preset's `post_message`) or an MCP tool
  (`notify: {connection, tool, arguments}`), with `{{ link.url }}`. It's a direct call, not an
  agent step, so review requests still go out when the LLM is down.
- **MCP connections**: register a URL (Streamable HTTP; JSON or SSE-framed responses), auth (none,
  Bearer, or custom headers) and the credential (stored encrypted, write-only). Tools are
  discovered and stored; **Test a tool** calls one through the gateway. Each call opens an MCP
  session and ends it afterwards. Pointing a connection at another server (a new URL origin) or
  changing its auth drops the stored credential and the discovered tools, so a credential is
  never sent to a server it wasn't given for.

**In the app**

- Connections: an MCP server's tile says how many tools it has and how many automations use it;
  its drawer has **▷ Test a tool** (pick a tool, edit the sample arguments, **Call tool**), the
  tool list with a filter and a **Test** per tool, **↻ Refresh tools**, the credential, *Used by*
  and activity. A server whose tool discovery fails (for example HTTP 401) moves to **Needs
  attention** with the error and a **Replace credential** button.
- Diagram: an agent node shows `AI: <model>` (or **needs an LLM** / **no LLM**), its MCP servers
  and tools as chips (`Acme Fraud Check · 2 tools`), and where it hands the run (`⤳ Adjuster
  review if it needs a person or fails`).
- Editor (click the node): instructions, MCP servers with the tool filter and tool checkboxes (from
  discovery), input, output fields, max tool calls, timeout, "If it fails" and "Hand the run to",
  and the model.
- Runs: the agent's trace. Each tool call is a card on a timeline (connection › tool, ok or error,
  duration, arguments and result in brief, both in full on demand), followed by the result (decision,
  confidence bar, next action, summary, fields) and the model, API, turns and duration. It updates
  live while the agent works. An agent that handed the run to a person is marked **Handed to a
  person**, with a dashed arrow to the review and the skipped steps dashed; one that failed with
  `onError: continue` is marked **Failed, continued**. "Calls made through the gateway" lists every
  MCP tool call.

**Code**: `packages/workflow-runtime/src/agent.js` (the loop), `packages/workflow-runtime/src/interpreter.js` (agent executor, escalation,
`onError`), `packages/workflow-runtime/src/llm.js` (`chat()` with tools), `packages/workflow-runtime/src/mcp-client.js`, `lib/mcp-server.js` (for the
mocks), `gateway/connections.js` (MCP connections, `toolAllowed`), `gateway/handler.js` (broker
routes), `gateway/automations.js` (`permissions()`: connections and tool policy from the
definition), `packages/workflow-runtime/src/definition.js` (`checkAgentStep`, `escalationTarget`), app:
`views/connections.js`, `views/step-editor.js`, `views/diagram.js`, `views/runs.js`,
`views/wizard.js`. Tests: `test/llm.test.js`, `test/interpreter.test.js`, `test/engine.test.js`,
`test/admin.test.js`, `test/workflow.test.js`, `test/fraud-agent.test.js`,
`../test/unit/form-automations-editor.test.js`, `scripts/smoke.js`, `scripts/browser-smoke.js`.

**Real or mocked**: the agent loop, broker, MCP client and connections are real. The MCP servers in
the demo are local mocks ([below](#mock-agents-and-services)). Tests use the scripted test LLM
(deterministic, not AI); the loop was verified against Claude Opus 5.5 on Amazon Bedrock.

**Try it**: [Act 1](#demo-walkthrough) (Acme Fraud Check tool test, the HubSpot moment), then
**Runs** → a claim → click *Acme Fraud Check*. For the hand-off, submit a claim with policy
`P-66666` (watchlist), or run without an LLM.

### Custom REST connectors and `call_action` steps

For third parties with no MCP server, such as the insurer's own core system. An admin configures
the connector and its actions by hand, or imports an action from a cURL command (parsing only).
No AI generates or runs them.

**What it does**

- **Connector**: name, base URL, auth, default headers and a timeout (1 to 30 s).
  - Auth options: none, API key (in a header or a query parameter), Bearer token, Basic, or OAuth
    2.0 client credentials.
  - OAuth: token URL, scope, client authentication by Basic header or body. The token is cached
    until shortly before it expires and fetched again once after a 401.
  - The credential goes into the encrypted secret store and is shown masked only (`••••…4321`,
    `user / ••••`, `client-id / ••••`).
- **Actions**, each with:
  - a name, description and method;
  - a path relative to the base URL with `{{param}}` placeholders, plus query parameters,
    headers and a body template (a whole `"{{param}}"` keeps the value's type), sent as JSON or
    as form fields (`application/x-www-form-urlencoded`, Twilio and Mailgun style);
  - declared parameters (name, type, required, description, example);
  - a response mapping (output field → path such as `terms.deductible` or `drivers[0].name`;
    without one, the body's fields), and success status codes (default: any 2xx);
  - an optional idempotency header.
- **Import from cURL**: paste a request from the API's docs. Method, path, query, headers and body
  (JSON or form fields) are read; `{id}`, `{{id}}` and `:id` become parameters. The credential in
  it (an `Authorization`, API key or cookie header, `-u`) is left out of the action with a note. A
  pasted command can also create the whole connector. Every value in the request is listed, each
  **filled in per automation** (recipients, subject, content by default) or **fixed**
  ([Import from cURL](#import-from-curl)).
- **Test panel**: enter sample inputs and **Send test request**. The app shows the exact request
  the gateway sent (method, URL, headers, body; credentials as `••••`), the response status,
  duration, attempts and body, and the output later steps get. Test requests carry
  `X-Adobe-Forms-Test: true`.
- **Used two ways**:
  - A **`call_action` step** `{connection, action, input: {<param>: expression}, onError}` runs one
    action the same way every time, with no LLM. Its output is the mapped fields plus `httpStatus`.
    `onError` is `fail` (default), `continue` (later steps see `httpStatus` and `error`) or
    `human_review` (hand the run to the review step).
  - **Agent tools**: each action is a tool with a JSON schema built from its parameters (e.g.
    `tools: [{connection: "acme-policy-admin", mode: "selected", names: ["get_policy"]}]`). It
    goes through the same broker routes and scoping as MCP tools. HTTP failures are returned to
    the agent as tool errors.
- **Security**:
  - requests stay on the base URL's origin and under its path: placeholder values are
    URL-encoded, and `.`/`..` values are refused;
  - action paths can't contain `?`, `#`, `//` or dot segments;
  - credentials can't be put in headers or query parameters (the auth setting adds them);
  - the private-address check applies to the base URL and the token URL: by name (including
    IPv4-mapped IPv6 addresses and reserved ranges such as 100.64/10), and on Node also to the
    addresses the name resolves to;
  - redirects aren't followed (unless the action declares a 3xx code as success); responses are
    capped at 1 MB; requests time out;
  - credentials are kept out of settings: secret-looking default headers, action headers and
    query parameters with fixed values are refused, and secret-looking query parameters from
    cURL are left out; credentials can't contain line breaks or control characters. Shown
    requests mask the key header, `Authorization` and secret-looking query parameters. Network
    errors are reported without header values;
  - retries (network errors, 429, 502 to 504; up to 3 attempts) only for GET, PUT and DELETE, or
    when the action sends an idempotency header (`call_action` uses `<submissionId>:<stepId>`, so a
    redelivered step can be dropped by the API);
  - the engine reaches actions only through the gateway, and only those its definition uses
    (403 otherwise);
  - changing the base URL's host or the auth drops the stored credential.
- **Generators**:
  - The rule-based template:
    - uses a connected REST connector's GET policy action for "check the policy", instead of the
      mock policy table, with `onError: continue` (a missing policy means "not found");
    - turns a sentence that names a connector and one of its actions ("Add a note to the claim in
      Acme Policy Admin") into a `call_action` step after the review;
    - maps parameters by name to form inputs, the submission id, the estimate or a note text;
      parameters it can't place are left empty and shown as "Map the inputs of …".
  - The LLM generator gets each connector's actions (request line, parameters, returns). It is told
    to use `call_action` for one specific operation and an agent step when judgment is needed. Its
    references and required inputs are checked.
- **"X isn't connected"** offers **Connect with MCP**, **Add custom REST connector** or **Import
  from cURL**, each opening Connections with the form prefilled; the step stays in the workflow as a placeholder and is
  connected in place ([below](#placeholders-for-services-that-arent-connected)).

**In the app**

- **Connections**: **Add connection → REST API** (or **Import from cURL**). A REST connector's
  drawer has **▷ Test action**, **+ Add action** and **Import from cURL**, its actions (method,
  name, path, **Test**, **Edit**, delete; "Same input, same request. No AI."), the credential
  (**Replace**), *Used by*, activity and details; **⋯** has **Replace credential** and **Remove
  connection** (refused while an automation uses it). The action editor lists the **values in the
  request** (each filled in per automation or fixed) and a live request preview; the import box offers the samples from the API's
  docs when there are any (**Use this example**).
- **Diagram**: a `call_action` node shows **REST action**, **no AI** and the request line (`GET
  /policies/{{policyNumber}}`). In a run it shows the response status (`HTTP 200`).
- **Step editor**: connector, action, the request preview, each parameter with a value or
  expression (required ones are marked and flagged when empty; values from earlier steps are
  suggested), and "If the request fails".
- **Runs**: click the step for the request (masked), response and output. "Calls made through the
  gateway" lists **REST action** and **REST tool** calls with method and status.

**Code**: `packages/workflow-runtime/src/rest.js` (configuration, actions, requests, OAuth token cache, cURL import),
`gateway/connections.js` (`rest` connections), `gateway/handler.js` (broker),
`gateway/admin.js` (routes, suggestion), `packages/workflow-runtime/src/interpreter.js` (`call_action`),
`engine/engine.js` (`callAction`), `packages/workflow-runtime/src/definition.js`, `gateway/generator/claim-triage.js`,
`gateway/generator/llm.js`, `gateway/generator/services.js`, `mocks/apps.js` (Acme Policy Admin);
app: `views/rest-connector.js`, `views/connections.js`, `views/step-editor.js`,
`views/workflow-edit.js`, `views/diagram.js`, `views/runs.js`, `views/wizard.js`. Tests:
`test/rest.test.js`, `test/admin.test.js`, `test/interpreter.test.js`,
`../test/unit/form-automations-editor.test.js`, `scripts/smoke.js`, `scripts/browser-smoke.js`.

**Real or mocked**: the connector, requests, OAuth client credentials, cURL import and broker are
real. Acme Policy Admin is a local mock API. OAuth is tested against a fake token endpoint.

**Try it**: Act 1 step 4 ([Demo walkthrough](#demo-walkthrough)). Or call the mock API directly:

```bash
cd hackathon
curl -s http://localhost:8792/policy-admin/v1/policies/P-88231 \
  -H "x-api-key: $(grep '^MOCK_POLICY_ADMIN_KEY=' .env | cut -d= -f2-)"
# {"policyNumber":"P-88231","holder":"Maya Lopez","status":"active","deductible":500,…}
```

### REST presets: Slack, Email and Salesforce

There are two kinds of connection: **MCP servers** and **REST APIs**. Slack, Email and Salesforce
used to be fixed "app connections" with their own step types (`notify`, `create_record`); they're
REST presets now: custom REST connectors with the base URL, sign-in and actions filled in.

**What it does**

| Preset | Base URL (demo / real) | Sign-in | Actions (no AI) |
|---|---|---|---|
| `slack` | `http://localhost:8792/slack/api` / `https://slack.com/api` | Bearer bot token | `post_message` → `POST /chat.postMessage {channel, text}`; `<url\|label>` in the text is a link |
| `email` | `http://localhost:8792/email/v1` / an HTTP email API | Bearer API key | `send_email` → `POST /send {from, to, subject, text}` (from `claims@acme-insurance.example`) |
| `salesforce` | `http://localhost:8792/salesforce/services/data/v60.0` / `https://<instance>.my.salesforce.com/services/data/v60.0` | Bearer access token | `create_case` → `POST /sobjects/Case/ {Subject, Description, Origin, Status}`; `create_record` → `POST /sobjects/{{object}}/` with the `fields` object as the body |

- Workflows use them like any REST connector: emails, Slack messages and Salesforce records are
  `call_action` steps, and a `human_review` step sends its review request with
  `notify: {connection, action, input}` (for example `post_message` with
  `"text": "…\n<{{ link.url }}|Review claim>"`). They can also be agent tools.
- The generators use them: the rule-based template and refiner emit `call_action` steps on the
  presets ("Send review requests by email instead of Slack" swaps `post_message` for `send_email`
  and keeps the message); the LLM is told the presets' ids and actions, and may use them **before
  they're connected**: they show up as unmet connections, not as an invalid workflow. So a
  description generated with nothing connected is a valid draft with placeholders and connections
  to add (it used to fail validation and fall back to the rules).
- In the app: the presets are REST tiles with a *Preset* pill. When one isn't connected, it's under
  **Available** (or **Needs attention**, if an automation already uses its id) and in **Add
  connection → REST preset…**: **Connect** fills in the form (paste the token), and the drawer
  opens on a test of its first action. The step menu (+ on
  an arrow) has **Send an email**, **Post to Slack** and **Create a Salesforce case**, which add a
  `call_action` on the preset. A review step's panel picks the connector, the action and the
  message fields.
- Slack: the incoming webhook is replaced by the Web API, because a webhook URL is itself the
  secret and a REST connector keeps credentials out of its URL. The mock serves `chat.postMessage`
  with the same token (`MOCK_SLACK_WEBHOOK_TOKEN`).

#### Migrating from app connections

Nothing to do for the demo: restart `npm start`.

- **Connections**: when the gateway starts, each stored `slack`, `email` or `salesforce` app
  connection becomes the matching REST preset with the same id and name.
  - Email keeps its endpoint (the old API URL is split into base URL and the action's path), its
    sender and its key; Salesforce keeps its instance, API version and token. Both become Bearer
    tokens.
  - Slack keeps its channel as the default of `post_message`'s `channel`, so old steps without a
    channel still send. The local Slack mock's webhook URL becomes its bot token; a real Slack
    webhook URL can't, so that connector is left without a credential ("Slack incoming webhooks
    became the Slack Web API: add a bot token").
  - An old URL a REST connector refuses (for example with a user name in it) gets the preset's
    default base URL and no credential, with a note. A record that can't be migrated at all is
    left as it was and logged; the gateway still starts. The old secret is deleted only after the
    new connector is stored. The gateway log lists what was migrated.
  - Creating a connection with `type: "slack"` (or email, salesforce) is refused with a pointer to
    `{"type": "rest", "preset": …}`.
- **Workflows**: definitions are migrated when they're loaded or received (saved automations,
  the pre-configured workflow, the app's validate, refine and save calls, LLM output, run details)
  by `packages/workflow-runtime/src/migrate.js`: a `notify` on an Email connector → `call_action send_email`, on a
  Slack connector → `post_message` (a `link` becomes `<link|label>`); `create_record` →
  `call_action create_record {object, fields}`; the old review `notify: {to, subject, text,
  linkText}` → `{action, input}` with `{{ link.url }}` in the text. The gateway decides Email or
  Slack by the preset each connection is, whatever its id. Step ids stay the same.
- **Runs already in the engine**: the engine runs the definitions it was given, so steps of runs
  under way, and of automations activated before the upgrade, are migrated as they run. The
  engine doesn't know the connections: it picks Email when the connection id or the recipient
  says so (an email address, `input.email`) and Slack otherwise. Activate (or save and activate)
  an automation again to deploy the gateway's migrated definition.
- A definition that still has `notify` or `create_record` (for example one sent straight to the
  engine) fails validation with "…steps were replaced by call_action with the Email preset's
  send_email…".

**Code**: `gateway/presets.js`, `packages/workflow-runtime/src/migrate.js`, `gateway/connections.js`
(`migrateLegacy`, `preset`), `gateway/generator/messages.js`, `packages/workflow-runtime/src/definition.js`,
`packages/workflow-runtime/src/interpreter.js`, `mocks/apps.js`, `scripts/seed.js`, `workflows/claims-triage.json`; app:
`views/connections.js`, `views/rest-connector.js`, `views/step-editor.js`,
`views/workflow-edit.js`. Tests: `test/workflow.test.js`, `test/interpreter.test.js`,
`test/admin.test.js`, `test/refine.test.js`, smoke tests.

**Real or mocked**: the presets and migration are real; the demo points them at the local mocks.
The real Slack, email and Salesforce endpoints weren't called.

**Try it**: Act 1 step 1 ([Demo walkthrough](#demo-walkthrough)), or open **Connections → Add
connection → REST preset…**.

### Import from cURL

One pasted cURL command, from an API's docs, Postman's "Copy as cURL" or a browser's "Copy as cURL
(bash)", gives a connector and its first action. Parsing only: nothing is sent while importing, and
no AI is involved.

**What it does**

- **Visible wherever you add a connection**:
  - **Connections → Add connection → Import from cURL** (pasting a `curl …` command into the
    picker's search box goes straight there too);
  - in the New automation wizard: **Connect *service*** (the bottom bar, a placeholder node, its
    side panel) opens the Add connection form over the wizard, with **Connect with** MCP server ·
    REST API · **Import from cURL**, prefilled with the service's name;
  - in a `call_action` step's panel;
  - in a REST connector's drawer, next to **+ Add action**, to add another action, with the
    samples from the API's docs (Acme Policy Admin has two) one click away. The paste box is
    shown directly, not folded away.
- **A new connector from one paste** (`POST connections/import-curl`):
  - **Base URL**: the URL's origin plus the leading path up to the last version-like segment
    (`api`, `rest`, `services`, `v1`, `v2.1`, a date like `2010-04-01`) in the first four
    segments, so `https://sandbox.api.mailtrap.io/api/send/12345` gives
    `https://sandbox.api.mailtrap.io/api` and the action `POST /send/12345`. Editable: changing
    it keeps the request's full URL and recomputes the action's path.
  - **Name** from the host (`sandbox.api.mailtrap.io` → *Mailtrap*); the id comes from the name.
  - **Sign-in type**, inferred and editable:
    - `Authorization: Bearer …` → Bearer token;
    - `Authorization: Basic …` or `-u user:password` → Basic;
    - an `x-api-key`, `api-key`, `x-…-token`-style header, or an `api_key`, `apikey`, `key` or
      `token` query parameter (in the URL or as `-G -d` data) → API key, with that header or
      parameter name.
    - Placeholders such as `$TOKEN`, `{token}` or `<token>` aren't treated as credentials. A
      placeholder in the host (`https://<subdomain>.zendesk.com`) gets "isn't a URL": replace it
      first.
  - **The credential found in the command** is shown masked only, the way the secret store
    shows it (`••••••••abcd`, `user / ••••`; a key used as the user name, as in `-u KEY:X`, is
    masked too) with an unticked **Store this credential** box. Changing the sign-in type unticks
    it.
    - Ticked: when the connector is created, the gateway reads the credential from the command
      again and stores it in the encrypted secret store.
    - Unticked: it's dropped; add it later with **Connect**.
    - It's only stored for the host it was written for: if the base URL is changed to another
      host, the gateway refuses to store it (400).
    - Either way it's never put in the action, the workflow, logs or responses, and the browser
      never receives it back.
  - **The first action**: method, path, query, headers and body, without the sign-in header or
    query parameter. Other credential-like values are left out with a note: secret-looking query
    parameters (also in `-G` data), and body fields such as `api_key`, `api_secret`,
    `client_secret`, `password` or `access_token` (and a top-level `key` or `token`). Saving an
    action with such a body field set to a fixed value is refused; use a `{{parameter}}`.
- **Shell quoting as the docs write it**: `'…'`, `"…"`, backslash line continuations, and bash
  ANSI-C quoting `$'…'` with its escapes (`\n`, `\t`, `\'`, `\"`, `\\`, `\xHH`, `\uHHHH`,
  `\UHHHHHHHH`, octal). Resend's docs and browsers' "Copy as cURL (bash)" use `$'…'`.
- **Values in the request**: right after the import, the action editor lists every value: id-like
  path segments, query values and every body field, nested ones and array items included
  (`to[0]`, `message.to[0].email`). Each row shows the key, the sample from the command and a
  choice:
  - **Filled in per automation**: the value becomes `{{name}}`, a required parameter typed from
    the sample (string, integer, number or boolean; ids in the path stay text, so `00123` and long
    ids are kept exactly). The sample is kept as the parameter's **example**: it prefills the
    connector's test panel and is shown to agents in the tool schema. **✎** renames it
    everywhere.
  - **Fixed**: the same value in every request (the sample).
  - **Defaults**: the values you're likely to change are filled in: recipients (`to`, `cc`,
    `bcc`, `email`, `phone`), the subject or title, and content (`text`, `html`, `body`,
    `message`, `content`, `description`, `notes`, names, `amount`). Anything about the sender
    (`from`, `from.email`, `sender`, `reply_to`) stays fixed, as do ids and the rest. Resend's
    sample gives `to[0]` → `{{to}}`, `subject` and `html` filled in, and `from` fixed. Switch any
    row either way.
  - The sample is an example, not a default: a step that uses the action must give each filled-in
    value, so an email never goes to the docs' sample address by accident.
  - Credential-like fields are never listed, and credential-like parameters never keep an
    example.
- **Where the mapping happens**: under the values, *"You'll map these to form fields in each
  automation that uses this action."* The import itself never maps anything to a form.
- **Steps map them to form fields** ([Step inputs](#step-inputs-form-fields-from-a-list)): a
  `call_action` step's panel starts with its **Inputs**, one dropdown each: the form's fields by
  label (*Email*, *Full name*), earlier steps' outputs, the submission (*Submission ID*, *Run
  number*), **Type a value…** or **Advanced: template…**. While a required one is empty, the
  wizard's bar says *“Email the claimant” needs values for html* with **Fill in**, which opens the
  step.
- **Live request preview**: the request line, headers and body with `{{parameters}}` in place,
  updated as you edit. The credential isn't in it; the connector adds it.
- **Body encoding per action**: JSON, or form fields (`application/x-www-form-urlencoded`).
  Form data in a cURL command (`-d a=1 -d b=2`, `--data-urlencode`) imports as form fields
  instead of being converted to JSON. Form bodies are flat (field → value). Multipart `-F` isn't
  supported and is noted.
- Checked against real-world shapes: Mailtrap's sandbox send, Resend's `POST /emails` exactly as
  its docs write it (`$'…'`), and a form-encoded Twilio-style
  `POST /2010-04-01/Accounts/{sid}/Messages.json` with `-u SID:TOKEN`.

**Code**: `packages/workflow-runtime/src/rest.js` (`shellWords` with `$'…'`, `readCurl`, `parseCurl`,
`fillInByDefault`, `parameterName`, `inferConnector`, `credentialFromCurl`,
`parseCurlConnector`, form bodies in `buildRequest`), `gateway/connections.js`
(`importCurlConnector`, `curl` consent in `createRest`), `gateway/admin.js`, `mocks/apps.js`
(Mailtrap-style endpoint); app: `views/rest-connector.js` (`curlConnectorForm`, `actionEditor`),
`views/curl-params.js` (`requestFields`, `makeParameter`, `fixParameter`, `renameParameter`, preview),
`views/connections.js`, `views/wizard.js`, `views/step-editor.js`. Tests: `test/rest.test.js`,
`test/admin.test.js`, `../test/unit/form-automations-curl-params.test.js`,
`scripts/browser-smoke.js`.

**Real or mocked**: parsing, inference, credential consent and form encoding are real. The
Mailtrap-style endpoint is a local mock (`POST /api/send/{inboxId}` on :8792, Bearer
`MOCK_EMAIL_API_KEY`); its emails appear in the inbox's Email column. Real Mailtrap works the
same way with their sandbox cURL and your token, and then **Test** sends a real email to your
Mailtrap sandbox.

**Try it**: [Act 1, any REST API from one cURL command](#demo-walkthrough).


### Step inputs: form fields from a list

A REST action step's parameters are set at the top of its panel, above its name and connector, one
row per input (an agent's **Input**, under **More settings**, uses the same rows):

- **A dropdown**, grouped:
  - **Form fields**, by the form's labels (*Email*, *Full name*, *Policy number*). A field the
    workflow doesn't take yet is added to its inputs (and to the Trigger's mapping) when picked.
  - **Earlier steps**: outputs of the steps before this one (*Damage assessment: estimate*).
  - **This submission**: *Submission ID*, *Run number*.
  - **Type a value…**: a fixed value, typed as the parameter's type (`42` stays a number).
  - **Advanced: template…**: the template text, e.g. `Claim #{{ run.number }} received` or
    `{{ input.fullName | default: 'there' }}`, or JSON for lists and objects.
- **Round trip, no loss**: `{{ input.email }}` (with any spacing) shows as *Email*; a value the
  list can't express (text around a value, filters, unknown paths, JSON) opens under Advanced,
  unchanged. Switching a row never changes the others.
- **Auto-map when an action is bound** (picking the connector or action, inserting a REST action,
  connecting a placeholder): an empty input gets a form field only when exactly one field
  obviously matches by name. `to`, `cc`, `recipient` or anything with *email* → the email field (a
  `to` whose sample is a phone number → the phone field); `name` → *Full name*; `firstName`,
  `lastName`; otherwise a field of the same name (`policy_number` → *Policy number*). Checkboxes
  and file fields aren't candidates, values already set are never changed, and two matches leave
  the input empty. Connecting a placeholder says what was matched (*From the form: to → Email*);
  the bar's *needs values for…* with **Fill in** covers the rest.
- A step name the app made (*create email in Resend*) follows the connector and action; a name you
  wrote stays.

**Code**: `views/input-mapping.js` (`inputChoices`, `readInput`, `fixedValue`, `withFieldInput`,
`autoMatches`, `autoMapStep`), `views/step-editor.js` (`mappingRow`), `views/workflow-editor.js`
(inserting), `views/wizard.js` (connecting a placeholder). Tests:
`../test/unit/form-automations-input-mapping.test.js`, `scripts/browser-smoke.js`.


### Deleting an automation

Drafts and paused automations can be deleted; an active one can't, so a live form never submits
to a deleted automation.

- **Where**: the ⋯ menu on each row of **Automations**, and **Delete…** on the automation's page.
  For an active automation it's disabled: *Pause it first*. The pre-configured (config-file)
  automation has no Delete.
- **The confirmation names it**: the automation, its form (title and path), its runs and test
  runs, and how long their history stays: *until it expires (30 days after each run)* in AWS (the
  session's `retentionDays`, from `RECORD_TTL_DAYS`), *on this gateway* on the laptop.
- **What goes**: `DELETE admin/automations/{id}` deletes its engine workflow and every version,
  its own secrets and its generated draft (unless another automation came from it). **Runs and
  review links stay** until they expire; they're stamped with the automation's name, so **Runs**
  lists them as *Name* + **deleted** (no link), and a run's page says its workflow went with it.
- **The form**: if it still submits to this automation, the app clears it with your own DA access,
  as Activate set it: a sheet's `submit-action-workflow` tab gets an empty `AutomationId` (saved,
  previewed and published), a document's `fd:submit.workflow.automationId` is removed (saved and
  previewed). The form then refuses submissions instead of sending them elsewhere. A form that
  points at another automation is left alone. The toast says which happened.

**Code**: `gateway/admin.js` (`deleteAutomation`), `packages/workflow-runtime/src/runtime.js`
(`definitions.remove`: ACTIVE and every version), the engine adapters' `deleteWorkflow`
(`engine-adapter.js`, `gateway/engines/local.js`; the Fusion stub refuses), app:
`views/automations.js` (⋯ menu, **Delete…**, the confirmation), `views/delete-automation.js`
(pure), `api.js` (`unbindAutomation`, `clearAutomation`), `ew.js` (`clearSheetWorkflow`),
`views/runs.js`. Tests: `test/admin.test.js`, `test/runtime.test.js`,
`../test/unit/form-automations-delete.test.js`, `scripts/browser-smoke.js`.

### Placeholders for services that aren't connected

When a description (or a refinement) names a service with no connection, generation never just
leaves it out.

**What it does**

- **Both generators add the step as a placeholder**, where the description puts it: checks go
  before the decision, updates after the review. A placeholder is an `agent` step with no tools,
  or an LLM's `call_action` with no connection, marked
  `needsConnection: {service, purpose}` (`purpose` is the sentence it came from). The rule-based
  refiner does the same.
- **Diagram**: a dashed red **Not connected** node ("Needs HubSpot"), with **Connect with MCP** and
  **Add custom REST connector** on the node, in its side panel and in "Services in your
  description". Each link opens Connections with the form prefilled with the service name.
- **Connect in place**: after the connection is added, the app returns to the review and
  `POST /admin/automations/bind` turns the placeholder into a real step. Binding is
  deterministic, with no AI, and keeps the rest of the workflow, including edits; nothing is
  regenerated:
  - an MCP server gives an agent step with the tools whose names match what the step is for (all
    of them when none match);
  - a REST connector with one action matching the sentence ("note" → `create_note`) gives a
    `call_action` step with inputs mapped by parameter name; otherwise it gives an agent step
    with the actions as tools.
  The step's settings open so you can check them; inputs that couldn't be mapped show as "Map the
  inputs of …". If a matching connection already exists, the node offers **Connect "…" to <name>**
  instead. **Generate again** stays available as the fallback.
- **Validation**: placeholders are valid, so a draft can be saved. They are blocking requirements,
  so Check, **Test** and **Activate** refuse until every placeholder is connected; the gateway
  enforces this too. The requirement names the step ("Connect it" in Check), and the editor lists
  them ("2 steps need a connection"). The engine refuses to run a placeholder.

**Code**: `gateway/generator/bind.js`, `gateway/generator/claim-triage.js`,
`gateway/generator/refine.js`, `gateway/generator/llm.js` (prompt rule, reference check),
`gateway/admin.js` (`automations/bind`), `packages/workflow-runtime/src/definition.js` (`isPlaceholder`,
requirements), `packages/workflow-runtime/src/interpreter.js` (guard); app: `views/wizard.js` (bind in place),
`views/diagram.js`, `views/step-editor.js`, `views/workflow-editor.js`, `views/workflow-edit.js`.
Tests: `test/workflow.test.js`, `test/refine.test.js`, `test/admin.test.js`,
`../test/unit/form-automations-editor.test.js`, `scripts/smoke.js`, `scripts/browser-smoke.js`.

**Real or mocked**: real, and no AI in binding. The LLM generator's placeholders follow the
prompt rule and were checked live (see the changelog).

**Try it**: Act 1 steps 3 and 4 ([Demo walkthrough](#demo-walkthrough)).

### Workflow diagram, editor, refine and validation

**What it does**

- **Diagram**: dependency-free (DOM boxes over an SVG arrow layer; nothing loaded from a CDN) with
  automatic layout, Trigger and End nodes, an icon and color per step type, and zoom and **Fit**.
  Decision branches are labeled paths that merge back: *Auto-approve* / *Needs adjuster* (from the
  decision's `labels`), then *Approve* / *Reject* / *Request more info* for the review. Shown
  read-only on the automation detail, editable in the wizard, and with the run overlaid in Runs
  and in the wizard's Test step.
- **Editing** (the wizard's Review step, or **Edit workflow** on an automation): the diagram takes
  the full width; click a step to edit it in a panel beside it (open only while it's selected):
  name, status and customer message, an agent step's instructions, MCP tools and error handling,
  connection, recipients and text, review form, review decisions, decision conditions (value,
  operator, compared value, reason; all or any) and branch labels. Less used settings are under
  **More settings** (an agent's input, output, limits and hand-off; an assessment's mode and task;
  a review's assignee and status message), with **Edit as JSON**. The **Trigger** opens the field
  mapping. **+** on an arrow inserts a step there. **↑ Move up** / **↓ Move down** (past the end of
  a branch, the step moves out of it), **Delete step**. The toolbar has **Undo**, **⋯** (**View as
  JSON**, **Reset to generated** or **Revert to saved**, **Generate again**, **Edit the
  description**) and zoom. Field mapping changes share the undo history. The definition stays the
  single source of truth: the diagram and the panel only read it, and each edit produces a new
  definition. Steps that run on the LLM say **AI** (the model is in the header chip and the
  tooltip); *rules (no AI)*, *needs an LLM*, *no AI* and *mock data* stay as they were.
- **Validation**: every edit is checked as `forms-workflow/v1` by
  `POST /admin/automations/validate`; problems are marked on their steps and summarized in the
  wizard's bottom bar ("✗ 2 problems to fix", the list in a popover). Besides the schema, a step
  may only use outputs of steps that run before it, which catches reorders and references between
  branches that exclude each other. **Continue to test** stays disabled until the workflow is
  valid, and the gateway validates again on save.
- **Refine** (**Ask for a change**): a follow-up instruction such as *Auto-approve under $1,500
  instead* is applied to the current definition, so manual edits are kept
  (`POST /admin/automations/refine`). One line says what changed (*Refined by AI* or *Refined by
  rules (no AI)*, the first change before → after, **Details** for every change per step), the
  changed steps are marked in the diagram, and **Undo** reverts it. The rule-based refiner (no AI) understands amount thresholds
  ("under $X"), the review channel ("send review requests by email" / "in Slack"), adding or
  removing the Salesforce case, and stopping customer emails; anything else is reported as not
  handled. With an LLM configured, the LLM refines and the rules are the labeled fallback.
  Refinements are recorded on the automation with labels set by the gateway.
- **Run overlay**: each step shows *done*, *running*, *waiting for a person*, *handed to a
  person*, *failed, continued*, *failed*, *skipped* or *not reached*. The path taken is green; the
  arrow into a running or waiting step is animated; an agent's hand-off to a review is a dashed
  arrow. Agent steps show their tool-call trace ([above](#agent-steps-and-mcp-connections)).
  Clicking a step shows when it started, its duration, what it ran on, its inputs and outputs; a
  decision lists each check with the actual value; a review shows how long the reviewer took. It
  refreshes every 1.5 seconds while the run is live, and shows the definition version the run
  executed. Runs recorded before `50edcaf` have no inputs or outputs, and their branches are
  inferred.

**Code**: `../tools/form-automations/views/diagram.js` (layout, rendering, run overlay),
`views/workflow-edit.js` (pure edit operations), `views/step-editor.js` (side panel),
`views/workflow-editor.js` (editor, validation, undo, refine), `views/runs.js`, `views/wizard.js`,
`views/automations.js`. Server side: `packages/workflow-runtime/src/definition.js` (`validateDefinitionDetailed`),
`packages/workflow-runtime/src/diff.js`, `gateway/generator/refine.js`, `gateway/generator/llm.js` (`refineWithLlm`),
`gateway/admin.js`, `packages/workflow-runtime/src/interpreter.js` (trace), `engine/engine.js` (definition versions).
Tests: `test/workflow.test.js`, `test/refine.test.js`, `test/admin.test.js`,
`test/interpreter.test.js`, `../test/unit/form-automations-editor.test.js`,
`scripts/browser-smoke.js`.

**Real or mocked**: real. The rule-based refiner is deterministic. LLM refinement is tested against
a fake and was verified against Amazon Bedrock (Claude Opus 5.5). With the Fusion stub, runs would show the definition
without step states ([Connecting Workfront Fusion](#connecting-workfront-fusion)).

**Try it**: Act 1 step 5, and Runs after Act 3 ([Demo walkthrough](#demo-walkthrough)). To
see validation, click *Damage assessment* and press **↓ Move down** three times: the steps that use
its estimate are flagged ("uses step "damage" before it runs") and Save is disabled; **Undo** three
times fixes it.

### Progress while generating, refining and testing

Generating with Claude on Bedrock takes 25 to 40 s, so **Generate workflow**, **Generate again**,
**Refine** and **Run test** show a progress panel instead of a disabled button.

**What it does**

- **Real phases only.** The gateway streams what it's doing as it happens (NDJSON, see the
  [Admin API](#admin-api)), and the panel lists each phase with ✓ when it's done:
  - Generate: *Sending your description to the gateway* (the app), *Reading your form's fields*
    (6 fields in …), *Looking up your connections* (counts), then either *Understanding your
    description and choosing steps and connections* (**AI**, "<model> is writing the
    workflow") and *Validating the workflow*, or *Reading your description with keyword rules
    (no AI)*; then *Checking services, connections and required inputs*, and *Drawing the
    diagram* (the app).
  - A failed LLM call shows as its own phase, *The LLM failed (HTTP 400): using the rule-based
    logic (no AI)*, before the rules phase.
  - Refine: *Checking the current workflow*, connections, *Applying your change* (AI) or
    *Matching your instruction with keyword rules (no AI)*, validation, *Comparing with your
    version*, *Updating the diagram*.
  - Test: *Sending the sample and 2 photos*, *The engine started the run*, *Running "<step>"*
    with "N of M steps ran, K skipped" (from the run itself), then *Waiting at "Adjuster
    review"* or *Completed*.
- **Bar**: eases toward completion over the expected time and fills when the answer arrives
  (it never reaches 100% before). The expected time is the average of the last LLM calls in this
  gateway process, or 30 s (generate) and 20 s (refine) before any; it's shown as "usually about
  N s". For a test run, the bar follows the steps that finished.
- **Elapsed time** (m:ss), **rotating tips** (true statements about the product, such as "Services
  you haven't connected yet become placeholders, not gaps", never claims about progress), and a
  **skeleton diagram** while generating. While refining, the diagram is dimmed.
- **Cancel** stops the request, and the gateway aborts the LLM call (no fallback to rules, nothing
  changes). Leaving the page does the same; a result is only applied to the screen it was asked
  from, and Save waits while Generate again runs. For a test run the button is **Stop watching**:
  the run keeps going in the engine, and the panel says so. Starting another test run stops
  following the previous one.
- **On error**: the message and **Retry** (and Dismiss).
- **Fast answers** (the rule-based generator, under 0.4 s) finish before the panel would appear,
  so nothing flashes.
- `prefers-reduced-motion`: no shimmer, sweep, pulse or fades; the bar jumps instead of
  gliding.

**Code**: `gateway/admin.js` (`progressive`: JSON or NDJSON), `gateway/generator/index.js`
(phases, expected time, cancellation), `gateway/generator/llm.js`, `packages/workflow-runtime/src/llm.js` (`signal`),
`lib/node.js` (`serveHandler` streams NDJSON and aborts `request.signal` when the client goes
away); app: `api.js` (`stream`), `views/progress.js`, `views/wizard.js`,
`views/workflow-editor.js`, `form-automations.css`. Tests: `test/admin.test.js`,
`test/llm.test.js`, `test/node.test.js`, `../test/unit/form-automations-progress.test.js`,
`scripts/browser-smoke.js`.

**Real or mocked**: real. Measured on Bedrock (Claude Opus 5.5, demo description, demo
connections): the phases arrive as listed and the answer after about 35 s; cancelling after 4 s
ended the LLM call at 4 s.

**Try it**: Act 1 step 2 with an LLM configured. Without an LLM the rules answer instantly and no
panel shows; to see it anyway, throttle the network in the browser's dev tools (Network → Slow
3G).

### Secrets

**What it does**

- Credentials go in through the admin API and never come back out: connection credentials (MCP
  Bearer tokens and custom header values, REST connector API keys, tokens, Basic user name and
  password, OAuth client ID and secret), and each automation's webhook
  signing secret, engine key and engine webhook URL. Responses carry secret ids and masked values
  only.
- Encrypted at rest with AES-256-GCM under `SECRETS_MASTER_KEY`, each bound to its record id.
  Each connection's drawer shows its credential under **Credentials**, masked, with who stored
  it and when; the header's platform popover opens **All secrets**, every secret with its owner.
  Values can be replaced, never read back.
- Engines never receive stored credentials: they call the gateway's broker routes with their
  engine key, and the gateway injects the MCP or connection credential, only for the connections
  and tools the automation's definition uses. The local engine
  keeps each workflow's webhook secret and engine key encrypted with `ENGINE_MASTER_KEY`.
- Form definitions and DA/EW content hold only the `automationId`, because form JSON is publicly
  readable. `config/automations.json` holds only `env:` references; the gateway refuses literal
  secrets in it.
- Resume tokens are stored hashed, and masked (`resume=••••`) in run traces.

**Code**: `packages/workflow-runtime/src/secrets.js`, `packages/workflow-runtime/src/crypto-box.js`, `gateway/connections.js`,
`gateway/config.js`, `engine/engine.js`. Tests: `test/secrets.test.js`, `test/admin.test.js`,
`test/engine.test.js`.

**Real or mocked**: real; the master key comes from `.env` instead of a secrets manager or KMS.

**Try it**: open the header's platform chip → **All secrets**. Check that a credential isn't stored in clear
text (`npm run smoke:browser` also checks that no secret from `.env` reaches the app's page):

```bash
cd hackathon
grep -c "$(grep '^MOCK_EMAIL_API_KEY=' .env | cut -d= -f2-)" .data/store.json   # prints 0
```

### Workflow runtime package (AWS-ready)

**What it does**

- `packages/workflow-runtime/` holds everything that runs a workflow: the interpreter, agent steps,
  `ai_assess` and `lookup`, MCP and REST tool calls with stored credentials, the per-automation tool
  scope, LLM APIs, definitions, validation and migration. The laptop demo (gateway and engine) and
  the AWS Lambdas use the same code.
- `createWorkflowRuntime()` processes a submission directly: no engine server, no webhook, no
  signed event. It's what the AWS workflow Lambda calls for each queued submission:
  - **idempotent on `submissionId`**: a claim (`exec:{id}`, a conditional put) before anything
    runs, so steps never run twice; a failure before any step ran is retried by the next delivery
    (the claim is taken over once the function's timeout has passed); a run interrupted mid-way
    (past its lease) is marked failed rather than repeated;
  - **resume by submission**: the review form's submission carries `resumeToken` (a hidden field);
    the runtime claims the link once (hashed at rest, expiry) and continues the waiting run;
  - status, public message, history and an audit of tool calls in the gateway's submission
    records, so the status API and the app read them as is;
  - permanent problems (unknown or paused automation, a used or expired link) throw
    `SubmissionRejected`, so a queue consumer drops the message instead of retrying it.
- Stores are injected: memory, files (`.data/`), or AWS: the three DynamoDB tables of the Forms dev
  account ([key layout](#aws-deployment-status)), S3 attachments, and one Secrets Manager secret per
  connection. Runs are trimmed to fit a DynamoDB item, run numbers are atomic counters, and
  credential rotations apply at once ([guarantees](packages/workflow-runtime/README.md#delivery-guarantees)).
- `createRuntimeEngineAdapter()` is the gateway's engine adapter on the runtime: Activate writes
  the definition version into the store the runtime reads (decision D1), test runs execute in the
  runtime. The AWS workflow API uses it; the laptop demo keeps the local engine.

**Code**: `packages/workflow-runtime/src/` (see its [README](packages/workflow-runtime/README.md)):
`runtime.js`, `engine-adapter.js`, `tools.js`, `stores.js`, `aws/dynamodb.js`, `aws/s3.js`,
`aws/secrets-manager.js`, `aws/index.js`; moved there unchanged: `interpreter.js`, `agent.js`,
`steps.js`, `llm.js`, `mcp-client.js`, `rest.js`, `definition.js`, `migrate.js`, `diff.js`,
`expressions.js`, `secrets.js`, `store.js`, `file-store.js`. Tests: `test/runtime.test.js` (the
claims workflow end to end on the file stores), `packages/workflow-runtime/test/`.

**Real or mocked**: the runtime and the stores are real code, written for the resources that exist
in the Forms dev account. They're tested against in-memory fakes of the DynamoDB, S3 and Secrets
Manager clients; nothing has run against AWS yet.

**Try it**:

```bash
cd hackathon
node --test test/runtime.test.js                                  # the claims workflow through the runtime
cd packages/workflow-runtime && npm install && npm test           # AWS stores (fakes), idempotency, resume
```

### AWS workflow Lambda: forms-workflow-service

**What it does**

- The runtime Lambda of the [AWS target](#target-aws): an FSS submission consumer (the consumer
  template's Handler and `SubmissionProcessor`, modeled on the Marketo consumer) whose
  `WorkflowSubmitProcessor` (submit type `workflow`, `config.workflow`) hands each submission to the
  [workflow runtime](#workflow-runtime-package-aws-ready): a new submission starts the automation's
  active workflow; a review form's submission (`resumeToken`) continues the waiting run.
- Triggered by the **SQS event source mapping** (decision D3): `Handler.processRecords()` answers
  `{batchItemFailures}`, stops at the first failure (FIFO), never retries rejections, and a
  wrapper fails the invocation on any other answer so a batch is never dropped by mistake. The
  template's EventBridge polling and single POST still work; a POST can run a **test** of a named
  automation with a shared key.
- Settings from `/helix-deploy/vega/forms-workflow-service` via `@adobe/helix-shared-secrets`; one
  runtime per site (`{ref}--{site}--{org}.aem.page`); files as presigned S3 URLs.

**Code**: `aws/forms-workflow-service/` ([README](aws/forms-workflow-service/README.md): template
changes, results contract, settings, infrastructure, dependencies, DoD status, deploy commands).

**Real or mocked**: real code for the resources in the Forms dev account; tested offline (fakes of
DynamoDB and Secrets Manager, the form's submit configuration stubbed), and **end to end against
the dev resources** with the collector and this consumer running locally
([steps](#local-end-to-end-with-verdaccio-per-create-submission-processor)). Not deployed. The
shared library is `1.7.0-workflow.2` from a local Verdaccio registry (garage.11 + the `workflow`
type, adaptive forms and DA sheets) until the FSS team publishes a build with it.

**Try it**:

```bash
cd hackathon/aws/forms-workflow-service
npm install   # needs the local Verdaccio registry (the FSS shared library with workflow)
npm test      # 35 tests, then the coverage gate (lines ≥ 90, branches ≥ 85)
```

### AWS workflow API: forms-workflow-api

**What it does**

- The gateway's admin API and public routes as a Lambda (helix-universal, served by a Function
  URL because Generate and Refine outlast API Gateway's 30 s limit), on the AWS stores of one site:
  the same gateway code, with DynamoDB, S3 and Secrets Manager underneath and the workflow runtime's
  engine adapter. **Activate** writes the definition version to DynamoDB, where the workflow Lambda
  reads it; **Test** invokes the workflow Lambda asynchronously; the Runs view reads the runs table.
- The site comes from the `x-forms-site` header the app now sends in Experience Workspace
  (`sdk.context`), within `WORKFLOW_SITES`. IMS sign-in as on the laptop.
- Submissions through the Forms Submission Service are named by their SNS message id (a random
  UUID): their status needs no token. Engines without webhooks (the runtime) get no webhook secret
  or engine key on activation.
- `src/streaming.js`: an optional response-streaming handler, so progress arrives live in AWS too.

**Code**: `aws/forms-workflow-api/` ([README](aws/forms-workflow-api/README.md): routes, settings,
the `/helix-deploy/vega/forms-workflow-api` secret's keys, role, deploy commands); gateway changes:
injectable secret store, webhook-less engines, tokenless status for UUID ids, `x-forms-site` in
CORS; the app sends `x-forms-site`.

**Real or mocked**: real code; tested offline against fakes of DynamoDB, S3, Secrets Manager,
Lambda and IMS. Not deployed.

**Try it**:

```bash
cd hackathon/aws/forms-workflow-api && npm install --registry=https://registry.npmjs.org/ && npm test
```

### AWS demo services: mocks and Acme Fraud Check

**What it does**

- The [mock apps](#mock-agents-and-services) (Slack, Email, Salesforce, HubSpot, Acme Policy Admin,
  Ana's inbox) and the customer-owned **Acme Fraud Check** MCP server as two Lambda functions behind
  Function URLs, because a workflow Lambda can't reach the laptop. Same code as on the laptop; a
  small adapter runs a fetch handler behind a Function URL.
- The connections point at their URLs. The workflow API's `DEMO_MOCKS_URL` (not `MOCKS_URL`)
  offers the customer's mock systems (HubSpot MCP, Acme Policy Admin REST) in "Ready to connect",
  with `MOCK_CREDENTIALS_IN` naming the demo secret in the hints. The Slack and email presets stay
  the real services in AWS: `MOCKS_URL` would point them at the mocks, as on the laptop.
- The mock credentials come from one secret (`/helix-deploy/vega/forms-workflow-demo`); each is
  required, since the URLs are public. The inbox stays in memory, so the mocks function runs with
  reserved concurrency 1; every call is also logged to CloudWatch.

**Code**: `aws/forms-workflow-demo-services/` ([README](aws/forms-workflow-demo-services/README.md):
functions, settings, role, deploy commands, connecting them); `agents/acme-fraud-check/handler.js`
(the fraud server's routes, shared by the Node server and the Lambda).

**Real or mocked**: the services are mocks (mock data, no AI); the Lambda packaging is real, tested
offline with Function URL events. **Deployed** in the Forms dev account on 2026-12-11:
- mocks (and the inbox page): https://jj7qpa7wplc55g6z3thczcnp3e0jfujv.lambda-url.ap-south-1.on.aws/
- Acme Fraud Check: https://yi2maasirmmby3xbtclyqbhabm0nvrin.lambda-url.ap-south-1.on.aws/mcp

Checked after the deploy:
- `/health` answers;
- MCP `tools/list` works with the credential and answers 401 without it;
- HubSpot MCP and Acme Policy Admin answer with their credentials;
- the inbox loads.

**Try it**:

```bash
cd hackathon/aws/forms-workflow-demo-services
npm test          # both handlers through Function URL events
npm run package   # the zip both functions deploy
```

### Local + dev AWS: `npm run local:aws`

**What it does**

- One command runs the FSS path for workflow forms with the changed services on the laptop and
  everything else in the Forms dev account ([architecture](#2-local--dev-aws-npm-run-localaws)):
  - a local edge (`:3100`) in place of Fastly;
  - the patched collector (`:3106`);
  - the workflow service (`:3101`) with a polling loop in place of the event source mapping;
  - the workflow API (`:3103`) on the dev stores;
  - the mock apps (`:3104`) and Acme Fraud Check (`:3105`);
  - the site and app code (`:3107`, and `:3000` for Experience Workspace when it's free).
- Ports don't overlap `npm start`'s.
- It installs the shared library from Verdaccio only when it's missing, and prints the URLs.
- `--seed` adds the demo to the dev tables: the policy table, four connections (one secret each)
  and `auto_claims_fnol`, activated. It skips what exists.
- `--cleanup` lists, and `--cleanup --yes` deletes, everything of the site in the dev account.
- It refuses to start while the deployed workflow service's event source mapping on the same
  queue is on ([switching](#switching-between-the-cloud-and-localaws)).
- `npm run aws:connections -- local|cloud [--yes]` moves the demo's mock connections between the
  laptop's mocks and the demo services' Lambdas (through the API's own code; secrets updated in
  place).
- The local services take their settings from the dev secrets (read once at start, never logged),
  and the children don't inherit `hackathon/.env`'s LLM settings.
- Test runs from the app go to the workflow service over HTTP (`WORKFLOW_SERVICE_URL`), as the
  Lambda invocation would.
- A browser is switched to this stack once, with `?workflow-env=local` on a form page (printed by
  `local:aws`); the DA content isn't changed. `?workflow-env=prod` switches the browser back.

**Code**:
- `scripts/local-aws.js`: the edge, the children, polling, seed and cleanup.
- `scripts/aws-connections.js`: the mock connections, local or cloud (test:
  `test/aws-connections.test.js`).
- `aws/forms-workflow-api/scripts/local.js`: the API on the AWS stores, and tools for the dev
  tables (FSS cache, seeding, cleanup).
- `scripts/local-aws-smoke.js`, `scripts/da-seed.js`.
- Tests: `test/local-aws.test.js`, `test/da-seed.test.js`.

**Real or mocked**:
- Real: the collector, the workflow service and the API (the Lambdas' code), and every AWS
  service.
- Local stand-ins: the edge for Fastly; the polling loop for the event source mapping; the mock
  apps and Acme Fraud Check.

**Try it**: [Test the full flow locally](#test-the-full-flow-locally).

### Engine and interpreter

**What it does**

- A generic interpreter runs `forms-workflow/v1` definitions: `update_status`, `ai_assess`,
  `lookup`, `agent` (LLM tool-use loop over MCP, [above](#agent-steps-and-mcp-connections)),
  `call_action` (one REST action, no LLM, [above](#custom-rest-connectors-and-call_action-steps)),
  `decision`, `human_review` (waits for the review form, continues on `submission.resumed`). Old
  `notify` and `create_record` steps of runs that started before the
  [REST presets](#rest-presets-slack-email-and-salesforce) are migrated as they run. See
  [Workflow definitions](#workflow-definitions).
- The local engine has a management API (`/api/workflows/{id}`: create or update, activate,
  deactivate, test; `/api/runs`), one signed webhook per workflow (`/webhooks/{id}`) plus
  `/webhook` for the pre-configured automation. It verifies signatures, keeps run history and up to 20 definition versions per workflow, and lists
  executions at http://localhost:8790/. Duplicate deliveries aren't run twice.
- Each run records a trace: per step, the status, what it ran on, inputs, outputs, the branch
  taken, the duration, how long a review waited, and for agent steps every tool call (updated
  while the agent works), the model and turns, the error and the hand-off.
- The gateway talks to engines through an adapter: `createWorkflow`, `updateWorkflow`, `activate`,
  `deactivate`, `testRun`, `listRuns`, `getRun`. `ENGINE_TYPE` selects `local` (default, over the
  management API above; workflow secrets encrypted with `ENGINE_MASTER_KEY`) or `fusion` (a
  documented stub).

**Code**: `packages/workflow-runtime/src/interpreter.js`, `packages/workflow-runtime/src/agent.js`, `engine/engine.js`, `packages/workflow-runtime/src/steps.js` (assessment and lookup),
`engine/server.js`, `packages/workflow-runtime/src/definition.js`, `packages/workflow-runtime/src/expressions.js`, `gateway/engines/index.js`,
`gateway/engines/local.js`, `gateway/engines/fusion.js`, `workflows/claims-triage.json`. Tests:
`test/interpreter.test.js`, `test/engine.test.js`, `test/workflow.test.js`.

**Real or mocked**: the interpreter and the local engine are real, standing in for Workfront
Fusion. The Fusion adapter is a stub ([Connecting Workfront Fusion](#connecting-workfront-fusion)).

**Try it**: after a run, open http://localhost:8790/, or list runs over the management API:

```bash
cd hackathon
curl -s -H "authorization: Bearer $(grep '^ENGINE_ADMIN_KEY=' .env | cut -d= -f2-)" http://localhost:8790/api/runs
```

### Mock agents and services

Everything here is a mock with deterministic behavior and no AI. The MCP servers speak MCP
Streamable HTTP (`initialize`, `tools/list`, `tools/call`) and need `Authorization: Bearer <token>`.
Calls made by the wizard's **Test** carry a test flag (`_meta`), and the mocks mark them [TEST].

| Mock | Where | What it does |
|---|---|---|
| Acme Fraud Check | `agents/acme-fraud-check/`, http://localhost:8791/mcp (`ACME_FRAUD_API_KEY`) | Stand-in for the customer's own MCP server. Tools: `check_claim_fraud {policyNumber, incidentDate, amount, photoCount, description}` → `{decision, confidence, riskScore, findings, nextAction, summary}`; `get_claim_history {policyNumber}`; `get_policy {policyNumber}`. Risk score from: the watchlist policy `P-66666` (which also has 2 claims in the last 12 months), no photos, an amount over $10,000, a missing or future incident date, an incident more than 90 days ago. Result `low_risk` (0.91, `continue`), `medium_risk` or `high_risk` (`needs_human`). The demo claim gives `low_risk`, 0.91. |
| HubSpot | http://localhost:8792/hubspot/mcp (`MOCK_HUBSPOT_TOKEN`) | `search_contacts {query}`, `create_contact {email, firstname, lastname, …}` (fails on a duplicate email; test calls aren't kept). Pre-seeded contact `sam.lee@example.com`. For the "add a new third party" moment in Act 1. |
| Slack, Email, Salesforce MCP | http://localhost:8792/slack/mcp, `/email/mcp`, `/salesforce/mcp` (`MOCK_SLACK_WEBHOOK_TOKEN`, `MOCK_EMAIL_API_KEY`, `MOCK_SALESFORCE_TOKEN`) | `post_message`, `list_channels`; `send_email`; `create_case`, `create_record`. Offered under **Connections → Available** and **Add connection**. |
| Acme Policy Admin | http://localhost:8792/policy-admin/v1 (`x-api-key: MOCK_POLICY_ADMIN_KEY`) | The insurer's core policy system: a REST API with **no MCP server**, for the custom REST connector moment. `GET /policies/{policyNumber}` (the policy table's rows plus `coverage` and `currency`; 404 when unknown), `POST /claims/{claimId}/notes {text, author?, policyNumber?}` → 201. Every call is listed in the inbox's "Acme Policy Admin" column (method, path, status, TEST). Offered under **Connections → Available** and **Add connection**; its sample cURL commands appear in the connector's import box. |
| Mailtrap-style email API | http://localhost:8792/api/send/{inboxId} (`Authorization: Bearer MOCK_EMAIL_API_KEY`) | Same request shape as Mailtrap's sandbox send: `{from: {email, name?}, to: [{email}], subject, text}` → `{success: true, message_ids}`; 401 without the key, 400 without from, to or subject. The email appears in the inbox's Email column (from "Mailtrap-style API"). For the "any API from one cURL command" moment. |
| Slack, email, Salesforce APIs | `mocks/`, http://localhost:8792 | The Slack Web API's `chat.postMessage` (`/slack/api/chat.postMessage`, Bearer `MOCK_SLACK_WEBHOOK_TOKEN`; a `<url\|label>` link in the text is shown as a button), an HTTP email API (`/email/v1/send`) and Salesforce REST sObject create (`/salesforce/services/data/v60.0/sobjects/{object}/`), used by the [REST presets](#rest-presets-slack-email-and-salesforce). Requests with `X-Adobe-Forms-Test: true` are marked [TEST]. |
| Inbox | http://localhost:8792/ | Ana's view of everything the mocks received: Slack messages with review links, emails, Salesforce cases, HubSpot contacts and Acme Policy Admin calls, with the tool that made each and [TEST] marks (`/api/messages` as JSON). Kept in memory, so it's cleared when the services restart. |
| Demo connections | `scripts/seed.js` | On every start, creates the Slack, Email and Salesforce REST presets (pointing at the mocks) and the **Acme Fraud Check** MCP connection ("connected by Acme admin") through the admin API, so their credentials go through the secret store, and discovers the MCP tools. Existing connections are left alone. HubSpot and Acme Policy Admin aren't seeded: you add them in Act 1. |
| Policy table | `demo/data/policies.json` | Lookup table: `P-88231` (Maya, active, $500 deductible), `P-10442` (active, $250), `P-66666` (active; on the fraud check's watchlist), `P-30017` (lapsed). |
| Damage estimator | `packages/workflow-runtime/src/steps.js` | Used by `ai_assess` when no LLM is configured or the call fails: prices keywords in the description (bumper $2,200, tail light $1,200, windshield $450, mirror $350, door $900; otherwise $800). Photos aren't analyzed. Labeled "Rule-based estimator (no AI)". |
| Scripted test LLM | `scripts/scripted-llm.js` | **Tests only**, never used by `npm start`. A deterministic stand-in labeled `scripted-test-llm`: in agent steps it calls every allowed tool once with arguments taken from the input by name, then submits a result copied from a tool result that has a decision. Generation requests get HTTP 400. `npm run smoke` and `npm run smoke:browser` run it as an OpenAI-compatible server. |
| Demo forms and pages | `demo/` | Claim form (`forms/claim.json`, `claim.html`), review form (`forms/review.json`, `review.html`), sample photos (`photos/`), an index page at http://localhost:3001/hackathon/demo/. |
| Claim PDF | — | Not built; the generator says so when asked. |

**Try it**: **Connections → Acme Fraud Check → Test a tool**, or call the MCP server directly:

```bash
cd hackathon
curl -s -X POST http://localhost:8791/mcp \
  -H "authorization: Bearer $(grep '^ACME_FRAUD_API_KEY=' .env | cut -d= -f2-)" \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"check_claim_fraud","arguments":{"policyNumber":"P-66666","incidentDate":"2026-12-01","amount":900,"photoCount":0}}}'
# {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\"decision\":\"high_risk\",…"}],…}}
```

### AI labeling

Nothing is presented as AI unless an LLM actually ran.

- The app header shows "No LLM: rule-based, no AI" or the configured model.
- Generated workflows carry **Generated by rules (no AI)** or **Generated by AI** (model and host).
  When the LLM call failed and the rules were used, they also say **LLM failed (HTTP 400) → rules**.
- Refinements carry **Refined by rules (no AI)** or **Refined by AI**. Both labels are set by the
  gateway, never by the client, and an undone refinement isn't credited.
- In the diagram, an assessment step says **rules (no AI)** unless an LLM is configured (then
  `AI: <model>`, plus `rules if it fails` only for tasks that have rule-based logic); in a run it
  shows what actually ran, including **LLM failed → rules (no AI)**.
- Each run step records what it ran on: `Rule-based estimator (no AI)`, `AI: <model> via <host>`,
  `LLM failed (timeout) → Rule-based estimator (no AI)`, `Mock data table …`, `No LLM configured`.
  The review form shows the assessment's as "Assessment made by".
- `call_action` steps (REST actions) say **no AI** on the node: they make the same request every
  time.
- Agent steps never fall back to rules: the node says `AI: <model>`, or **needs an LLM** when
  none is configured; a run that couldn't use the LLM says **no LLM** or the error, and hands the
  run to a person (or follows `onError`).
- The claim tracker's step is "Automated review", which is true either way.

**Code**: `../tools/form-automations/dom.js` (`generatorBadge`, `sourceBadge`),
`views/diagram.js` (`assessLabel`), `views/workflow-editor.js` (`refinedBadge`), `packages/workflow-runtime/src/steps.js`
(`RULES_SOURCE`), `gateway/admin.js` (server-set `generatedBy` and refinements).

**Try it**: the header's platform chip and its popover, the banner after **Generate
workflow**, the chip on *Damage assessment* in the diagram, the step details in Runs, and the
"Assessment made by" field on the review form. To see the AI labels, [enable an
LLM](#enabling-a-real-llm).

## Changelog

### Target architecture: Conductor OSS as the recommended engine (docs only, 2026-12-15)

- [Target architecture](#target-architecture-the-workflow-engine-at-scale-proposal) rewritten. The
  recommended production engine is now a Conductor-style state machine with a queue per kind of
  work, run on Conductor OSS, instead of Lambda durable functions. The section covers how it works
  (decider, task queues, sweeper, PostgreSQL, worker pools per task type), how our
  `forms-workflow/v1` steps map to Conductor tasks, a claim end to end, how it scales, hosting,
  risks and costs, the alternatives considered (Lambda durable functions, Step Functions, Temporal,
  a self-built Conductor-style engine), the fallbacks (Step Functions as the managed option), the
  stop-gap for today's engine, and where the ideas come from. Two Mermaid diagrams.

### Target architecture: the workflow engine at scale (docs only, 2026-12-15)

- New section [Target architecture](#target-architecture-the-workflow-engine-at-scale-proposal),
  a proposal (not implemented): what the engine must handle at scale, a reference architecture
  common to every option (FSS ingestion, a tenant-fair queue, LLM and connector gateways, a task
  service for reviewers, run state with read models), four engine-core options (A: Lambda durable
  functions, B: Step Functions, C: a self-built queue engine, D: Temporal), a comparison, the
  recommendation (A, with B as the fallback, and a stop-gap for today's engine) and where the ideas
  come from, with public links. Six Mermaid diagrams. Superseded the same day: the recommendation
  is now Conductor OSS (see the entry above).

### Architecture: the permanent submit path (docs only, 2026-12-14)

- Ways to run, Overview (Target: AWS, AWS deployment status), Architecture and Production mapping
  describe the permanent path: form block → `forms.adobe.com` (Fastly: multipart, `x-message-id`,
  `/adobe/forms/af/workflow/*` routed to the workflow API) → the shared FSS collector with
  `workflow` registered as a submit type in `aem-forms-shared` (files to S3) → SNS
  `form-submission.fifo` (`submit-route` = `workflow`) → the workflow queue → the workflow service.
- The deployed collector's resources moved from the Overview's status table to
  [Run in the cloud](#run-in-the-cloud).

### DA forms back to inline JSON; the sheets removed (checkpoint, 2026-12-14)

- **`da:seed`** creates `/forms/claim` and `/forms/review` as DA documents with the adaptive form
  JSON inline in a form block (`<pre><code>`), in the shape AEM Forms authors use in DA
  (`adaptiveform`, `metadata`, `title`, `action`, `thankYouMsg`, `items`, `properties`; indented).
  `fd:submit` names the automation and the tracker's wording: claim `{"actionName": "workflow",
  "workflow": {"automationId": …, "statusLabels": {"processing": "Automated review", "completed":
  "Approved"}}}`, review `{"workflow": {"resumeOnly": true, "statusLabels": {"completed":
  "Decision recorded"}}}`. Definitions in `scripts/da-forms.js`.
- The review form gets back what the sheet couldn't show: rich-text headings, the photos as links
  (a `rules.value` on a rich-text field builds them from the prefilled `photoLinks`), and currency
  (`displayFormat: "currency/USD"`).
- **Migration**: `--force` replaces the pages that linked the sheets, keeping the automation the
  claim sheet names, and publishes the documents when the sheets were published.
  `--remove-sheets` then deletes in DA, unpublishes and removes from preview `/forms/claim.json`,
  `/forms/review.json`, `/forms/claim-sheet.json` and `/forms/claim-sheet-page`, in that order
  (admin.hlx.page refuses to unpublish while the source exists; only once both documents hold the
  form inline). `--only-remove` does only the removal. `--dry-run` prints the plan offline.
- **`npm run aws:forms`** (new): points the site's automations whose form is a removed sheet at
  its document (`form.path` `/forms/claim.json` → `/forms/claim`) and drops the sheets' FSS cache
  entries; a dry run unless `--yes`.
- **App**: DA documents are known by their page path (`/forms/claim`, as FSS and automations name
  them), listed as **Document**; Activate and Delete read and write `/forms/claim.html`, and keep
  the JSON indented. Sheet forms stay supported in the app and the form block.
- **Smokes**: `smoke:ew` migrates a stand-in of the sheet layout and checks the removal, Activate
  and Delete on the inline document, a sheet form, and the inline page rendering; `smoke:cloud`
  and `smoke:local-aws` expect the inline forms (headings, the photo as a link, the estimate as
  currency) and the tracker's wording. `smoke:cloud` first checks that `/forms/claim` names
  `auto_claims_fnol`, so it never submits to another automation on that form.

### Delete an automation (checkpoint, 2026-12-14)

- **Delete…** in each row's ⋯ menu and on the automation's page, for drafts and paused automations;
  disabled with *Pause it first* while active. The confirmation names the automation, its form,
  its runs, and how long their history stays.
- `DELETE admin/automations/{id}`: refuses active ones (409); deletes the engine workflow and every
  version (AWS: `ACTIVE`, each `VERSION#`), its own secrets, an unshared generated draft, then
  `META`. Runs and review links stay until they expire, stamped with its name. The local engine
  adapter calls its existing `DELETE /api/workflows/{id}`; the runtime's `definitions.remove` now
  removes every version, not only the activated record.
- The app clears the form if it still submits to the deleted automation (sheet: empty
  `AutomationId`, previewed and published; document: no `automationId`, previewed); a form bound
  elsewhere is left alone. **Runs** shows a deleted automation's runs under its name, marked
  *deleted*.
- The session reports `retentionDays` (`RECORD_TTL_DAYS`; null on the laptop).
- The cloud API was redeployed for this (version 7, same URL).

### Step inputs: form fields from a list (checkpoint, 2026-12-14)

- A step's **Inputs** come first in its panel, one dropdown per input: the form's fields by label,
  earlier steps' outputs, the submission, **Type a value…**, or **Advanced: template…** (the only
  place template syntax shows). `{{ input.email }}` round-trips to *Email*; anything else stays a
  template, unchanged. Used by REST action steps and agent inputs.
- **Auto-map** when an action is bound: an empty input gets the one form field that obviously
  matches by name (`to` → *Email*, `name` → *Full name*); values are never overwritten; two
  matches leave it empty.
- After a cURL import or a manual REST connector: *"You'll map these to form fields in each
  automation that uses this action."* under **Values in the request**.
- An app-made step name follows a new connector or action (*create email in Resend*).
- Frontend only. `views/input-mapping.js` (new), `views/step-editor.js`, `views/workflow-editor.js`,
  `views/wizard.js`, `views/rest-connector.js`, CSS. Tests:
  `../test/unit/form-automations-input-mapping.test.js`, `smoke:browser`.

### Runs by outcome (checkpoint, 2026-12-14)

- The Automations list said *2 · 1 done (50% success)* for two successful cloud runs, one approved
  and one rejected by the adjuster. It now says *2 finished · 1 approved · 1 rejected (100%
  succeeded)*: finished runs by outcome, then waiting, running and failed ones when there are any;
  the rate is about runs (failed or not), not outcomes.
- The gateway's run stats add `finished` and `outcomes` (`decision.outcome`, else the final status);
  the existing counts stay. With an older gateway, the app shows *completed* and *rejected*. The
  cloud API has it since version 6 (helix-deploy's API Gateway permission removed again).
- **Runs**: the `rejected` badge is neutral (it was red, like `failed`), with a tooltip.
- Code: `gateway/admin.js` (`runStats`, `runOutcome`), `views/run-stats.js` (new, `describeRuns`),
  `views/automations.js`, `dom.js`. Tests: `test/admin.test.js`,
  `../test/unit/form-automations-run-stats.test.js`.

### Import from cURL: Resend's own sample, and the values in the request (checkpoint, 2026-12-14)

- **`$'…'` quoting**: the parser reads bash ANSI-C quoting with its escapes (`\n`, `\t`, `\'`,
  `\"`, `\\`, `\xHH`, `\uHHHH`, `\UHHHHHHHH`, octal), as in Resend's docs and browsers' "Copy as
  cURL (bash)". Before, Resend's sample gave "The data is neither JSON nor form fields" and no body.
- **Values in the request**: the action editor lists every path, query and body value (nested and
  array items too) with its sample and **Filled in per automation** or **Fixed**; it replaces the
  "Make parameter" chips. The import fills in recipients, subject and content by default and keeps
  the sender fixed (`fillInByDefault`), with the sample as the parameter's example (not a
  default), so a step must give each value. **✎** renames a parameter.
- A `call_action` step's inputs show each parameter's sample, and the wizard's bar names the step
  that still needs values (*“Email the claimant” needs values for html*) with **Fill in**.
- Code: `packages/workflow-runtime/src/rest.js`, `views/curl-params.js`, `views/rest-connector.js`,
  `views/step-editor.js`, `views/wizard.js`, `views/wizard-model.js`. Tests: `test/rest.test.js`
  (`$'…'` with `\n`, `\'` and `\u`; Resend's exact sample), `test/admin.test.js`,
  `../test/unit/form-automations-curl-params.test.js`, `../test/unit/form-automations-wizard.test.js`,
  `smoke:browser`.
- The parser runs on the gateway: the cloud API was redeployed (version 5, same URL); helix-deploy's
  API Gateway permission was removed again.

### New automation wizard, Option A v2 "Guided" (checkpoint, 2026-12-14)

- The wizard has three steps, **Describe → Review → Test and activate**, with the stepper centered
  on its own row and a **sticky bottom bar**: one status line (the old Check step, live) and the
  one primary action. No right rail; the diagram takes the full width and the window's height
  (1,392 px wide at 1440×900, no page scroll on Describe, Review and Test).
- Describe: one card. Form rows show the name and a Sheet / Document / Form JSON pill; the selected
  row shows its path, field count and the automation it replaces. Sheets that can't submit to a
  workflow are one line with **Why?** (`sheetWorkflowProblem`, the checks Activate does). **Try an
  example** links, a one-line hint for services that aren't connected, and **Options** (generator,
  reviewers' form) closed.
- Review: the **Generated by** pill (how it was made, what it understood, notes) and **Ask for a
  change** on one row; a refinement is one line with **Undo**; the field mapping is on the
  **Trigger** (**Map fields** in the bar); the toolbar is Undo, ⋯ and zoom; less used step
  settings are under **More settings**. Steps say **AI**, with the model in the header and the
  tooltip.
- **Connect in place**: **Connect *service*** opens the Connections tab's Add connection form over
  the wizard (`connectInPlace` in `views/connections.js`) and binds the placeholder right after,
  without the round trip through Connections.
- Drafts are **saved after generating and after each valid change**; a live automation is never
  saved silently: **Publish changes** asks first and names the new version.
- Test and activate: the sample in one line with **Edit** (fields, scenarios, photos, JSON); the
  result in one line with **Details** and **Open in Runs**; **Activate** confirms what it will do
  and which automation it replaces before doing it; then one **Active** line with **Watch runs**.
- Frontend only; the gateway API is unchanged. `views/wizard.js` (rewritten), `views/wizard-model.js`
  (new: steps, the bar's status, the services hint, the sample, the test's one-line result),
  `views/workflow-editor.js` (canvas, toolbar, ask row), `views/diagram.js` (clickable Trigger,
  compact AI chips and run legend), `views/runs.js` (canvas run view), `views/step-editor.js`
  (More settings), `views/connections.js`, `api.js` / `ew.js` (unusable sheets).
- Tests: `test/unit/form-automations-wizard.test.js` (new), `test/unit/form-automations-ew.test.js`;
  `smoke:browser` and `smoke:ew` follow the new flow (connect over the wizard, the Trigger's
  mapping, the bar's states, editing a live automation without publishing). `smoke:ew` also
  expects the cloud deployment as the form block's default since `WORKFLOW_CLOUD` was set.
- Every element of the old wizard has a place in the new one (the design's IA map), except: the
  Check step's list of ✓ items (the bar shows only what's missing, first kind first), and the
  run summary panel beside a test run (the run number is in the legend, durations on the nodes,
  the rest under **Details** and in Runs).

Newest first. Each change on this branch adds an entry in the same commit; since a commit can't
contain its own hash, `git log -- hackathon/README.md` shows which commit added an entry.

### The app in Experience Workspace reaches the cloud API (fix, 2026-12-11)

- In da.live (`?ref=agentic-forms`) the app said "The workflow gateway is unreachable". da.live
  runs it in an iframe on `{ref}--{site}--{org}.preview.da.live`, an origin the API's
  `CORS_ALLOWED_ORIGINS` didn't allow: its preflight answered 204 without
  `access-control-allow-origin`.
- After approval: `https://*.preview.da.live` added to the API's origins (`params-dev.env`, its code
  default, and `local:aws`'s API), and the API redeployed (version 4, same URL). helix-deploy's API
  Gateway permission was removed again.
- Checked: preflights and the 401 from that origin now carry `access-control-allow-origin`; other
  origins are unchanged.
- Nothing else the app calls has this allowlist. The collector and the mocks are called by the
  forms on aem.page, not by the app; DA's and AEM's admin APIs aren't ours.
- `smoke:cloud` checks the API's CORS for that origin, and `--checks` runs only the checks.

### Run in the cloud (docs, 2026-12-11)

- A new [Run in the cloud](#run-in-the-cloud) section:
  - what's deployed;
  - the steps for Raj, Maya and Ana with no laptop;
  - real email with Resend through Import from cURL;
  - real Slack through the existing connection;
  - the teardown, in order.
- Known gaps, noted there: Slack's HTTP 200 `"ok": false` isn't treated as a failure; Maya's
  tracker isn't restored on reload; SVG photos aren't sent to the LLM, and there's no JPG or PNG
  demo photo yet.
- `npm run smoke:cloud` passed on the pushed code too (run #1060). A manual run from
  `/forms/claim-sheet-page?workflow-env=cloud` (run #1059) also succeeded.

### Workflow forms default to the cloud; cloud smoke test (checkpoint, 2026-12-11)

- `WORKFLOW_CLOUD` in `blocks/form/constant.js` holds the collector's and the workflow API's
  Function URLs, so this branch's workflow forms submit to the cloud with no switch, and the app
  uses the cloud API by default. `?workflow-env=local` still switches a browser to `local:aws`.
  The workflow and app unit tests pin the forms.adobe.com and local defaults.
- `npm run smoke:cloud` (new): the whole flow against the cloud deployment. Passed with
  `--local-code` (runs #1057 and #1058: In review after about 25 s, approved, the mock email and
  Salesforce case; its test items deleted). The first pass counted Node deprecation warnings
  (DEP0005, DEP0040, which Lambda logs as ERROR) as errors; they are listed apart now.

### Cloud consumer on, connections on the cloud mocks (checkpoint, 2026-12-11)

- After approval, in the Forms dev account:
  - the workflow API redeployed (version 3) with `DEMO_MOCKS_URL` and `MOCK_CREDENTIALS_IN`, and
    helix-deploy's API Gateway permission removed again;
  - the connections `slack`, `email`, `salesforce` and `acme-fraud-check` moved to the demo
    services' Lambdas with the demo secret's credentials (their 4 secrets updated in place), and
    Acme Fraud Check's 3 tools rediscovered there. `resend` and the policy table weren't touched;
  - the event source mapping enabled, after checking the queue was empty.
- `npm run aws:connections -- cloud|local [--yes]` (new) moves the mock connections, through the
  API's own code.
- `local:aws` refuses to start while the mapping is on; the README explains switching both ways.

### "Ready to connect" in AWS (2026-12-11)

- The workflow API's new `DEMO_MOCKS_URL` setting offers HubSpot MCP and Acme Policy Admin (the
  customer's mock systems on the demo Lambda) while the Slack, email and Salesforce presets stay the
  real services. `MOCKS_URL`, the laptop demo's setting, still points everything at the mocks.
- The mock Slack, email and Salesforce MCP servers are offered only with `MOCKS_URL`.
- Credential hints name `MOCK_CREDENTIALS_IN` (in AWS: the demo secret), else `hackathon/.env`.
- Deployed with phase 4 (`aws/forms-workflow-api/env/params-dev.env`).

### Workflow Lambda, workflow API and the FSS collector with the workflow submit type deployed in the Forms dev account (checkpoint, 2026-12-11)

- After approval, in the Forms dev account:
  - `vega--forms-workflow-service` (alias `0_1_0`) and its SQS event source mapping, created
    disabled;
  - `vega--forms-workflow-api` with a Function URL;
  - `vega--forms-workflow-collector` with a Function URL;
  - the collector's settings secret and three log groups with 14-day retention.
- URLs: [AWS deployment status](#aws-deployment-status) and [Run in the cloud](#run-in-the-cloud).
- The collector's Function URL adapter (`aws/forms-workflow-collector/`) runs the edge logic shared
  with `local:aws` (now `lib/fss-edge.js`), then the collector in process. It serves only this
  site's forms.
- `src/adapter.js` in the service and the API: helix-universal's adapter without its secrets
  plugin. That plugin reads the shared `/helix-deploy/vega/all`, which our roles may not read: the
  first deploy answered 500, and the redeploy (version 2) fixed it.
- helix-deploy's API Gateway invoke permission was removed from each alias: it was added
  although no route is created.
- Checked:
  - API: 401 without a token, 404 for an unknown submission, CORS for aem.page;
  - collector: CORS for aem.page only, 403 for another site's form;
  - workflow Lambda: health check 200, its secret loaded.

### Demo services deployed (checkpoint, 2026-12-11)

- After approval, in the Forms dev account:
  - the secret `/helix-deploy/vega/forms-workflow-demo` (six random mock credentials);
  - Lambda `forms-workflow-demo-mocks` (reserved concurrency 1) and
    `forms-workflow-demo-acme-fraud`, with public Function URLs and both permissions;
  - their log groups, with 14-day retention.
- URLs: [AWS deployment status](#aws-deployment-status).
- Import from cURL handles Resend's `"to": ["…"]`: Make parameter on the element (unit test).

### IAM roles for the workflow consumer, API, demo services and collector (checkpoint, 2026-12-11)

- Created, after approval:
  - `vega-service-role-forms-workflow-consumer`, `-api`, `-demo` and `-collector`;
  - one customer-managed policy each, from the repository's JSON;
  - tags `project=forms-workflow`, `env=dev`.
- New `aws/forms-workflow-collector/`: the collector's role (limited to this site's FSS cache
  entries and uploads).
- Next phases: [deployment status](#aws-deployment-status).

### Published sheets on pages, no page metadata (checkpoint, 2026-12-11)

- `da:seed`:
  - creates the claim and review forms as DA sheets, `/forms/claim.json` and
    `/forms/review.json`, previews and publishes them;
  - the pages `/forms/claim` and `/forms/review` hold only a form block linking the sheet;
  - no page metadata; `--mode` and `--sheet` are gone;
  - `--force` replaces older pages with the form JSON inline, and a new sheet keeps the automation
    such a page named.
- Form block endpoints without page configuration:
  - the default is FSS-style to `forms.adobe.com`, with status from `/adobe/forms/af/workflow/`;
  - or the project's cloud deployment, once `WORKFLOW_CLOUD` in `blocks/form/constant.js` names
    its Function URLs (empty until the deploy);
  - one-time browser switch: `?workflow-env=local` (`npm run local:aws`), `gateway`
    (`npm start`), `cloud`, `prod`; loopback only, kept in localStorage, with a "Test mode" note;
  - page or bulk metadata still overrides, and a page that names a gateway uses gateway mode (the
    laptop demo's pages).
- Sheet forms:
  - an optional `workflow-labels` tab renames the tracker's steps;
  - radio and checkbox groups are sent under their own name;
  - a sheet `radio-group` no longer crashes the block (`util.js` assumed `fd.properties`).
- App:
  - lists a page's linked sheet once, under the sheet's path, with the page as its link;
  - Activate on a sheet previews and publishes it;
  - the workflow API defaults to `WORKFLOW_CLOUD.api` when set.
- Dev server: delivers DA workbooks like AEM (the `default` tab, `?sheet=`).
- Tests:
  - `smoke:ew` seeds the published sheets, activates the claim sheet and an inline document, and
    renders the linking page through the switch;
  - `smoke:local-aws` switches its browser with `?workflow-env=local`.
- Checked live on the Forms dev account:
  - before this change, the sheet claim (`smoke:local-aws -- --sheet`, run #1050);
  - with this change and the older inline pages, the switch and backward compatibility (run
    #1052).

### DA sheet forms (checkpoint, 2026-12-10)

- Workflow forms can be DA sheets ([authoring, A vs B](#authoring-workflow-forms-in-da)): a form
  tab `default` plus a `submit-action-workflow` tab (`Id | AutomationId`, or `ResumeOnly`).
  Embedded-JSON forms keep working.
- Shared library (both patches, a second commit each):
  - `workflowConfigurationBuilder` in the DA-sheet builder map, and
    `WorkflowValidator.validate()` for the rows;
  - `config.workflow` has the same `[{automationId}]` shape as for adaptive forms;
  - published as `1.7.0-workflow.2` to the local Verdaccio; the workflow service and `local:aws`
    pin it.
- Collector patch: a test for a DA sheet workflow form on a cache miss.
- Form block:
  - a sheet form whose submit row's Action isn't a SharePoint or Google sheet reads
    `?sheet=submit-action-workflow`;
  - with a row there, it uses the workflow action (FSS or gateway mode), submits multipart with
    its files, and supports review links (prefill, hidden `resumeToken` in FSS mode).
- App:
  - lists DA sheet forms (badge "Sheet", fields from the rows);
  - Activate writes the `submit-action-workflow` tab and previews the sheet;
  - sheets that aren't forms, or that send to another spreadsheet, are refused.
- `da:seed --sheet`: `/forms/claim-sheet` and its page `/forms/claim-sheet-page`.
- `auto_claims_fnol` allows `/forms/claim-sheet`.
- Workflow service: a test for a sheet form's flat data and its photos.
- `smoke:ew` activates the sheet form; `smoke:local-aws -- --sheet` submits it.

### Local + dev AWS in the browser (checkpoint, 2026-12-10)

- `npm run local:aws` ([Ways to run](#ways-to-run)): the local edge, the patched collector, the
  workflow service with a polling loop, the workflow API on the dev stores, and the mocks.
  - `--seed` adds the demo to the dev tables.
  - `--cleanup` lists, and `--cleanup --yes` deletes, the site's items.
- Form block FSS mode (`workflow-submit=fss`):
  - posts to `{collector}submit/{base64 path}`;
  - tracks `x-message-id` on the workflow API (Received until the message arrives);
  - a review form sends its `resumeToken` as a hidden field.
- App: **Platform ▾ › Gateway** (Change, Use the default).
- `da:seed --mode fss|gateway` switches the DA forms' metadata and keeps their definitions.
- Workflow API: test runs go to the local workflow service (`WORKFLOW_SERVICE_URL`).
- Workflow service: af-core file references (`{name, size, mediaType}`) are linked to the stored
  files.
- Collector patch: af-core file parts (`/{field}/{fileName}`) map to their field.
- Status without a token accepts any UUID-shaped id, since SNS FIFO message ids are version 5.
- `npm run smoke:local-aws` checks it all in Chromium on the dev account:
  - Generate, Test and Activate;
  - Maya's claim and Ana's review on the real aem.page forms;
  - Approved, and the run.
- README: [Ways to run](#ways-to-run) (three setups, diagrams), what Verdaccio is for, and
  [Test the full flow locally](#test-the-full-flow-locally).

### Local end-to-end with Verdaccio (checkpoint, 2026-12-10)

- The shared-library change redone per the consumer template's `create-submission-processor`
  skill (`workflow` in both `baseValidator` arrays, `ProcessingConfig.WORKFLOW_SUBMISSION_TYPE`,
  `WorkflowValidator`), published as `1.7.0-workflow.1` to a local Verdaccio registry
  (`aws/verdaccio/config.yaml`), and the patch for the FSS team replaced.
- `forms-workflow-service`: `WorkflowSubmitProcessor` in `workflow-submit-processor.js`, named as the
  skill generates it; pinned to `1.7.0-workflow.1` (local `.npmrc`); the collector's file references
  linked to their form fields; the template's dev server (`npm start`), with the service secret's
  JSON and dev-only local tool targets; `scripts/local-e2e.mjs`. 35 tests.
- Verified against the dev resources with the collector and consumer running locally: claim →
  SNS → workflow queue → run with Bedrock → review link → review form → `COMPLETED`; a reused link
  refused. All test items deleted ([steps](#local-end-to-end-with-verdaccio-per-create-submission-processor)).

### AWS demo services (checkpoint, 2026-12-10)

- `aws/forms-workflow-demo-services/` ([details](#aws-demo-services-mocks-and-acme-fraud-check)): the
  mock apps and the Acme Fraud Check MCP server as two Lambda functions behind Function URLs, one
  zip without a bundler (`npm run package`), mock credentials from one secret, role and deploy
  commands. 5 tests.
- `agents/acme-fraud-check/handler.js`: the fraud server's routes as a fetch handler, used by the
  Node server and the Lambda.
- The workflow API's deploy commands add the `lambda:InvokeFunction` permission public Function
  URLs need since October 2025.

### FSS patches (checkpoint, 2026-12-10)

- Patches for the FSS team, outside this repository: the `workflow` submit type in the shared
  library, workflow submissions' files stored in S3 by the collector, the edge changes and the
  infrastructure definitions ([status](#aws-deployment-status)). Checked offline end to end: with
  the patched library, a workflow form is read on a cache miss, cached, its files uploaded and the
  message routed to `workflow`; the workflow Lambda then reads it from the cache.
- Collector key format: `uploads/{hostname}/{date}/{uuid}/{field}/{index}-{filename}`; the API is
  reachable through the Forms edge at `/adobe/forms/af/workflow/` (`API_PATH_PREFIX`).

### IAM roles and the garage-week shared library (checkpoint, 2026-12-10)

- IAM roles for both Lambdas as JSON in the repository (`iam/trust-policy.json` and a permissions
  policy each, `ACCOUNT_ID` placeholders), with the commands to create them; the service's `wsk`
  role is `vega-service-role-forms-workflow-consumer`. Deploy commands name the dev deploy bucket.
- `forms-workflow-service` uses the FSS shared library `1.7.0-garage.11` from Artifactory instead of
  a vendored copy (`vendor:shared` removed). Its lockfile isn't committed here because it resolves
  that package from the internal registry.
- The `/helix-deploy/vega/forms-workflow-api` secret exists in dev.

### Second review fixes (checkpoint, 2026-12-10)

- Runtime: a claim that never started executing is taken over only after the function's timeout
  (`claimSeconds`, default `leaseSeconds`), so a slow first invocation is never overtaken; an
  interrupted review fails the original submission (Maya's tracker), and the review's own unless
  it's final; a retry of a stored review still works after its link expired, and one refused later
  gives back the run and the link; a submission accepted before its automation was paused still
  runs on retry.
- Secrets Manager: deleting a credential keeps the connection's secret while a newer credential of
  that connection uses it.
- `forms-workflow-service`: only a test run's (`x-workflow-test-key`) `submissionId` and
  `attachments` are used in a single POST; presigned URLs only for `uploads/{hostname}/…` keys of
  the run's site; on the polling path, transient failures stay on the queue.

### AWS workflow API (checkpoint, 2026-12-10)

- `aws/forms-workflow-api/` ([details](#aws-workflow-api-forms-workflow-api)): the gateway's admin
  and public routes as a Lambda on DynamoDB, S3 and Secrets Manager, for a Function URL; an optional
  response-streaming handler. 9 tests, coverage 100 % lines, 93 % branches.
- Gateway: an injected secret store (Secrets Manager); engines without webhooks get no webhook
  secret or engine key; the status of a queue submission (UUID id) needs no token; `x-forms-site`
  is allowed in CORS; the engine list shows the engine in use when it isn't local or Fusion.
- The app sends `x-forms-site` (its Experience Workspace site); the Runs view says "Forms Submission
  Service queue" for submissions the workflow Lambda took from the queue.

### AWS workflow Lambda (checkpoint, 2026-12-10)

- `aws/forms-workflow-service/` ([details](#aws-workflow-lambda-forms-workflow-service)): the
  runtime Lambda from the FSS consumer template, with a `WorkflowProcessor`, the SQS event source
  mapping path (`batchItemFailures`, FIFO stop at the first failure), a `REJECTED` result for
  messages that mustn't be retried, test runs through `processSinglePost`, settings from
  `/helix-deploy/vega/forms-workflow-service`. 30 tests, coverage 97.9 % lines, 91.5 % branches.
- `npm run lint` in `hackathon/` uses `hackathon/.eslintignore` (skips `node_modules/`, `vendor/`,
  coverage) instead of `--no-ignore`.

### Runtime review fixes and the Forms dev table layout (checkpoint, 2026-12-10)

- The AWS store maps records to the three DynamoDB tables in the Forms dev account
  (`forms-workflow-automations`, `-runs`, `-connections`) with the agreed `pk`/`sk`/`gsi1` layout and
  TTL ([key layout](#aws-deployment-status)); one store per site. Definition versions are separate
  items; a run's id is the id of the submission that started it.
- Connection credentials: one secret per connection at
  `/helix-deploy/vega/forms-workflow/connections/{org}/{site}/{connectionId}`; a reused name (a
  credential replaced or re-added) is restored and updated.
- Review fixes: a failure before any step ran is retried by the next delivery instead of leaving
  the submission queued (claims with a short lease, taken over); reviews are checked before
  anything is stored, and the run moves from waiting to running conditionally, so a failed review
  submission keeps its link and a concurrent one is refused with `REJECTED` on its tracker; run
  numbers are an atomic counter; runs are trimmed to fit a DynamoDB item; a rotated or deleted
  credential applies at once; listing an automation's runs queries `gsi1` with a limit; claims get a
  TTL.
- `createLookup` also takes a loader (data tables in DynamoDB, `table:{name}`).

### Architecture, decisions and AWS status (docs only, 2026-12-10)

- New [Overview](#overview-architecture-decisions-and-aws-status) near the top: what runs where
  today, the AWS target architecture and the today → target mapping, the decision log with reasons,
  the resources in the Forms dev account (with the DynamoDB key layout and secrets conventions),
  pending approvals, blockers, the remaining tasks, and related work by other teams.

### Portable workflow runtime (checkpoint, 2026-12-10)

- New package `packages/workflow-runtime/` ([details](#workflow-runtime-package-aws-ready)): the
  interpreter, agent steps, tools, LLM, REST, MCP client, definitions and stores moved out of
  `lib/`, `workflow/`, `engine/` and `gateway/` (`git mv`, imports updated). The gateway and the
  engine use it; the laptop demo works as before (no restart needed for it, nothing to install).
- `createWorkflowRuntime()`: submissions without an engine server or webhook. Idempotent on
  `submissionId` (conditional put), resume with `resumeToken` in the review form's data (hashed,
  single use, expiry), interrupted runs failed rather than repeated, `SubmissionRejected` for
  messages that mustn't be retried.
- AWS stores: DynamoDB (one table, optimistic updates, TTL), S3 attachments (presigned URLs),
  Secrets Manager credentials and environment values (the Bedrock API key). Tested against fakes of
  the AWS clients; not deployed.
- `createRuntimeEngineAdapter()`: Activate and test runs on the runtime, for the AWS workflow API.
- Tool calls (MCP sessions, REST actions with credentials, tool scope) are one module,
  `tools.js`, used by the gateway's broker and by the runtime.
- Fix: the review link (with its resume token) was kept unmasked in a run's variables, so the local
  engine's `.data/engine/state.json` held it; runs now store it masked, like their traces.

### Experience Workspace (checkpoint, 2026-12-09)

- The app runs in Experience Workspace ([how](#run-in-experience-workspace),
  [details](#experience-workspace-mode)). `npm start` also serves the site on port 3000
  (`EW_APP_PORT`), where `?ref=local` loads apps from; 3001 is unchanged.
- Gateway URL: the app defaults to `http://localhost:8787/adobe/forms/af/` (it used to default to
  `forms.adobe.com`, so the app pushed to `agentic-forms` couldn't find the gateway). A "gateway
  unreachable" screen explains why (npm start, Chrome vs Safari, refs other than `local`), takes a
  localhost or https URL saved in the browser, and retries. `?gateway=` accepts localhost URLs only,
  in the app and in the form block.
- IMS sign-in for da.live tokens: client allow-list (`IMS_CLIENT_ID=darkalley`), type and expiry
  from the token's claims, `/ims/profile/v1` without `client_id`, email domain
  (`ADMIN_ALLOWED_EMAIL_DOMAINS=adobe.com`); both are now defaults in `.env.example`. `GET
  admin/session` explains a rejection without the token, the app shows it, and the admin token can
  be used instead for the tab.
- CORS: `CORS_ALLOWED_ORIGINS` accepts patterns (`https://*.aem.page`, `http://localhost:*`);
  preflights from allowed origins get `Access-Control-Allow-Private-Network: true`.
- Forms in DA are documents whose form block embeds the form JSON; the app lists them, Activate
  writes the automation id and previews the page. `npm run da:seed` creates the demo claim and
  review forms (token asked at runtime, never stored). The header shows the site; da.live's
  `#/{org}/{site}` hash no longer opens a missing automation. Form paths `/forms/claim.html` and
  `/forms/claim` are the same form; `auto_claims_fnol` also accepts `/forms/claim`.
- New `npm run smoke:ew` against local stand-ins for da.live, DA, admin.hlx.page and IMS; new
  `test/ew.test.js` and `test/unit/form-automations-ew.test.js`.
- Review fixes: a gateway URL entered on the "unreachable" screen now wins over the dev server's
  meta tag (it was ignored on ports 3000 and 3001); DA sheets (`.json`) in the forms folder are no
  longer listed as forms, and Activate refuses anything that isn't an adaptive form definition.
- Restart `npm start` after updating: new `.env` keys (`EW_APP_PORT`, `EW_SITE`, `EW_PAGES_REF`,
  `IMS_CLIENT_ID`, `ADMIN_ALLOWED_EMAIL_DOMAINS`) are added, and the gateway changed.

### Connections catalog (checkpoint, 2026-12-09)

- The Connections tab is a catalog ([details](#connections-catalog)): tiles grouped Needs
  attention / Connected / Available, search and filter chips, group by status or kind, and a
  count on the tab.
- A drawer per connection with test, tools or actions, credentials, Used by and activity; the
  test panels, credential form and action editor open inside it.
- One **Add connection** picker: suggested and needed services, then MCP server, REST API, REST
  preset… and Import from cURL; pasting a curl command or a URL jumps to the right form.
- Platform (LLM and engine) moved to a header chip with a popover; Stored secrets became each
  connection's Credentials plus an **All secrets** view.
- Gateway: `GET connections` adds `usedBy`, `health`, `calls24h`, `lastCall` and the `needed`
  services; new `GET connections/{id}/activity`; failed tool discovery is remembered.
- Contrast: positive pills and badges use `#0e6e4f`.
- The import box offers the samples from the API's docs (Acme Policy Admin) as **Use this
  example**.
- Review fixes before the checkpoint: toasts show above drawers and modals; overlays live in their
  own layer, so the Runs tab's refresh can't strand one; a new credential clears the old error
  (and an MCP server's tools are listed again); a missing connection id and a same-named
  placeholder are separate needs; the picker's URL and curl shortcut runs on paste or Enter, not
  while typing; Shift+Tab stays inside dialogs; the wizard's "LLM settings" opens the header's
  platform chip.

### Slack, Email and Salesforce as REST presets (checkpoint, 2026-12-09)

- Two kinds of connection remain: MCP servers and REST APIs. Slack (Web API `chat.postMessage`,
  Bearer bot token), Email (`send_email`) and Salesforce (`create_case`, `create_record`) are REST
  presets ([details](#rest-presets-slack-email-and-salesforce)); the app connection types and
  their code are gone.
- `notify` and `create_record` are retired: emails, messages and records are `call_action` steps,
  and review requests use `notify: {connection, action, input}` (or an MCP tool). Old
  definitions, stored app connections and waiting runs are migrated automatically
  ([migration](#migrating-from-app-connections)).
- The template, the rule-based refiner and the LLM prompt use the presets; the pre-configured
  workflow, the seed and the mocks too (`/slack/api/chat.postMessage` replaces the incoming
  webhook; test calls are marked by the `X-Adobe-Forms-Test` header).
- Fixed: generating with the LLM when nothing is connected failed validation ("unknown
  connection") and fell back to the rules. The presets may now be referenced before they're
  connected, so the result is a valid draft with placeholders; verified live with Claude on
  Bedrock (40 s, AI, placeholders for Acme Fraud Check and HubSpot, unmet connections Slack,
  Email and Salesforce).
- App: the App connections section is gone; presets are listed with a *Preset* badge and in
  "Ready to connect"; the step menu has Send an email, Post to Slack and Create a Salesforce case;
  the review step's panel edits the REST action and message; list and object inputs (such as the
  Salesforce `fields`) are edited as JSON.
- REST action parameters can have a `default`.
- Review fixes before the checkpoint: migrated Slack steps keep a channel (the old connection's,
  as a default); a connection that can't be migrated no longer stops the gateway; Email keeps its
  exact endpoint; Email or Slack is decided by the connection's preset, not its id; object inputs
  no longer show as "[object Object]" in the editor.

### Progress for Generate, Refine and Test (checkpoint, 2026-12-09)

- Generate workflow, Generate again, Refine and Run test show a progress panel: the phases that
  are really happening (streamed by the gateway as NDJSON, or reported by the app for its own
  work), a bar that eases toward completion over the expected time (measured per gateway
  process), the elapsed time, rotating tips, a skeleton diagram while generating, Cancel (Stop
  watching for test runs), and Retry on error. Fast rule-based answers show no panel;
  `prefers-reduced-motion` turns the animations off.
- Cancelling aborts the LLM call on the gateway (`request.signal` → `packages/workflow-runtime/src/llm.js`); a cancelled
  call doesn't fall back to the rules.
- `serveHandler` streams NDJSON responses and aborts the request's signal when the client goes
  away.

### Import from cURL (checkpoint, 2026-12-09)

- **Import from cURL** is a visible button wherever a connection is added: next to **Add custom
  REST connector**, in the "Any other service" picker, on placeholder nodes and panels, in
  `call_action` steps, on the Acme Policy Admin suggestion, and on each connector card (no longer
  a folded panel).
- **A new connector from one paste** (`POST connections/import-curl`): base URL (origin plus a
  version-like prefix, editable), name, and sign-in type inferred (Bearer, Basic or `-u`, API key
  header or query). The credential found is offered masked with an explicit **Store this
  credential** consent; without it, it's dropped. It never appears in the action, logs or
  responses.
- **Make parameter**: literal values in the path, query and body are chips; one click turns a
  value into `{{name}}` with a suggested name, its type and the original as the example. A live
  request preview shows the result.
- **Body encoding per action**: JSON or `application/x-www-form-urlencoded`; form-encoded cURL
  data imports as form fields. Parameters have an optional `example`, used by the test panel and
  agent tool schemas.
- Mailtrap-style mock endpoint `POST /api/send/{inboxId}` on :8792 for the demo; parsing tested
  with Mailtrap, Resend and Twilio-style commands.
- Review fixes before the checkpoint:
  - credentials in `-G` data and in body fields are left out of imported actions (NewsAPI,
    Vonage and Mandrill shapes), and fixed credential-like body fields are refused on save;
  - the masked credential follows the secret store's rules, including `-u KEY:X`;
  - a credential from a command is only stored for that command's host;
  - path ids stay text when made parameters;
  - the consent box unticks when the sign-in type changes;
  - a `<placeholder>` host gets a 400 with guidance instead of a 500.
- The LLM generator's prompt says more clearly that a placeholder step is kept and connected
  later, never run or skipped.
- Fixed: rows of fields that should be hidden (for example "Send the key in" for a Bearer token)
  showed anyway.

### Placeholders and connecting in place (checkpoint, 2026-12-09)

- A service the description (or a refinement) names without a connection becomes a placeholder
  step (`needsConnection`) where it belongs, from both generators and the rule-based refiner,
  instead of being left out.
- Placeholder nodes say **Not connected**, with **Connect with MCP** and **Add custom REST
  connector** on the node, in the step panel and in the services list.
- After the connection is added, the placeholder is connected in place (`automations/bind`,
  deterministic): MCP tools for an agent step, or a matching REST action as a `call_action` step
  with mapped inputs. Generate again is the fallback.
- Drafts with placeholders can be saved; Check, Test and Activate are blocked until they're
  connected, and the engine refuses to run one.
- Review fixes for the REST connector:
  - an API key sent as the whole `Authorization` header is fully masked;
  - credentials with control characters are refused, and network errors no longer echo header
    values;
  - secret-looking query parameters are masked, left out of cURL imports and refused as fixed
    settings, as are secret-looking default headers;
  - a 3xx declared as a success code counts as success;
  - JSON text for array and object inputs is parsed;
  - the private-address check covers IPv4-mapped IPv6 and more reserved ranges, and checks DNS
    results for REST and MCP targets on Node.

### Custom REST connectors (checkpoint, 2026-12-09)

- Custom REST connector: base URL, auth (none, API key in a header or query, Bearer, Basic, OAuth
  2.0 client credentials with a token cache), default headers, timeout; credentials in the secret
  store, shown masked.
- User-defined actions (method, path with `{{param}}`, query, headers, JSON body template,
  parameters, response mapping, success codes, idempotency header), **Import from cURL** (parsing
  only), and a test panel that shows the exact masked request and the response.
- `call_action` step (deterministic, `onError` fail, continue or human_review); REST actions as
  agent tools through the same broker scoping as MCP tools.
- Security: requests confined to the base URL, encoded placeholders, private-address and redirect
  checks, 1 MB and time limits, retries only for idempotent requests, credential dropped when the
  host or auth changes.
- Generators: the template uses a REST policy action instead of the mock policy table when one is
  connected and turns "… in <connector>" sentences into `call_action` steps; the LLM generator
  knows REST actions. "X isn't connected" offers **Connect with MCP** or **Add custom REST
  connector**.
- Mock **Acme Policy Admin** REST API (no MCP server) with an inbox column; diagram node, step
  editor and run trace for `call_action`.
- New `.env` key `MOCK_POLICY_ADMIN_KEY` (added on the next start).

### MCP agent steps (checkpoint, 2026-12-08)

- `agent` step: an LLM tool-use loop over the tools of MCP connections, with a per-connection tool
  filter (all, selected, all except), output fields (agent task contract), max tool calls, timeout
  and `onError` (`human_review` by default, `continue`, `fail`). `needs_human` and
  `request_more_info` hand the run to the review step. Without an LLM it's never faked.
- Native tool calling in `packages/workflow-runtime/src/llm.js` for `openai-chat`, `anthropic-messages` and
  `bedrock-converse`.
- MCP connections: register a URL with no auth, Bearer or custom headers; discover and test tools.
  The engine calls tools only through new gateway broker routes, scoped to the connections and
  tools the automation's definition uses.
- The Agents screen and the agent registry (MCP and HTTP agents called with the agent task
  contract, `POST /agents/{id}/invoke`) are removed; A2A isn't planned. Acme Fraud Check is now an MCP server with three tools, seeded as a connection.
- Mock MCP servers: HubSpot (new), Slack, Email, Salesforce; the inbox shows HubSpot contacts.
- Generators emit agent steps; the wizard lists the services a description names and offers
  "X isn't connected → Add MCP connection", then **Generate again**.
- Diagram: agent nodes with model and tool chips; *handed to a person* and *failed, continued*
  states with a dashed hand-off arrow. Step editor for agent steps. Runs: the tool-call trace and
  the agent's result.
- `notify`, `create_record`, the Slack, Email and Salesforce app connections, `ai_assess` and
  `lookup` are unchanged (the final step vocabulary is pending a decision).
- Tests: scripted test LLM (deterministic, not AI) for unit, HTTP and browser smoke tests.
- After upgrading, run `npm run reset`: automations saved with registry agent steps no longer
  validate.
- Review fixes: changing an MCP connection's URL drops its credential; MCP sessions are ended
  after each call; **Generate again** updates a saved draft instead of creating another; generated
  agent checks without a review step use `onError: fail`; an agent's hand-off reason only reaches
  the review it was handed to; the run diagram skips the other branches around that review.

### Amazon Bedrock support and LLM fallback (2026-12-08)

- `LLM_API`: `openai-chat` (default), `anthropic-messages` and `bedrock-converse`, with image input;
  the API is shown in the LLM label.
- Robust JSON extraction (reasoning blocks, code fences, prose); optional parameters a model
  rejects (`temperature`, `response_format`) are retried without and remembered.
- A failed LLM call (HTTP error, timeout, invalid reply) falls back to the rule-based logic in
  `ai_assess` steps, generation and refinement, labeled "LLM failed (…) → rules (no AI)" in the
  diagram, run details, review form and generator banner. "Rules if it fails" is shown only for
  tasks that have rule-based logic.
- Verified against Amazon Bedrock (Claude Opus 5.5 via the Anthropic Messages API, gpt-oss via
  Chat Completions). Tests with fake endpoints (`test/llm.test.js`).

### README restructure (docs only, 2026-12-08)

- Features catalogue, Getting started, Troubleshooting and Enabling a real LLM sections; this
  changelog. No code changes.

### `50edcaf` Workflow diagrams for review, editing and runs (2026-12-08)

- Dependency-free workflow diagram: automatic layout, labeled branches that merge back, zoom.
- Wizard review: edit steps in a side panel, add, move and delete steps, edit conditions and review
  decisions, undo; refine with a follow-up instruction and a per-step list of changes.
- Validation endpoint (`automations/validate`) with errors per step and a run-order check; refine
  endpoint (`automations/refine`) with a rule-based refiner (no AI) and an optional LLM.
- Runs: the run on the diagram (step states, path taken, inputs, outputs, durations), live.
- Engine traces record inputs, outputs, branches and review wait time (resume tokens masked); the
  engine keeps definition versions; run details include the definition.
- Automation detail shows the diagram, including for the pre-configured automation.

### `807fdf8` Form Automations app, generic workflow engine and config API (2026-12-08)

- Form Automations app (Experience Workspace fullscreen app with a local mode): Automations,
  the new-automation wizard (form, describe, review, check, test, activate), Agents, Connections,
  Runs.
- Gateway admin API (automations, agents, connections, secrets, generation, test runs, runs) with
  dev-token or IMS auth.
- Write-only secret store (AES-256-GCM); engines reach agents and apps only through the gateway.
- Declarative `forms-workflow/v1` definitions and a generic interpreter, replacing the hard-coded
  claims flow.
- Engine adapter interface with the local engine and a documented Workfront Fusion stub.
- Text to workflow: rule-based template by default, optional OpenAI-compatible LLM, honest labels.
- Mock Slack, email and Salesforce apps; seeded demo connections.

### `984ecac` Workflow submit action and local runtime (2026-12-07)

- Form block: `workflow` submit action, status tracker, resume forms (`?resume=<token>`).
- Engine-neutral gateway: attachments behind signed URLs, CloudEvents signed with Standard
  Webhooks headers, status, resume links and resumed submissions.
- Mock Acme Fraud Check agent (MCP and HTTP, agent task contract).
- Engine simulator driving the claim flow (replaced by the engine in `807fdf8`).
- Demo claim and review forms, local pages, unit, HTTP and browser smoke tests.

## Getting started

### Prerequisites

- **Node 22 or later** (`node --version`). The services use only Node built-ins: there's nothing
  to install in `hackathon/`.
- **Only for the browser test, linting and the root unit tests**: run `npm install` once in the
  repository root. It installs Mocha and Playwright, and its `postinstall` downloads Chromium.
- The commands below are for macOS or Linux shells.

### First run

```bash
cd hackathon
npm start
```

`npm start` (`scripts/dev.js`):

1. Creates `hackathon/.env` from `.env.example` with newly generated secrets, or adds keys that an
   older `.env` is missing (existing values are kept).
2. Starts five services; their log lines are tagged `[web]`, `[gateway]`, `[engine]`,
   `[acme-fraud]` and `[mocks]`.
3. Waits until they answer, then seeds the demo connections.
4. Prints the links:

```text
  Demo ready
    Raj (Form Automations app):  http://localhost:3001/tools/form-automations.html#token=<ADMIN_DEV_TOKEN>
    Raj, in Experience Workspace: https://da.live/app/{org}/{site}/tools/form-automations?ref=local (Chrome; set EW_SITE in .env)
    Maya (claim form):           http://localhost:3001/hackathon/demo/claim.html
    Ana (Slack, email, Salesforce mocks): http://localhost:8792/
    Engine executions:           http://localhost:8790/
    Keys to paste in Act 1: MOCK_HUBSPOT_TOKEN (HubSpot MCP) and MOCK_POLICY_ADMIN_KEY (Acme Policy Admin REST) in hackathon/.env
  Press Ctrl+C to stop.
```

Then follow the [Demo walkthrough](#demo-walkthrough).

### What's in `.env`

Never commit `.env`; it's created with mode 600. `npm run init` creates or updates it without
starting anything. Variables set in the shell take precedence over `.env`.

| Group | Variables | What they're for |
|---|---|---|
| Gateway | `GATEWAY_PORT`, `GATEWAY_PUBLIC_URL`, `GATEWAY_SIGNING_SECRET`, `GATEWAY_DATA_DIR`, `CORS_ALLOWED_ORIGINS`, `ATTACHMENT_URL_TTL_SECONDS`, `DELIVERY_MAX_ATTEMPTS`, `DELIVERY_RETRY_BASE_MS`, `GATEWAY_ALLOW_LOCAL_TARGETS` | Ports, signing of status tokens and attachment URLs, data folder, delivery retries |
| Secret store | `SECRETS_MASTER_KEY` | Encrypts stored credentials (32 bytes, base64) |
| Admin API | `ADMIN_DEV_TOKEN`, `ADMIN_DEV_USER_NAME`, `IMS_CLIENT_ID`, `ADMIN_ALLOWED_EMAIL_DOMAINS`, `IMS_BASE_URL` | Local sign-in for the app; Experience Workspace sign-in: the IMS clients tokens may come from (`darkalley`, da.live's) and the allowed email domains (`adobe.com`) ([details](#ims-sign-in)) |
| Engine | `ENGINE_TYPE`, `ENGINE_PORT`, `ENGINE_URL`, `ENGINE_PUBLIC_URL`, `ENGINE_ADMIN_KEY`, `ENGINE_MASTER_KEY` | Which engine app-created automations use; the local engine's management key and secret encryption |
| Pre-configured automation | `AUTO_CLAIMS_FNOL_WEBHOOK_URL`, `AUTO_CLAIMS_FNOL_WEBHOOK_SECRET`, `AUTO_CLAIMS_FNOL_ENGINE_KEY`, `REVIEW_FORM_URL` | Referenced as `env:NAME` by `config/automations.json` |
| LLM (optional; off until set) | `LLM_API`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_API_KEY_HEADER`, `LLM_QUERY`, `LLM_VISION`, `LLM_TIMEOUT_MS`, `LLM_MAX_TOKENS`, `LLM_ANTHROPIC_VERSION` | See [Enabling a real LLM](#enabling-a-real-llm) |
| Acme Fraud Check MCP server | `ACME_FRAUD_PORT`, `ACME_FRAUD_MCP_URL`, `ACME_FRAUD_API_KEY` | Stored as the seeded MCP connection's Bearer token |
| Mock apps | `MOCKS_PORT`, `MOCKS_URL`, `MOCK_SLACK_WEBHOOK_TOKEN`, `MOCK_EMAIL_API_KEY`, `MOCK_SALESFORCE_TOKEN`, `MOCK_HUBSPOT_TOKEN`, `MOCK_POLICY_ADMIN_KEY` | Stored as the seeded connections' credentials (the Slack one is the mock's bot token for `chat.postMessage`, despite its name); `MOCK_HUBSPOT_TOKEN` and `MOCK_POLICY_ADMIN_KEY` are what you paste when adding HubSpot and Acme Policy Admin in Act 1 (added to an older `.env` on the next start) |
| Web | `DEMO_WEB_PORT`, `EW_APP_PORT`, `BIND_HOST` | Demo pages and the app, on 3001 and on 3000 (where `?ref=local` loads apps from; `0` turns it off); services listen on `127.0.0.1` unless `BIND_HOST` is set |
| Experience Workspace | `EW_SITE`, `EW_PAGES_REF` | Your site (`{org}/{site}`) for the printed da.live link and `da:seed`; the branch whose code renders DA forms (e.g. `agentic-forms`) for the app's form links |

`GATEWAY_ALLOW_LOCAL_TARGETS=true` allows `http://` and localhost targets for local development;
without it, every outgoing target must be HTTPS and not a private address (checked by name, not
DNS).

`npm run init -- --force` regenerates every value. Secrets already stored in `.data/` can't be
decrypted with the new master keys, so run `npm run reset` afterwards.

`config/automations.json` holds the pre-configured automation, with `env:` references only; the
gateway refuses literal secrets in it. Its `workflow` names the definition file the local engine
runs, so the app can show it as a (read-only) diagram.

### Ports and URLs

| Port | Service | URL | Who uses it |
|---|---|---|---|
| 3001 | web (`scripts/static-server.js`) | http://localhost:3001/tools/form-automations.html#token=… | Raj: the Form Automations app |
| | | http://localhost:3001/hackathon/demo/claim.html | Maya: the claim form |
| | | http://localhost:3001/hackathon/demo/review.html?resume=… | Ana: the review form (from the review link only) |
| | | http://localhost:3001/hackathon/demo/ | Everyone: index of the demo pages |
| 3000 | web, again | http://localhost:3000/tools/form-automations.html | Experience Workspace with `?ref=local` (same pages as 3001) |
| 8787 | gateway | http://localhost:8787/adobe/forms/af/… (`/health`) | The form block and the app call it; no UI |
| 8790 | engine | http://localhost:8790/ | Everyone: engine executions; the gateway calls `/api` and `/webhooks` |
| 8791 | Acme Fraud Check | http://localhost:8791/mcp | The gateway's tool broker and **Test a tool** (MCP, Bearer) |
| 8792 | mock apps | http://localhost:8792/; MCP at `/hubspot/mcp`, `/slack/mcp`, `/email/mcp`, `/salesforce/mcp`; REST at `/policy-admin/v1` | Ana: mock Slack, email, Salesforce cases, HubSpot contacts and Acme Policy Admin calls; the gateway calls the APIs and MCP servers |

The smoke tests use the same services on ports +10000 (13000, 13001, 18787, 18790, 18791, 18792;
`smoke:ew` adds its Experience Workspace stand-in on 18794). `npm run local:aws` uses 3100 to 3107
(and 3000 when it's free): [Ways to run](#2-local--dev-aws-npm-run-localaws).

### Stopping and restarting

- **Stop**: Ctrl+C in the `npm start` terminal stops all five services.
- **Restart** (Ctrl+C, then `npm start`) after changing code under `hackathon/` (gateway, engine,
  agent, mocks), `.env` or `config/automations.json`.
- **No restart** for changes to the app (`../tools/form-automations/`) or the form block
  (`../blocks/form/`): reload the page (hard-refresh if it still looks old, see
  [Troubleshooting](#troubleshooting)).
- State in `.data/` survives restarts: submissions, attachments, secrets, connections (including
  MCP servers added in the app), automations, engine workflows and runs, form bindings. The mock
  inbox and the mock HubSpot contacts don't.
- One service at a time: `npm run web`, `npm run gateway`, `npm run engine`,
  `npm run fraud-agent`, `npm run mocks` (then `npm run seed` for the connections).

### Resetting local state

```bash
# stop npm start first (Ctrl+C): the engine keeps its state in memory and would write it back
cd hackathon
npm run reset   # deletes .data/
npm start
```

This clears submissions, attachments, stored secrets, MCP connections added in the app (HubSpot),
app-created automations, engine workflows and runs, and form bindings (the claim form goes back to
`auto_claims_fnol`). `.env` is kept, and the demo connections (including the Acme Fraud Check MCP
connection) are seeded again on start. Review links created before the reset stop working. Reset
once after upgrading to the MCP agent steps: older automations use registry agent steps, which no
longer validate.

### Running the tests

| Command | Where | What it covers | Needs |
|---|---|---|---|
| `npm test` | `hackathon/` | Unit tests (`node:test`, `test/*.test.js`): `da:seed`'s inline documents, its migration from sheets and their removal, the dev server's AEM-like sheet delivery, the workflow runtime end to end on file stores (claims workflow, resume by token, redeliveries), gateway, CORS and Private Network Access preflights, IMS sign-in and its rejection reasons, webhooks, secrets, `local:aws`'s edge and `da:seed`'s modes, admin API (including NDJSON progress and cancelling), generator, refiner, validation, interpreter, engine, LLM client (fake endpoints), streaming in `serveHandler`, fraud agent | Node only |
| `npm test` | `hackathon/packages/workflow-runtime/` | The runtime package: DynamoDB, S3 and Secrets Manager stores against in-memory fakes of the AWS clients, the runtime on them (concurrent duplicate deliveries, resume and single-use links, expiry, interrupted runs), tool scope, the engine adapter | `npm install` there (AWS SDK from registry.npmjs.org) |
| `npm test` | `hackathon/aws/forms-workflow-service/` | The AWS workflow Lambda: processor, Handler (SQS records, FIFO stop, rejections, test runs), routing, and SNS-wrapped records end to end through `main()` and the runtime on AWS fakes; then the coverage gate | `npm install` there, with the local Verdaccio registry ([how](#local-end-to-end-with-verdaccio-per-create-submission-processor)) |
| `npm test` | `hackathon/aws/forms-workflow-demo-services/` | The demo services Lambdas: the Function URL adapter, the mock apps and Acme Fraud Check through Function URL events, settings from Secrets Manager (faked) | None (no dependencies) |
| `npm test` | `hackathon/aws/forms-workflow-api/` | The AWS workflow API: IMS sign-in, connections into Secrets Manager, an automation tested (the workflow Lambda invocation) and activated (DynamoDB), runs, status and prefill, CORS and sites, both entry points (buffered and streaming); then the coverage gate | `npm install` there |
| `npm run smoke` | `hackathon/` | HTTP end to end: the pre-configured path (agent tool calls through the broker, auto-approve, a watchlist claim handed to the adjuster), and the app flow over the admin API (MCP tool test, "HubSpot isn't connected", adding HubSpot, adding Acme Policy Admin as a REST connector with actions from cURL, generating again, test run, activation, a claim through the HubSpot agent and the REST note) | Node only |
| `npm run smoke:browser` | `hackathon/` | Chromium end to end: Act 1 in the app (the Connections catalog, its drawers and the platform chip, the progress panel on a slowed-down Generate, a cancelled Refine and the test run's panel, MCP tool test; the New automation wizard: Describe, the HubSpot moment and the Acme Policy Admin REST connector with actions imported from cURL, both connected over the wizard, the bar's states, the Trigger's field mapping, agent node and editor, refine, validation and undo, Test and activate, and editing the live automation without publishing), Acts 2 and 3 through the form block, the run diagram and the agent's tool-call trace, then Resend's own sample (`$'…'` quoting) read into the values list, and a new connector from a Mailtrap-style cURL command (values filled in per automation, switched both ways, store the token, test), then deleting: Delete disabled while active, a throwaway draft deleted (its form, bound elsewhere, left alone), the paused automation deleted (its form cleared, its runs marked deleted). Options: `-- --headed`, `-- --screenshots=<dir>` (also every open page when it fails), `-- --verbose` | Root `npm install` |
| `npm run smoke:ew` | `hackathon/` | Chromium, the app in Experience Workspace against local stand-ins for da.live (frames the app from port 13000 and sends the SDK message), DA, admin.hlx.page and IMS: `da:seed` migrating the sheet layout to documents with the form JSON inline and removing the sheets, IMS sign-in, the site in the header, `/forms/claim` as a Document in the wizard (and a sheet form, still supported), Activate writing the inline `fd:submit` (and a sheet's `submit-action-workflow` tab), Delete clearing it, the form block rendering the inline page as aem.page delivers it with `?workflow-env=gateway` and `prod`, a submission from an aem.page origin, the unreachable and rejected screens. Option: `-- --headed` | Root `npm install` |
| `npm run smoke:local-aws` | `hackathon/` | Chromium on the Forms dev account, against a running `npm run local:aws -- --seed`: the app on the local workflow API; Generate, Test and Activate over the API; the browser switched with `?workflow-env=local`; Maya's claim on the real DA form on aem.page (the sheet linked from `/forms/claim`, or an older page with the JSON inline) through the local edge, collector, SNS, the queue and the workflow service; Ana's review from the mock Slack link (the switch kept), prefilled from the API; Approved; the run in Runs. Deletes what it created. Options: `--local-code`, `--keep`, `--headed` | AWS credentials for the Forms dev account, `local:aws` running, root `npm install` |
| `npm run smoke:cloud` | `hackathon/` | Chromium against the cloud deployment, nothing else on the laptop. Checks: the event source mapping on, the queue and dead-letter queue empty, `auto_claims_fnol` active, its connections on the cloud mocks, the API's CORS for the app in Experience Workspace (`{ref}--{site}--{org}.preview.da.live`) and the collector's for aem.page. The app on aem.page calls the cloud API and asks for sign-in (admin calls need IMS: not tried). Maya's claim on `/forms/claim` with no switch → the collector's Function URL → SNS → the queue → the workflow Lambda → In review; Ana's review from the cloud mock Slack → Approved; the mock email and Salesforce case; the run read from the runs table; CloudWatch errors in the five functions (Node deprecation warnings listed apart). Deletes the submissions, runs, review links and photos. Options: `--local-code`, `--keep`, `--headed`, `--checks` (only the checks, no submission) | AWS credentials for the Forms dev account (the aws CLI and the SDK), root `npm install` |
| `npm run lint` | `hackathon/` | ESLint (repository rules, Node environment) on `hackathon/`, packages and Lambdas included (not their `node_modules/` or `vendor/`, see `.eslintignore`) | Root `npm install` |
| `npm run test:unit` | repository root | Mocha: the form block (`test/unit/workflow.test.js`, adaptive and DA sheet forms), the app's edit operations, layout and run overlay (`test/unit/form-automations-editor.test.js`) the cURL values list (`test/unit/form-automations-curl-params.test.js`), the list's runs by outcome (`test/unit/form-automations-run-stats.test.js`), step inputs from form fields (`test/unit/form-automations-input-mapping.test.js`), deleting an automation (`test/unit/form-automations-delete.test.js`), the progress panel's easing and NDJSON reading (`test/unit/form-automations-progress.test.js`) and the Experience Workspace helpers (`test/unit/form-automations-ew.test.js`: gateway URL rules, forms as DA documents and sheets), plus the rest of the boilerplate | Root `npm install` |
| `npm run lint` | repository root | ESLint for the site code, including the app's JavaScript; Stylelint for `blocks/` and `styles/` | Root `npm install` |
| `npx stylelint "tools/form-automations/*.css"` | repository root | Stylelint for the app's CSS | Root `npm install` |

The smoke tests start their own services on ports +10000 with a temporary data folder, so they can
run while `npm start` is running. They never call a real LLM: they ignore the `LLM_*` settings in
`.env` and use the [scripted test LLM](#mock-agents-and-services) on port 18793, so agent steps run
their tool-use loop deterministically.

## Demo walkthrough

Start with `npm start` ([Getting started](#getting-started)) and open the printed links.

**Act 1: Raj builds the automation** (Form Automations app)

1. **Connections**: the catalog. Under **Connected**, *Acme Fraud Check* (the customer's own MCP
   server, `MCP · 3 tools`) and the Slack, Email and Salesforce **presets** (`REST`, *Preset*);
   all *Mock · no AI*. Under **Available**, HubSpot and Acme Policy Admin, not added yet. Click
   *Acme Fraud Check*: the drawer shows its tools, the credential (masked, stored by "Acme
   admin"), the automations that use it and its activity. **▷ Test a tool** → `check_claim_fraud`
   → **Call tool**: `OK`, `low_risk`, confidence 0.91, "Through the gateway: the credential stayed
   there". The header chip says `✦ AI: <model>` (or `No AI · rules`); click it for the LLM and the
   engine. Agent steps need an LLM ([Enabling a real LLM](#enabling-a-real-llm)); without one they
   hand every claim to the adjuster.
2. **Automations → New automation**. Pick **Report a car claim**: the row shows its path and that it
   submits to the pre-configured automation today. Click **Try an example: Claim triage (demo)**
   and add two sentences at the end: *Add the customer to HubSpot. Add a note to the claim in Acme
   Policy Admin.* A line says HubSpot and Acme Policy Admin aren't connected yet. **Options** shows
   the generator (with an LLM, "Automatic: AI, rules as fallback"). Click **Generate workflow** in
   the bar. With an LLM, a [progress panel](#progress-while-generating-refining-and-testing) shows
   what's happening (about 30 s with Claude on Bedrock; **Cancel** stops it). The pill above the
   diagram says which generator produced the workflow (**Generated by AI** or **Generated by
   rules (no AI)**); click it for what it understood. The draft is already saved.
3. **Not connected, not dropped**: HubSpot and Acme Policy Admin have no connection yet, so their
   steps are **placeholders**: dashed red nodes that say **Not connected** and *Needs HubSpot* /
   *Needs Acme Policy Admin*, placed where the description puts them, after the review. The bar
   says it once: "⚠ 2 steps need a connection" with **Connect HubSpot** and **Connect Acme Policy
   Admin**; **Continue to test** waits until they're connected.
   **The HubSpot moment**: click **Connect HubSpot**. The **Add connection** form opens over the
   wizard on **MCP server**, prefilled (URL `http://localhost:8792/hubspot/mcp`, Bearer), "For
   “Add the customer to HubSpot”…". Paste `MOCK_HUBSPOT_TOKEN` from `hackathon/.env`
   (`grep '^MOCK_HUBSPOT_TOKEN=' hackathon/.env`) and click **Add and discover tools**
   (`search_contacts`, `create_contact`). The placeholder is **connected in place**: the node
   becomes an agent step with HubSpot's tools, its settings open beside the diagram, and the rest
   of the workflow, including your edits, is kept. Nothing is regenerated, and you never left
   the wizard.
4. **The core-system moment** ("your policy system has no MCP server; add it as a custom REST
   connector in a minute"): click **Connect Acme Policy Admin**.
   - The form opens on **REST API**, prefilled from the Acme Policy Admin suggestion: base URL
     `http://localhost:8792/policy-admin/v1`, API key in header `x-api-key`. Paste
     `MOCK_POLICY_ADMIN_KEY` (`grep '^MOCK_POLICY_ADMIN_KEY=' hackathon/.env`), then click **Add
     connector**.
   - The connector's drawer opens over the wizard on its **Paste a cURL command** box, with the
     two samples from the API's docs below it. Click **Use this example** on the first, then
     **Import**: you get `GET /policies/{{policyNumber}}` with parameter `policyNumber`, and the
     API key header is left out. Click **Add action**.
   - Do the same with the second sample (**Import from cURL** at the top of the drawer):
     `POST /claims/{{claimId}}/notes`.
   - On *get_policy*, click **Test** → **Send test request**: `HTTP 200`, the request with
     `x-api-key: ••••`, Maya's policy in the response, and the output later steps get.
   - Close the drawer (×). The placeholder is connected in place as a **REST action**
     (`POST /claims/{{claimId}}/notes`, **no AI**), with its inputs mapped: `claimId` ← the
     submission id, `text` ← the outcome. The bar says **✓ Ready to test**.
   - *Policy lookup* still uses the mock table. ⋯ › **Generate again** (the fallback) would also
     use Acme Policy Admin's `get_policy` for it.
5. **Review the diagram**: *Acme Fraud Check* is an agent step marked **AI** (the model is in the
   header chip and the node's tooltip; **needs an LLM** without one), the chip `Acme Fraud Check ·
   2 tools` and "⤳ Adjuster review if it needs a person or fails"; the decision branches are
   labeled *Auto-approve* / *Needs adjuster*. Click the agent step: instructions, the MCP servers
   and their tool checkboxes, "If it fails" (hand to a person); input, output fields, max tool
   calls, timeout and "Hand the run to" are under **More settings**. Click the **Trigger** for the
   field mapping. To tweak the workflow:
   - click any step to edit it beside the diagram, move it up or down, or delete it; **+** on an
     arrow adds a step there (the menu has **Agent: An LLM that works with MCP tools**);
   - type *Auto-approve under $1,500 instead* in **Ask for a change** and **Refine**: one line
     says what changed ("Auto-approve? condition 1: 2000 → 1500", **Details** for the rest), the
     changed steps are marked in the diagram, and **Undo** reverts it; with an LLM, *Only add the
     customer to HubSpot when the claim is approved* wraps the HubSpot step in a decision;
   - every edit is validated as `forms-workflow/v1`; the bar says what to fix, and the draft is
     saved after each valid change.

   Click **Continue to test**.
6. **Test and activate**: the sample is one line (**Edit** for the fields, scenario and photos).
   **Run test** runs the workflow once in the engine with the sample and photos: the diagram
   lights up step by step, *Acme Fraud Check* shows "2 tool calls", and the run stops at
   *Adjuster review*, waiting: "✓ Test passed ran until “Adjuster review”" (messages are marked
   [TEST]; the Acme Policy Admin column shows the test request).
7. **Activate**: the confirmation says what it will do (deploy and turn it on; set the claim form's
   `fd:submit.workflow.automationId`) and that it replaces the pre-configured automation on this
   form. **Activate and switch the form**: the workflow goes live in the engine, and one line says
   "Active. “Report a car claim” now submits to this workflow." with **Watch runs**.

**Act 1, optional: any REST API from one cURL command** (Connections; independent of the
automation). "Your email provider has no MCP server? Paste the cURL from its docs."

1. Print a Mailtrap sandbox-style command aimed at the local mock, with the mock key from
   `.env` (the real one would be `https://sandbox.api.mailtrap.io/api/send/<inbox id>` with your
   Mailtrap token):

   ```bash
   cd hackathon
   echo "curl -X POST http://localhost:8792/api/send/12345 \
     -H 'Authorization: Bearer $(grep '^MOCK_EMAIL_API_KEY=' .env | cut -d= -f2-)' \
     -H 'Content-Type: application/json' \
     --data-raw '{\"from\":{\"email\":\"hello@example.com\",\"name\":\"Mailtrap Test\"},\"to\":[{\"email\":\"to@example.com\"}],\"subject\":\"You are awesome!\",\"text\":\"Congrats\"}'"
   ```

2. **Connections → Add connection → Import from cURL**, paste it, **Read command**. You
   get base URL `http://localhost:8792/api`, sign-in **Bearer token**, and the action
   `create_send` (`POST /send/12345`) with the JSON body. The orange box says the command
   contains a Bearer token, shown as `••••` plus its last 4 characters.
3. **Values in the request**: the list shows `to[0].email`, `subject` and `text` as **Filled in per
   automation** (`{{toEmail}}`, `{{subject}}`, `{{text}}`, each with its sample), and
   `from.email`, `from.name` and the path's `12345` as **Fixed**. Switch `text` to Fixed and back
   to see the request preview change.
4. **Store the token**: the name is read from the host (*Localhost* here, *Mailtrap* for the
   real API); rename it *Mailtrap (mock)*, tick **Store this credential**, then **Create
   connector and action**.
5. **Test**: the connector's drawer opens on the test panel, prefilled with the examples. Change the subject and
   **Send test request**: `HTTP 200`, the request with `authorization: Bearer ••••`, and
   `message_ids`. The mock inbox (http://localhost:8792/) shows the email under Email. The action
   is now available to `call_action` steps and as an agent tool.

**Act 2: Maya submits** (http://localhost:3001/hackathon/demo/claim.html). Policy `P-88231`, "The rear bumper is dented and the tail light is
cracked", the photos from `demo/photos/`. The tracker shows Received → Automated review → In review.

**Act 3: Ana reviews** (http://localhost:8792/). In the mock Slack, *Claim #1043 needs review: $3,400, low risk* → **Review
claim**. The review form is prefilled, including **Assessment made by** (`AI: <model> via <host>`,
or `Rule-based estimator (no AI)` without an LLM) and the fraud check's summary. Approve $3,150.
Maya's tracker flips to **Approved** ("We'll pay $2,650 after your $500 deductible"); the mock
inbox shows her email, the Salesforce case, her new HubSpot contact (from the HubSpot agent step)
and the note in Acme Policy Admin (`POST /v1/claims/…/notes`, 201, from the `call_action` step). **Runs** in the app shows the run on the workflow diagram: the path taken in green
(*Needs adjuster* → *Approve*), skipped branches dashed, and each step's state. Click *Acme Fraud
Check* for the agent's trace: each MCP tool call (Acme Fraud Check › `check_claim_fraud`, then
`get_claim_history`) with its arguments, result and duration, then the result (decision,
confidence, next action, summary) and the model and turns. Click other steps for their inputs,
outputs and duration (the decision lists each check with the actual value; the review shows how
long Ana took). Open the run while it's in progress to watch it update live. The step log and every
MCP tool call and connection call made through the gateway are listed below the diagram.

**Hand-off to a person**: submit a claim with policy `P-66666` (on Acme's watchlist). The fraud
check says `high_risk` / `needs_human`, so the agent step hands the claim straight to the adjuster:
in Runs it's marked **Handed to a person** with a dashed arrow to *Adjuster review*, and the Slack
message says why. Without an LLM, every claim takes this path, labeled "couldn't run: no LLM is
configured".

Without Act 1, the claim form uses the pre-configured automation `auto_claims_fnol`
(`config/automations.json`), which runs the same workflow (`workflows/claims-triage.json`).
Auto-approve path: policy `P-10442` and "a stone chipped the windshield" ($450). Other mock
policies: `P-66666` (fraud watchlist), `P-30017` (lapsed). `npm run reset` clears all local state
(submissions, secrets, MCP connections added in the app, app-created automations, form bindings).
To repeat the HubSpot moment, reset (stop `npm start` first); **Connections → HubSpot → ⋯ → Remove
connection** works only while no automation uses it.

## Run in the cloud

The whole flow in the Forms dev account (ap-south-1), with nothing on your laptop. Submissions go
to the collector deployed in that account, `vega--forms-workflow-collector` (the FSS collector's
code with the `workflow` submit type, behind a Function URL). `WORKFLOW_CLOUD` in
`blocks/form/constant.js` points this branch's forms and the app at the deployment, so pages need
no settings and browsers no switch.

### What's deployed

| Piece | Function | URL |
|---|---|---|
| Collector: the claim's and the review's submissions | `vega--forms-workflow-collector`, alias `1_10_2` | https://7gmutomfgc767s2ys2v4nf445q0bcoog.lambda-url.ap-south-1.on.aws/adobe/forms/af/submit/{base64 form path} |
| Workflow API: the app, Maya's tracker, the review form's prefill | `vega--forms-workflow-api` | https://q3xhmo63bhbqk4jurr6gdgrmbu0ndqid.lambda-url.ap-south-1.on.aws/adobe/forms/af/ |
| Workflow runtime | `vega--forms-workflow-service` | None: the SQS event source mapping on `form-submission-workflow.fifo` |
| Mock Slack, email, Salesforce, HubSpot, Acme Policy Admin, and Ana's inbox | `forms-workflow-demo-mocks` | https://jj7qpa7wplc55g6z3thczcnp3e0jfujv.lambda-url.ap-south-1.on.aws/ |
| The customer's Acme Fraud Check MCP server (mock) | `forms-workflow-demo-acme-fraud` | https://yi2maasirmmby3xbtclyqbhabm0nvrin.lambda-url.ap-south-1.on.aws/mcp |
| The forms (DA documents, the form JSON inline) | aem.page, branch `agentic-forms` | https://agentic-forms--forms-workflow--ravise5.aem.page/forms/claim and `/forms/review` |

Plus FSS's SNS topic `form-submission.fifo`, the workflow queue and its dead-letter queue, the three
tables, the attachments bucket and the secrets: [AWS deployment status](#aws-deployment-status),
which also says how to find them in the console (Tag Editor, `project=forms-workflow`).

The collector's own resources (2026-12-11, tagged `project=forms-workflow` too):

| Resource | Name | Settings |
|---|---|---|
| Lambda + Function URL | `vega--forms-workflow-collector`, alias `1_10_2` | Node 22, 1024 MB, 60 s; accepts only this site's forms; decodes the base64 form path and answers CORS for aem.page, aem.live and da.live itself ([details](aws/forms-workflow-collector/README.md)) |
| IAM role + policy | `vega-service-role-forms-workflow-collector` / `vega-service-policy-forms-workflow-collector` | [Policy](aws/forms-workflow-collector/iam/): its log group, publishing to `form-submission.fifo`, this site's entries in the FSS cache, this site's `uploads/` keys, its settings secret |
| Secrets Manager | `/helix-deploy/vega/forms-workflow-collector` | `{}`: helix-shared-secrets needs the function's secret to exist |
| CloudWatch Logs | `/aws/lambda/vega--forms-workflow-collector` | Retention 14 days |

```mermaid
flowchart LR
  MAYA[Maya: /forms/claim<br/>on aem.page] -->|multipart POST| COL[forms-workflow-collector<br/>Function URL]
  COL --> SNS[(SNS form-submission.fifo)] -->|submit-route = workflow| Q[(form-submission-workflow.fifo)]
  Q -->|event source mapping| RT[forms-workflow-service]
  RT --> LLM[LLM: damage assessment]
  RT --> FRAUD[Acme Fraud Check MCP<br/>demo Lambda]
  RT --> SVC[Slack, email, Salesforce<br/>mocks or real]
  SVC -->|review link| ANA[Ana: /forms/review?resume=…]
  ANA -->|her decision| COL
  MAYA -. tracker .-> API[forms-workflow-api]
  ANA -. prefill .-> API
  RAJ[Raj: the app in Experience Workspace] --> API
  RT --> STORES[(DynamoDB, S3, Secrets Manager)]
  API --> STORES
```

### Steps

1. **Optional check**: `npm run smoke:cloud` in `hackathon/` (KLAM credentials for the Forms dev
   account). It runs steps 3 to 5 with the mock services and deletes what it made. `local:aws`
   mustn't be running: [switching](#switching-between-the-cloud-and-localaws).
2. **Raj, the app**: in Chrome, open
   https://da.live/app/ravise5/forms-workflow/tools/form-automations?ref=agentic-forms and sign in
   with your Adobe account. An `adobe.com` address is needed: the API's `ADMIN_ALLOWED_EMAIL_DOMAINS`.
   - The header shows `Experience Workspace · ravise5/forms-workflow`, and **Platform ▾ › Gateway**
     shows the cloud API. If this browser saved another gateway earlier (e.g. localhost), choose
     **Use the default** there.
   - da.live runs the app in an iframe on
     `https://agentic-forms--forms-workflow--ravise5.preview.da.live`, so the API allows
     `https://*.preview.da.live` (`CORS_ALLOWED_ORIGINS`). Without it the app says "The workflow
     gateway is unreachable".
   - **Automations**: `auto_claims_fnol` ("Report a car claim … (pre-configured)"), active.
   - **Connections**: Slack, Email and Salesforce (mocks) and Acme Fraud Check, on the demo
     Lambdas. Under **Ready to connect**: HubSpot and Acme Policy Admin. Their keys are in the secret
     `/helix-deploy/vega/forms-workflow-demo` (`MOCK_HUBSPOT_TOKEN`, `MOCK_POLICY_ADMIN_KEY`):
     `aws secretsmanager get-secret-value --region ap-south-1 --secret-id
     /helix-deploy/vega/forms-workflow-demo --query SecretString --output text`.
3. **Maya**: open https://agentic-forms--forms-workflow--ravise5.aem.page/forms/claim and fill it in:
   - policy number `P-88231` (the seeded policy);
   - a description with real damage, so it goes to review: "Rear-ended at a traffic light. The rear
     bumper is crushed, the trunk lid is dented and no longer closes, and both tail lights are
     broken." (about $4,000). Small, low-risk claims are approved at once.
   - A photo: a JPG, PNG, GIF or WebP of a damaged car. The LLM's vision takes only those, so an
     SVG such as [bumper-1.svg](https://raw.githubusercontent.com/ravise5/forms-workflow/agentic-forms/hackathon/demo/photos/bumper-1.svg)
     is stored and linked for Ana but not sent to the model ("photos not sent"). There's no JPG or
     PNG demo photo in `hackathon/demo/photos/` yet; aem.page doesn't serve `hackathon/` anyway.

   Submit. The tracker goes Received → AI reviewing → **In review**: about 25 s, longer after an
   idle spell (cold starts). Its "Reference" is the submission id.
4. **Ana**: the mock inbox, https://jj7qpa7wplc55g6z3thczcnp3e0jfujv.lambda-url.ap-south-1.on.aws/, has "Claim #… needs review" with the review link in its Slack
   column (with [real Slack](#real-slack), your channel). The link opens `/forms/review`, prefilled
   from the API: the claim, the AI estimate, the Acme Fraud Check result and the photo links. Choose
   **Approve**, add a note, Submit.
5. Maya's tracker shows **Approved** with the payout. The inbox has the email "Claim #… approved"
   and the Salesforce case.
6. **Raj, Runs**: the run as a diagram, with each step's input and output and the agent step's tool
   calls.
   - Without signing in, the tracker shows the statuses, and the public status endpoint
     `https://q3xhmo63bhbqk4jurr6gdgrmbu0ndqid.lambda-url.ap-south-1.on.aws/adobe/forms/af/submissions/{Reference}/status?site=ravise5%2Fforms-workflow` gives
     `{status, publicMessage, history}`. Step details need sign-in.

Older pages that name endpoints in their metadata (e.g. `/forms/claim-sheet-page`, which names
`localhost:3100`): open one once with `?workflow-env=cloud`. The browser keeps the switch, and
`?workflow-env=prod` clears it.

**Known gaps** (not fixed yet):
- Maya's tracker isn't restored when she reloads the page. The status stays available at the
  status endpoint above, and in Runs.
- SVG photos aren't sent to the LLM (above).
- Slack's HTTP 200 `"ok": false` counts as success ([Real Slack](#real-slack)).

### Real email with Resend

Resend sends real email. Without a verified domain it sends from `onboarding@resend.dev` and
**delivers only to the address of the Resend account's owner**, so use that address as Maya's email.

1. At resend.com, create an API key (**API Keys › Create API key**, sending access).
2. In the app: **Connections › Add connection › Import from cURL**. Paste Resend's sample from its
   docs (**Emails › Send email**, cURL tab) as it is, with your key in place of `re_xxxxxxxxx`:

   ```bash
   curl -X POST 'https://api.resend.com/emails' \
        -H 'Authorization: Bearer re_xxxxxxxxx' \
        -H 'Content-Type: application/json' \
        -d $'{
     "from": "Acme <onboarding@resend.dev>",
     "to": ["delivered@resend.dev"],
     "subject": "hello world",
     "html": "<p>it works!</p>"
   }'
   ```

   It shows the base URL `https://api.resend.com`, the action `POST /emails`, a Bearer token and
   your key masked. Tick **Store this credential**: it goes to Secrets Manager and is never shown
   again.
3. **Values in the request** lists the body: `to[0]`, `subject` and `html` are **Filled in per
   automation** (`{{to}}`, `{{subject}}`, `{{html}}`), and `from` is **Fixed**. Keep it so, or
   switch any row. Name the connector *Resend*, **Create connector and action**, then **Test**:
   the test panel is prefilled with the samples; put your address in `to` and the email arrives.
   - A Resend connection imported earlier whose action lacks `to` or `subject` (Resend answers
     422) needs these too: import again, or use **+ Add action › Import from cURL** in its
     drawer.
4. Use it: **Automations › Report a car claim › Edit workflow**. Click each customer email step
   (auto-approved, approved, rejected, more information) and set **Connection** to Resend, action
   `create_email`. Its **Inputs**, at the top of the panel, list `to`, `subject` and `html`: `to` is
   already *Email* (matched by name; otherwise pick **Email** from its dropdown). For the subject
   and content pick **Type a value…** and type them, or **Advanced: template…** for
   `Claim #{{ run.number }} received`. The bar says which step still needs values. **Save**, then
   **Activate**. Or, with the LLM, **Refine**: *Send the customer emails with Resend*.
5. Submit a claim with your address: the email arrives from `onboarding@resend.dev`.

### Real Slack

1. At https://api.slack.com/apps: **Create New App › From scratch**. Under **OAuth & Permissions**,
   add the bot token scope `chat:write`, then **Install to Workspace** and copy the bot token
   (`xoxb-…`).
2. In Slack, use the channel the workflow posts to, `#claims-review` (or change it in the review
   step's notification), and invite the app: `/invite @your-app`.
3. In the app: **Connections ›** *Slack: #claims-review (mock workspace)*. Set the base URL to
   `https://slack.com/api`, rename it (e.g. "Slack: #claims-review"), save, then **Connect** with
   the `xoxb-…` token.
   - Changing the host drops the mock token, by design.
   - The action `post_message` (`chat.postMessage`) stays the same, so the workflow needs no
     change.
   - **Test** `post_message` with `#claims-review`, and check the response says `"ok": true`.
     Slack answers HTTP 200 with `"ok": false` for errors such as `not_in_channel`, and the
     connector doesn't treat that as a failure yet: a run then shows the step as OK.
4. Submit a claim that needs review: Ana's link arrives in the channel.

Back to the mock: set the base URL to `https://jj7qpa7wplc55g6z3thczcnp3e0jfujv.lambda-url.ap-south-1.on.aws/slack/api` and connect with
`MOCK_SLACK_WEBHOOK_TOKEN` from the demo secret. `npm run aws:connections -- cloud --yes` then
manages it again; it leaves connections on real services alone.

### Teardown

In the Forms dev account (ap-south-1), in this order:

1. **The site's data**: `npm run local:aws -- --cleanup` lists, and `npm run local:aws -- --cleanup
   --yes` deletes, the automations, runs, review links, connections (their secrets scheduled for
   deletion), FSS cache entries and uploads of `ravise5/forms-workflow`.
2. **The event source mapping**: `aws lambda delete-event-source-mapping --region ap-south-1 --uuid
   6d711101-a881-4629-8279-5bd39a314d69`.
3. **The five functions**, with their versions, aliases, Function URLs and permissions:
   `aws lambda delete-function --region ap-south-1 --function-name {name}` for
   `vega--forms-workflow-service`, `vega--forms-workflow-api`, `vega--forms-workflow-collector`,
   `forms-workflow-demo-mocks` and `forms-workflow-demo-acme-fraud`.
4. **Their log groups**: `aws logs delete-log-group --region ap-south-1 --log-group-name
   /aws/lambda/{name}` for the same five.
5. **The secrets**: `aws secretsmanager delete-secret --region ap-south-1 --secret-id {id}
   --recovery-window-in-days 7` for `/helix-deploy/vega/forms-workflow-service`, `-api`,
   `-collector` and `-demo`.
6. **IAM**, for each of `consumer`, `api`, `demo` and `collector`:
   - `aws iam detach-role-policy --role-name vega-service-role-forms-workflow-{x} --policy-arn
     arn:aws:iam::{account}:policy/vega-service-policy-forms-workflow-{x}`;
   - `aws iam delete-role --role-name vega-service-role-forms-workflow-{x}`;
   - `aws iam delete-policy --policy-arn arn:aws:iam::{account}:policy/vega-service-policy-forms-workflow-{x}`.
7. **The earlier setup**, if nothing else uses it:
   - the SNS subscription on `form-submission.fifo` with the filter `submit-route = workflow`
     (first);
   - the queues `form-submission-workflow.fifo` and `form-submission-workflow-dlq.fifo`;
   - the tables `forms-workflow-automations`, `-runs` and `-connections`;
   - the bucket `forms-workflow-attachments-{account}-ap-south-1` (empty it first).
8. **The code**: set `WORKFLOW_CLOUD` in `blocks/form/constant.js` back to empty strings, and push.
   Workflow forms then default to `forms.adobe.com`.

helix-deploy keeps no bundles in the deploy bucket, and it created no API Gateway routes; its
invoke permissions were removed after each deploy.

## Run in Experience Workspace

Runs the Form Automations app inside Experience Workspace (da.live) for your site, with the
gateway, engine, mocks and LLM still on your machine. The example site is
`ravise5/forms-workflow` (repository https://github.com/ravise5/forms-workflow, this code on its
[`agentic-forms`](https://github.com/ravise5/forms-workflow/tree/agentic-forms) branch, served at
https://agentic-forms--forms-workflow--ravise5.aem.page/). Replace it with yours.

**Use Chrome.** Safari and other WebKit browsers block https pages (da.live, aem.page) from calling
`http://localhost`; with them, reach the gateway through an HTTPS tunnel
([below](#using-an-https-tunnel)).

### Prerequisites

- An Adobe account that can edit the site in DA, and the site's code (this repository's
  `tools/form-automations*` and `blocks/form/`) on a branch of the site's repository with
  AEM Code Sync installed. Check: `https://{branch}--{site}--{org}.aem.page/tools/form-automations.html`
  answers 200.
- This repository checked out locally with Node 22+, for `npm start` in `hackathon/`.

### 1. Create the site's content in DA (once)

Open https://da.live/start, enter the repository URL (`https://github.com/ravise5/forms-workflow`)
and follow the steps. This creates `ravise5/forms-workflow` in DA.

### 2. Register the app (once)

Open the site config, `https://da.live/config#/ravise5/forms-workflow/`, add a sheet (tab) named
`apps` if there isn't one, with these columns and rows:

| title | description | path | ref |
|---|---|---|---|
| Form Automations (local) | What happens after a form is submitted | `/app/ravise5/forms-workflow/tools/form-automations?ref=local` | `local` |
| Form Automations | What happens after a form is submitted | `/app/ravise5/forms-workflow/tools/form-automations?ref=agentic-forms` | `agentic-forms` |

Save. An `image` column is optional. Rows whose `ref` isn't empty or `main` only show on the Apps
page opened with the same ref, e.g. `https://da.live/apps?ref=local#/ravise5/forms-workflow`. You
don't need the sheet to open the app: the URLs in step 5 work directly.

### 3. Configure and restart the gateway

In `hackathon/.env` (`npm start` adds the keys an older `.env` is missing, with these defaults):

```bash
IMS_CLIENT_ID=darkalley                 # the IMS client da.live signs users in with
ADMIN_ALLOWED_EMAIL_DOMAINS=adobe.com   # who may manage automations
EW_SITE=ravise5/forms-workflow          # for the printed da.live link and da:seed
EW_PAGES_REF=agentic-forms              # the branch whose code renders the forms (links in the app)
EW_APP_PORT=3000                        # where ?ref=local loads the app from
# Optional: adjuster review links of the pre-configured automation open the DA review form
# REVIEW_FORM_URL=https://agentic-forms--forms-workflow--ravise5.aem.page/forms/review
```

Restart `npm start` (Ctrl+C, then `npm start`). It serves the site on port 3000 as well as 3001,
and prints the Experience Workspace link. Don't run `aem up` at the same time: it also uses port
3000 (the dev server then logs that port 3000 is unavailable and keeps 3001).

### 4. Create the demo forms in DA (once)

```bash
npm run da:seed -- --site ravise5/forms-workflow --ref agentic-forms
```

It asks for your IMS token: in a da.live tab, open the browser console and run
`copy(adobeIMS.getAccessToken().token)`, then paste. The token is used for these calls only and
never stored. It creates the documents `/forms/claim` and `/forms/review` with the form JSON
inline in a form block, and previews them ([layout](#authoring-workflow-forms-in-da)). Existing
pages are kept; `--force` replaces them. A site that still has the sheet layout (sheets
`/forms/claim.json`, `/forms/review.json`, pages linking them) migrates with
`--force --remove-sheets`: the claim keeps the sheet's automation, the documents are published
like the sheets were, and the sheets are unpublished, removed from preview and deleted; then run
`npm run aws:forms -- --yes` (see [Migrating from sheets](#authoring-workflow-forms-in-da)). The
pages carry no endpoints. `--dry-run` prints the plan and the documents without calling anything.

### 5. Open the app

In Chrome, with `npm start` running:

- **Local code**: https://da.live/app/ravise5/forms-workflow/tools/form-automations?ref=local.
  da.live frames `http://localhost:3000/tools/form-automations.html?ref=local#/…`.
- **Pushed code**: https://da.live/app/ravise5/forms-workflow/tools/form-automations?ref=agentic-forms
  frames the app from `aem.live` (or `preview.da.live`). Chrome doesn't let that frame call
  `http://localhost` (Local Network Access isn't delegated to da.live's iframes), so this needs the
  gateway on an [HTTPS tunnel](#using-an-https-tunnel).

For an org other than `adobe`, da.live first asks whether to trust the app: **Continue**. You
should see `Experience Workspace · ravise5/forms-workflow` and your name in the header. **New
automation** lists the DA forms; activating writes the automation into the `/forms/claim.json`
sheet, previews and publishes it. If the app says the gateway is unreachable, it asks for the gateway URL (localhost, or https),
saves it in this browser and retries. If the gateway rejects your sign-in, it lists why; you can use
the admin token (`ADMIN_DEV_TOKEN`) for that tab instead.

da.live passes its own query and hash to the app (`?ref=…` and `#/{org}/{site}` from the Apps
page). The app ignores the hash, and accepts `?gateway=` only for localhost URLs, so a link can't
send your token elsewhere.

### 6. Submit from aem.page (Maya and Ana)

Open https://agentic-forms--forms-workflow--ravise5.aem.page/forms/claim in Chrome. This needs:

- the form block's `workflow` action, which is on `agentic-forms` (not on `main` until it's
  merged): use the `agentic-forms--` URL;
- this browser switched to the laptop gateway: open the page once with `?workflow-env=gateway`
  (then `http://localhost:8787/adobe/forms/af/`, kept in this browser until
  `?workflow-env=prod`). The form shows a "Test mode" note while switched. Chrome asks whether the
  page may access apps and services on this device (Local Network Access): **Allow**. CORS: the
  gateway allows any origin by default (`CORS_ALLOWED_ORIGINS`), and answers Private Network
  Access preflights;
- an automation that accepts `/forms/claim`: the pre-configured `auto_claims_fnol` does, as does any
  automation you activate on it in the app.

Ana's review link opens the review form the workflow names: the DA one for automations you create
in the app (the wizard takes `/forms/review`'s page), `REVIEW_FORM_URL` for the pre-configured one.

### Using an HTTPS tunnel

For Safari, or for `?ref=agentic-forms`, put the gateway on an HTTPS URL, e.g.
`cloudflared tunnel --url http://localhost:8787` (or ngrok). Set `GATEWAY_PUBLIC_URL` to the
tunnel's URL and restart, so status and attachment links use it. In the app, enter
`https://<tunnel>/adobe/forms/af/` on the "gateway unreachable" screen. Form pages accept only
loopback endpoints from the browser switch: for a tunnel, set the `workflow-gateway` metadata (a
bulk metadata sheet, or the page's) and preview. The tunnel makes the gateway public: anyone
with the URL can submit, and the admin API still needs a token.

### IMS sign-in

The DA App SDK gives the app the user's IMS access token: production IMS, client `darkalley`. The
gateway (`gateway/auth.js`) accepts it when:

1. its claims (read from the JWT, not trusted) say `type` is `access_token`, it hasn't expired
   (`created_at` + `expires_in`), and `client_id` is in `IMS_CLIENT_ID`;
2. IMS confirms it: `GET https://ims-na1.adobelogin.com/ims/profile/v1` with the token and no
   `client_id` parameter, the call da-admin makes for DA tokens. IMS checks the signature and
   expiry, and the profile gives the email;
3. the email's domain is in `ADMIN_ALLOWED_EMAIL_DOMAINS`.

Accepted users are cached for 5 minutes (at most until the token expires). The dev token keeps
working. When a token is rejected, `GET /adobe/forms/af/admin/session` answers 401 or 403 with
`details.checks` (why, in words), `details.token` (`type`, `clientId`, `expiresAt`, `expired`) and
`details.ims` (the configured clients and domains). Never the token itself; other admin routes
leave the details out. IMS's `validate_token` endpoint isn't used: it isn't documented on developer.adobe.com, and
da-admin's approach (the profile call, or checking the JWT against IMS's keys) is the precedent.

### What's still local

The gateway (`localhost:8787`), the engine, the mock Slack, email, Salesforce, HubSpot and Acme
Policy Admin, the Acme Fraud Check MCP server, the LLM calls (from the gateway and the engine, with
the key in `.env`) and all data (`.data/`). Only the app's code, the form block and the form
documents live on the site and in DA.

### What only a signed-in user can verify

`npm run smoke:ew` runs all of this against local stand-ins. These need you, signed in at da.live:

- da.live frames `http://localhost:3000` for `?ref=local` and the SDK hands the app a token and
  context (the header shows the site and your name).
- The gateway accepts the real token: `/ims/profile/v1` answers with your email for a `darkalley`
  token. If not, the app lists the reason.
- Chrome lets the localhost frame call `localhost:8787` without a prompt, and asks once on aem.page.
- `admin.da.live` lists and writes `/forms`, and `admin.hlx.page` previews with your token
  (`da:seed`, then **Activate**).
- The previewed `/forms/claim` renders on the `agentic-forms` branch and submits to the gateway.
- The `apps` sheet rows show the app on the Apps page.

## Authoring workflow forms in DA

A workflow form names an automation. Everything else (steps, connections, credentials) lives in
the workflow service. The page carries no configuration: no endpoints, no metadata.

**Recommended (A): a DA document with the form JSON inline.** The page holds one form block whose
cell is the adaptive form definition as code (`<pre><code>{…}</code></pre>`), the way AEM Forms
authors write forms in DA (Universal Editor, or by hand). `npm run da:seed` creates the demo this
way. **(B) A DA sheet linked from a page** is supported too (the app and the form block read it,
and Activate writes it), but this project's forms don't use it any more.

**The page** `/forms/claim` (DA document `/forms/claim.html`):

```html
<body>
  <header></header>
  <main>
    <div>
      <div class="form"><div><div><pre><code>{
  "adaptiveform": "0.10.0",
  "metadata": { "grammar": "json-formula-1.0.0", "version": "1.0.0" },
  "title": "Report a car claim",
  "action": "/forms/claim",
  "thankYouMsg": "Thanks, we've received your claim. You can follow its progress here.",
  "items": [
    { "visible": true, "enabled": true, "id": "pageTitle", "name": "pageTitle", "fieldType": "plain-text",
      "richText": true, "value": "&lt;h1&gt;Report a car claim&lt;/h1&gt;", "properties": { "colspan": "12" } },
    { "visible": true, "enabled": true, "id": "fullName", "name": "fullName", "fieldType": "text-input",
      "type": "string", "label": { "value": "Full name" }, "required": true, "properties": { "colspan": "12" } },
    …
    { "visible": true, "enabled": true, "id": "submit", "name": "submit", "fieldType": "button",
      "buttonType": "submit", "label": { "value": "Submit claim" }, "events": { "click": "submitForm()" },
      "properties": { "colspan": "12" } }
  ],
  "properties": {
    "fd:submit": {
      "actionName": "workflow",
      "workflow": {
        "automationId": "auto_claims_fnol",
        "statusLabels": { "processing": "Automated review", "completed": "Approved" }
      }
    }
  }
}</code></pre></div></div></div>
    </div>
  </main>
  <footer></footer>
</body>
```

- **`properties["fd:submit"]`** names the automation and, optionally, the tracker's wording:
  `{"actionName": "workflow", "workflow": {"automationId": "auto_…", "statusLabels":
  {"processing": "Automated review", "completed": "Approved"}}}`. The review form is
  `{"actionName": "workflow", "workflow": {"resumeOnly": true, "statusLabels": {"completed":
  "Decision recorded"}}}`: it only opens from review links. No endpoints, automation names or
  secrets. Without `statusLabels` the tracker says Received, Processing, In review, Completed.
  Activate changes only `automationId`; Delete removes only `automationId`.
- **What FSS reads**: the page; the form path is the page's (`/forms/claim`), and the collector
  reads the inline JSON from the page's HTML (shared library 0001). Automations name their form
  by the page path too.
- **The claim form** (`scripts/da-forms.js`): a heading, an intro, `fullName`, `email`,
  `policyNumber`, `incidentDate`, `description` (required), `photos` (`file[]`, `image/*`), submit.
- **The review form**: rich-text headings (*The claim*, *Photos*, *Automated findings*, *Your
  decision*); read-only fields the workflow prefills by name (claim, customer, policy, description,
  damage assessment, who made it, Acme Fraud Check, why it needs a review); the photos as
  clickable links (a hidden `photoLinks` field the workflow prefills, one URL per line, and a
  rich-text `photoGallery` whose `rules.value` turns them into links named after each file); the
  estimate and the approved amount shown as currency (`displayFormat: "currency/USD"`); then
  `decision` (`radio-group`), `approvedAmount`, `adjusterNotes`. The review link's token travels
  in a hidden field the form block adds.
- **Activate in the app** writes `fd:submit.workflow.automationId` into the inline JSON (keeping
  it indented) and previews the page; **Delete** clears it again if it still names the deleted
  automation. The app lists the document as **Document**, by its page path (`/forms/claim`).

**Migrating from sheets** (the layout of 2026-12-11 to 12-14):
`npm run da:seed -- --site {org}/{site} --force --remove-sheets` replaces the pages that linked
`/forms/claim.json` and `/forms/review.json` with the inline documents (the claim keeps the
automation the sheet's `submit-action-workflow` tab names), previews them and publishes them when
the sheets were published. Then it removes the sheet layout: `/forms/claim.json`,
`/forms/review.json`, `/forms/claim-sheet.json` and `/forms/claim-sheet-page` are deleted in DA,
then unpublished (`DELETE /live`) and removed from preview (`DELETE /preview`), so aem.page and
aem.live answer 404 (admin.hlx.page refuses both deletes while the DA source exists; a 404 counts
as done, so a re-run finishes). `--only-remove` does only the removal: the documents are checked,
not written or previewed again. `--dry-run` prints the plan first, without a token. Then
`npm run aws:forms` lists the automations whose form is a removed sheet and points them at the
document (`/forms/claim.json` → `/forms/claim`; `--yes` applies) and drops the sheets' FSS cache
entries.

**(B) A sheet linked from a page** (supported, not used here): the form is a DA sheet whose
`default` tab lists the fields (`Name`, `Type`, `Label`, `Placeholder`, `Mandatory`, `ReadOnly`,
`Accept`, `Options`, `OptionNames`, `Value`, `Action`), a `submit-action-workflow` tab names the
automation (`Id | AutomationId`, or `Id | ResumeOnly` = `1 | x` for a review form) and an optional
`workflow-labels` tab renames the tracker's steps (`Step | Label`). The page holds a form block
whose only cell links to the sheet's `.json`; the form path FSS sees is the sheet's. Activate
writes the `submit-action-workflow` tab, previews and publishes the sheet.
- AEM delivers the `default` tab as the form at `/forms/x.json`; the config tabs only on request
  (`?sheet=`). The submit row's `Action` (any URL that isn't a SharePoint or Google spreadsheet)
  sends the collector to the workbook's own tabs. The shared library accepts only `Id`,
  `AutomationId` and `ResumeOnly`, exactly one row, and an automation unless `ResumeOnly`.
- Compared with the inline form, a sheet can't show rich-text headings, links or currency:
  sheet plain-text isn't rich text, and the document-based form engine has no display formats.

**Which endpoints a form uses** ([details](#form-block-workflow-submit-status-tracker-resume)): the
defaults (the project's cloud deployment while `WORKFLOW_CLOUD` is set in
`blocks/form/constant.js`, then forms.adobe.com), unless this browser was switched with
`?workflow-env=local` or `gateway`. Page or bulk metadata (`workflow-submit`, `workflow-collector`,
`workflow-gateway`) can still override them; nothing in this project sets it.

## Test the full flow locally

The whole demo in a browser on the [local + dev AWS setup](#2-local--dev-aws-npm-run-localaws):
the real DA forms on aem.page, the FSS collector, the workflow service and API on your laptop, and
SNS, SQS, DynamoDB, S3, Secrets Manager and Bedrock in the Forms dev account. Nothing is deployed.

### Once

1. **AWS credentials**: a KLAM session for the Forms dev account in `~/.aws/credentials` (check
   with `aws sts get-caller-identity --query Arn`). The region is ap-south-1; `local:aws` sets it.
2. **The patched collector**: a checkout of `aem-forms-collector` on `garageweek/2026-dec` with the
   workflow attachments patch. The patch isn't in this public repository: ask the team. In
   `hackathon/.env`, set `FSS_COLLECTOR_DIR=/path/to/aem-forms-collector`.
3. **The shared library in Verdaccio**: `1.7.0-workflow.2` published once to the local registry
   ([steps 1 and 2](#local-end-to-end-with-verdaccio-per-create-submission-processor)). `local:aws`
   installs it into the collector and the workflow service when they don't have it.
4. **The DA forms**: the documents `/forms/claim` and `/forms/review` with the form JSON inline
   (`npm run da:seed -- --site ravise5/forms-workflow`). The branch aem.page serves
   (`agentic-forms`) has the form block's workflow submit and the `?workflow-env` switch.

### Steps

1. **Start** (`npm start` can keep running: no port is shared):

   ```bash
   cd hackathon
   npm run local:aws -- --seed     # later runs: npm run local:aws
   ```

   The cloud workflow service's event source mapping must be off, or `local:aws` refuses to start:
   see [Switching between the cloud and `local:aws`](#switching-between-the-cloud-and-localaws).

   `--seed` adds what's missing for `ravise5/forms-workflow`: the policy table the claims workflow
   looks up; the connections Slack, Email, Salesforce (REST presets on the mock apps) and Acme
   Fraud Check (MCP), one Secrets Manager secret each; and the automation `auto_claims_fnol`, which
   the DA claim form names, activated. The output ends with the URLs; keep it running.

2. **Switch your browser to this stack** (once): open
   `https://agentic-forms--forms-workflow--ravise5.aem.page/forms/claim?workflow-env=local` in
   Chrome (`local:aws` prints the link). The form block keeps the local endpoints in this
   browser's localStorage (the collector `:3100`, the workflow API `:3103`; loopback only), so the
   review link later opens in the same mode. A "Test mode" note on the form shows it. Nothing
   changes in DA: other people's browsers keep the default endpoints.
   `?workflow-env=prod` switches back.

3. **Open the app (Raj)** in Chrome:
   `https://da.live/app/ravise5/forms-workflow/tools/form-automations?ref=local`, signed in with
   your Adobe account. If `npm start` is running, it serves `localhost:3000`, and the app talks to
   the laptop gateway. Open **Platform ▾ › Gateway › Change**, enter
   `http://localhost:3103/adobe/forms/af/` and the app reloads (saved in this browser; **Use the
   default** switches back). The Platform popover then names the AWS workflow Lambda as the engine.
   The printed `http://localhost:3107/…#token=…` link opens the app without Experience Workspace,
   with the dev token. It lists the laptop's demo forms instead of DA's, so bind DA forms in
   Experience Workspace.

4. **Connections.** The seeded Slack, Email, Salesforce and Acme Fraud Check tiles are there. Add
   one: **HubSpot** under "Ready to connect" (the mock MCP server on `:3104`), with the token
   `MOCK_HUBSPOT_TOKEN` from `hackathon/.env`. The API stores it as
   `/helix-deploy/vega/forms-workflow/connections/ravise5/forms-workflow/hubspot` in the dev Secrets
   Manager and lists the server's tools.

5. **Generate and activate for the claim form.**
   - **Automations › New automation**, pick **Report a car claim** (`/forms/claim.json`, badge
     "Sheet").
   - Describe the workflow: the [Act 1](#demo-walkthrough) text, plus "Add the customer to HubSpot."
   - **Generate**: Claude on Bedrock, about 30 to 40 seconds.
   - Check the diagram, then **Test**: the workflow service runs it from the dev tables.
   - **Activate**: stores the definition version in `forms-workflow-automations`, writes the
     automation id into the sheet's `submit-action-workflow` tab, previews and publishes the
     sheet. The edge drops the form's FSS cache entry on each submit, so the next claim uses it.

   You can skip this step: the seeded `auto_claims_fnol` is active and the claim form names it.

6. **Submit a claim (Maya)** in a new tab of the switched browser:
   `https://agentic-forms--forms-workflow--ravise5.aem.page/forms/claim`.
   - Fill in the form, policy number `P-88231`, and a photo (e.g. `hackathon/demo/photos/bumper-1.svg`).
   - Describe enough damage to reach $2,000, or the claim is approved without a review: "The rear
     bumper is crushed, the trunk lid is dented and no longer closes, and both tail lights are
     broken."
   - **Submit**. Chrome may ask whether the page may access apps and services on this device:
     allow it (the form posts to `localhost:3100`).
   - The tracker shows **Received**, then the automated review, then **In review**. The `local:aws`
     output shows the submit (`→ 201` and the SNS message id) and the queue message the workflow
     service took.

7. **Watch the run (Raj).** App › **Runs**: the run's diagram, the steps' results and the agent's
   tool calls to Acme Fraud Check, waiting at the review step.

8. **Review (Ana).**
   - Open the mock inbox, `http://localhost:3104/`. The Slack message "Claim #… needs review" has
     the review link.
   - The link opens the DA review form (`/forms/review`, the review sheet) with `?resume=…`,
     prefilled from the API: the claimant, the AI estimate and a presigned link to the photo in S3.
   - Choose **Approve**, add a note and submit. The review goes through the edge, collector, SNS and
     the queue like the claim, and the workflow service resumes the run.

9. **Approved.**
   - Maya's tab moves to **Approved**, with the payout after the deductible.
   - Runs shows the run succeeded.
   - The mock inbox shows the approval email, the Salesforce case and, with step 5, the HubSpot
     contact.

10. **Clean up.**

    ```bash
    npm run local:aws -- --cleanup          # lists what belongs to the site in the dev account
    npm run local:aws -- --cleanup --yes    # deletes it
    ```

    Open a form page with `?workflow-env=prod` to switch your browser back.

    This deletes automations, drafts, submissions, runs, review links, connections, the policy
    table, the FSS cache entries and uploaded files. Connection secrets are scheduled for deletion
    (recoverable for 7 days). Ctrl+C stops `local:aws`.

**Automated**: with `npm run local:aws -- --seed` running, `npm run smoke:local-aws` runs steps
3 to 9 in headless Chromium and deletes what it created:
- the app in local mode with the dev token;
- Generate with the rule-based template, Test and Activate over the API;
- the browser switched with `?workflow-env=local` on Maya's first page, kept for Ana's review link;
- Maya, Ana and the Runs view on the real aem.page forms (the linked sheets, or older pages with
  the JSON inline).

Options:
- `--local-code`: serve this checkout's `blocks/form/*.js` to the pages;
- `--keep`: keep what it created;
- `--headed`: show the browser.

**What only you can verify**:
- IMS sign-in from the real da.live against the local API. The API checks your token with IMS;
  tests use stand-ins.
- Chrome's local network access prompt on aem.page. The test browser turns it off.
- `da:seed` in your DA (it needs your token), and the review form on aem.page.
- The Platform › Gateway switch inside the real da.live frame.
- Generate in the app's UI on the local API. It was checked over the API with Bedrock and in the
  UI against the laptop gateway.

**If something's off**:
- "Can't read the service settings from Secrets Manager": the KLAM session expired. Renew it and
  restart.
- The tracker stays at **Received**: check that the `local:aws` output shows `queue: 1 message(s)`.
- The form posts to forms.adobe.com or `:8787`: this browser isn't switched to `local`. Run step 2,
  then hard-refresh.

## Local end-to-end with Verdaccio (per create-submission-processor)

The real Forms Submission Service path, with the two changed services running on the laptop and
everything else in the **Forms dev account** (ap-south-1), step by step with scripts. For the
browser flow, `npm run local:aws` runs steps 3 and 4 for you:
[Test the full flow locally](#test-the-full-flow-locally). Verified on 2026-12-10:

```
DA claim form (aem.page) ─► local collector :3100 ─► dev SNS form-submission.fifo
  ─{"submit-route":["workflow"]}─► dev SQS form-submission-workflow.fifo ─► local consumer :3101
  ─► dev DynamoDB (definition, run, status, review link), S3 (the photo), Bedrock (damage estimate)
  ─► review link posted to a local inbox :3102 ─► review form submission ─► same path ─► COMPLETED
```

| Part | Real or stand-in |
|---|---|
| DA claim and review forms on `agentic-forms--forms-workflow--ravise5.aem.page` (`npm run da:seed`) | Real |
| Collector (FSS `aem-forms-collector`, garage-week branch + the attachments patch) | Real code, **run locally** (dev server) |
| Shared library with the `workflow` type | `1.7.0-workflow.1` from a **local Verdaccio** (now `1.7.0-workflow.2`, with DA sheets) |
| SNS topic, the SNS filter subscription, the workflow queue and DLQ, the FSS cache table, the three workflow tables, the attachments bucket, the service secret | Real dev resources; nothing created |
| Consumer (`aws/forms-workflow-service`) | Real code, **run locally** (dev server), polled with `{"source":"aws.events"}` instead of the event source mapping |
| Damage estimate | Real: Bedrock (Claude), the key from the service secret |
| Slack notification of the review link | **Stand-in**: a no-auth local inbox, so no connection secret is created |
| Fastly | **Not used**: the collector gets the decoded form path, as Fastly forwards `/adobe/forms/af/submit/{base64 path}` |
| Form block posting to FSS | **Not used** here: `scripts/local-e2e.mjs` posts what the form would. The form block's FSS mode does it in the browser ([Test the full flow locally](#test-the-full-flow-locally)) |

**Prerequisites**: Node 22+; AWS credentials for the Forms dev account in the default chain (KLAM
in `~/.aws/credentials`), region ap-south-1; local clones of `aem-forms-shared` and
`aem-forms-collector` with the patches prepared for the FSS team; the DA forms
(`npm run da:seed`); free ports 3100 to 3102 and 4873.

### 1. The shared library, per the skill

The `create-submission-processor` skill of the consumer template, on branch
`workflow-submission/patch-1`: `'workflow'` in `VALID_SUBMIT_TYPES` and `VALID_AEM_SUBMIT_TYPES`
(`baseValidator.js`), `ProcessingConfig.WORKFLOW_SUBMISSION_TYPE` in `ALL_SUBMISSION_TYPES`, a
`WorkflowValidator` (`super.validateAemSubmitConfig`, then `workflow.automationId` unless
`resumeOnly`), registered in the validator factory, with tests. Differences from the skill:

- **Base**: the branch (and the patch for the FSS team) is on `garageweek/2026-dec`, not main. The
  package published to Verdaccio is the same change on the **1.7.0-garage.11** sources, which aren't
  on that branch: only garage.11 reads DA-embedded forms (HTML-escaped JSON); garage.2's collector
  answers 400 "Invalid form definition" for them.
- **Verdaccio** has no Homebrew formula: it runs with `npx verdaccio@6`, with a config that keeps the
  `@aemformssubmission` scope local (never proxied to npmjs), listens on 127.0.0.1 only and stores
  in the git-ignored `.data/verdaccio/`.
- **Publishing**: from the monorepo root with `-w` (the root package is the monorepo), and with a
  temporary user config. The package's `publishConfig` and the scope registry in `~/.npmrc` both
  point at Artifactory, so a plain `npm publish --registry …` could publish there.
- The skill's validator template imports `BaseValidator`; the library's class is `baseValidator`.
- The skill's step 5 (custom validation) is the `automationId`/`resumeOnly` check.
- **DA sheets** (a second commit, like the webhook type's `03ceddb`):
  - `workflowConfigurationBuilder` in `SpreadsheetSubmissionUtil`'s builder map turns
    `submit-action-workflow` rows into `{automationId}` or `{resumeOnly: true}`, so `config.workflow`
    has the same shape as for adaptive forms;
  - `WorkflowValidator.validate()` checks the rows;
  - published as `1.7.0-workflow.2` ([authoring](#authoring-workflow-forms-in-da)).

### 2. Verdaccio and the package

```bash
cd hackathon
npx --yes verdaccio@6 --config aws/verdaccio/config.yaml          # leave it running
# once: a local publisher; its token goes to a separate file, never to ~/.npmrc
PUBLISH_RC="$TMPDIR/verdaccio-publish.npmrc"; PW=$(openssl rand -hex 16)
curl -s -X PUT -H 'content-type: application/json' -d "{\"name\":\"local-publisher\",\"password\":\"$PW\"}" \
  http://127.0.0.1:4873/-/user/org.couchdb.user:local-publisher \
  | node -e "process.stdin.on('data',d=>console.log('//localhost:4873/:_authToken='+JSON.parse(d).token))" > "$PUBLISH_RC"
unset PW
# in the aem-forms-shared checkout with the change (the version in its package.json):
npm publish -w packages/aem-forms-submissionconfig-reader --userconfig "$PUBLISH_RC" \
  --registry http://localhost:4873 --@aemformssubmission:registry=http://localhost:4873 --tag workflow
npm view @aemformssubmission/aem-forms-submissionconfig-reader versions --registry http://localhost:4873
```

### 3. The collector, locally

```bash
cd <aem-forms-collector checkout: garageweek/2026-dec + the attachments patch>
echo '@aemformssubmission:registry=http://localhost:4873/' > .npmrc && echo .npmrc >> .git/info/exclude
npm install -E @aemformssubmission/aem-forms-submissionconfig-reader@1.7.0-workflow.2
export AWS_REGION=ap-south-1; ACCT=$(aws sts get-caller-identity --query Account --output text)
AWS_FORMS_SNS_TOPIC=arn:aws:sns:ap-south-1:$ACCT:form-submission.fifo \
FORMS_SOURCE_LOCATION_CACHE=forms-source-location-cache \
ATTACHMENTS_BUCKET=forms-workflow-attachments-$ACCT-ap-south-1 \
WEBSERVER_PORT=3100 node test/dev/server.mjs
```

The dev server runs helix-universal in "simulate" mode: no collector secrets are loaded, and the
Google and Azure settings of `params/` aren't needed for workflow forms. Variables set in the shell
win over `params/dev-secrets.json` (which names the `-test` cache table).

### 4. The consumer, locally

```bash
cd hackathon/aws/forms-workflow-service
echo '@aemformssubmission:registry=http://localhost:4873/' > .npmrc     # git-ignored
npm install && npm test
export AWS_REGION=ap-south-1; ACCT=$(aws sts get-caller-identity --query Account --output text)
SQS_QUEUE_NAME=arn:aws:sqs:ap-south-1:$ACCT:form-submission-workflow.fifo \
ATTACHMENTS_BUCKET=forms-workflow-attachments-$ACCT-ap-south-1 \
WEBSERVER_PORT=3101 WORKFLOW_ALLOW_LOCAL_TARGETS=true \
SERVICE_SECRET_JSON="$(aws secretsmanager get-secret-value --secret-id /helix-deploy/vega/forms-workflow-service --query SecretString --output text)" \
npm start
```

`SERVICE_SECRET_JSON` gives the dev server the settings the Lambda gets from the secret (LLM, test
key); it's never logged. `WORKFLOW_ALLOW_LOCAL_TARGETS` lets this dev server, and only it, call the
local inbox over http.

### 5. Run the check

In `hackathon/aws/forms-workflow-service`, with `AWS_REGION=ap-south-1`:

```bash
node scripts/local-e2e.mjs inbox                 # in its own terminal: the review inbox, :3102
node scripts/local-e2e.mjs seed                  # automation auto_claims_fnol + connection review-inbox
node scripts/local-e2e.mjs claim                 # Maya's claim + photo → 201, submissionId (SNS message id)
node scripts/local-e2e.mjs poll                  # the consumer takes it from the queue: 1 success
node scripts/local-e2e.mjs status <claim id>     # IN_REVIEW; damage estimate from Bedrock; link in the inbox
node scripts/local-e2e.mjs review approve        # Ana's review with the link's token → 201
node scripts/local-e2e.mjs poll                  # 1 success: the run continues
node scripts/local-e2e.mjs status <claim id>     # COMPLETED, "Approved: $1,400."
ATTACHMENTS_BUCKET=forms-workflow-attachments-$ACCT-ap-south-1 \
  node scripts/local-e2e.mjs cleanup <claim id> <review id>
```

What happened on 2026-12-10:
- The collector read the DA claim form on a cache miss through the patched library and cached
  `submit_types: ["workflow"]`, `config.workflow: [{automationId: "auto_claims_fnol"}]`. It stored
  the photo under `uploads/{host}/…` and published to SNS. The filter subscription delivered the
  message to the workflow queue.
- The consumer ran run #1042: Received, the damage estimate ($1,450, Claude on Bedrock; the SVG
  demo photo had a working presigned URL but isn't sent to the LLM), and the review link posted to
  the inbox.
- The review form's submission took the same path. The run continued, and the claim became
  `COMPLETED`, "Approved: $1,400."
- Submitting the same link again was refused ("Resume link was already used") and dropped, not
  retried. The queue and DLQ were empty afterwards.
- `cleanup` deleted the check's submissions, run, review link, run counter, definition, connection,
  photo and the two FSS cache entries.

Still needed for the deployed path: the FSS team's garage build with `workflow` (then the deployed
collector and the Lambda can pin it), the roles, and the deploys
([status](#aws-deployment-status)). The demo's own connections (Acme Fraud Check, Slack, HubSpot)
need their credentials in Secrets Manager, one secret per connection, which this check didn't
create.

## Troubleshooting

**In Experience Workspace, "The workflow gateway is unreachable".** Check that `npm start` is
running and restarted since this update (it serves port 3000 and accepts da.live). Use Chrome:
Safari blocks https pages from calling `http://localhost`. With a ref other than `local`, the app
is served from `aem.live` and Chrome won't let it call localhost: use `?ref=local`, or an
[HTTPS tunnel](#using-an-https-tunnel). The screen takes a gateway URL; **Use the default** clears
a saved one.

**Chrome asks "… wants to access other apps and services on this device" (or "your local
network").** That's Local Network Access, for a public page (aem.page) calling the gateway on
localhost: **Allow**. To undo, click the icon left of the address bar, then Site settings. The
`?ref=local` app frame is itself on localhost and shouldn't ask.

**In Experience Workspace, the sign-in is rejected (401 or 403).** The app lists the gateway's
reasons. Usual fixes: `IMS_CLIENT_ID=darkalley` and `ADMIN_ALLOWED_EMAIL_DOMAINS=adobe.com` in
`.env`, then restart; reload da.live for a fresh token if it expired. "IMS did not accept your
sign-in" means `/ims/profile/v1` refused the token: sign out of da.live and in again. You can also
sign in with the admin token on that screen.

**The app doesn't load in the da.live frame.** For a non-`adobe` org, answer da.live's trust
dialog with **Continue**. The dev server sends no `X-Frame-Options` or CSP; with a branch ref, the
site's own [custom headers](https://www.aem.live/docs/custom-headers) must not forbid framing
(`frame-ancestors https://da.live`). Port 3000 must be this dev server, not `aem up`.

**The app shows the old UI, or a run has no diagram.** The browser can keep old module JavaScript
(this happened during the hackathon), even though the dev server sends `cache-control: no-store`.
Hard-refresh the app tab: **Cmd+Shift+R** on macOS, **Ctrl+Shift+R** or **Ctrl+F5** on Windows and
Linux (or tick "Disable cache" in the DevTools Network tab). If the UI is new but runs still say
"The workflow definition for this run is not available", or the review screen says "Couldn't check
the workflow now", the gateway and engine are older than the app: restart `npm start`. Runs from
before `50edcaf` show no inputs or outputs ("Inputs and outputs weren't recorded for this run").

**An old `npm start` is still holding the ports.** The new one prints
`Error: listen EADDRINUSE: address already in use 127.0.0.1:8787` and `[gateway] exited with code 1`,
but may still print "Demo ready" because the old services answer, so you're running old code. Stop
the old one with Ctrl+C in its terminal. If you can't find it, list what holds the ports and stop
those processes:

```bash
lsof -nP -iTCP:3001,8787,8790,8791,8792 -sTCP:LISTEN   # PIDs of the listening services
ps -o command= -p <PID>                                # check it's hackathon/…
kill <PID>
```

**Generate takes long, or the progress panel stays at the AI phase.** That phase is one call to
the LLM; with Claude on Bedrock it usually takes 25 to 40 s. **Cancel** stops it (the gateway
aborts the call). After `LLM_TIMEOUT_MS` (default 120 s) the call fails and, in Automatic mode, the
rules are used and the panel says so. If the panel only ever shows *Sending your description to
the gateway* and no later phases, the gateway is older than the app: restart `npm start`.

**Where's the dev token and the app link?** `npm start` prints the app link with the token
(`…/tools/form-automations.html#token=…`); scroll up to "Demo ready". The token is
`ADMIN_DEV_TOKEN` in `hackathon/.env` (`grep '^ADMIN_DEV_TOKEN=' hackathon/.env`). The app takes it
out of the URL and keeps it in the tab's session storage, so a fresh tab or window shows the
sign-in screen: paste the token there or open the printed link again. "That token was not accepted"
means the token doesn't match the running services: `.env` was regenerated (restart `npm start`
and use the newly printed link), or the token comes from another checkout.

**A review link says "This link has expired or has already been used."** Review links are single
use and expire after at most 7 days; a link that was opened and submitted can't be used again. "This
link is not valid." means the token is unknown, for example after `npm run reset`. Opening
`review.html` without a link says "This form can only be opened from a review link." To get a new
link, submit another claim that needs review (policy `P-88231`, the bumper description from Act 2)
and use the new message in the mock Slack at http://localhost:8792/.
If a reviewer's submit fails to reach the engine, the link is released so they can submit again.

**Is an LLM configured?**

- The app header's platform chip shows `No AI · rules` or `✦ AI: <model>`; click it: **AI provider
  (LLM)** says *Configured* (with the model, host and API) or *Not configured*.
- At startup the engine logs `ai_assess steps use …` or `no LLM provider configured: …`.
- A failed call is logged (`[gateway] generate: LLM failed (HTTP 400), used the rule-based logic`,
  `[engine] ai_assess …: LLM failed …`) and labeled in the app; in Runs, click the assessment step
  to see the provider's error. HTTP 401 or 403 means the key; 404 or "model not found" means the
  model isn't served on that endpoint ([Enabling a real LLM](#enabling-a-real-llm)).
- Over the API:

  ```bash
  cd hackathon
  curl -s -H "authorization: Bearer $(grep '^ADMIN_DEV_TOKEN=' .env | cut -d= -f2-)" \
    http://localhost:8787/adobe/forms/af/admin/session | grep -o '"llm":{[^}]*}'
  ```

**Every claim goes to the adjuster, or agent steps say "needs an LLM" / "no LLM".** Agent steps
need an LLM and aren't faked without one: they hand the run to the review step ("couldn't run: no
LLM is configured"). [Enable an LLM](#enabling-a-real-llm) and restart. If an LLM is configured,
click the agent step in Runs: the error (for example `HTTP 401`, `timeout`, `tools unavailable`)
and any tool calls it made are shown.

**An automation says it "uses the removed agent registry".** It was saved before agent steps used
MCP. Stop `npm start`, run `npm run reset`, start again, and create the automation again (or edit
the step: pick its MCP connection and tools, remove `agent`/`agentName` in **Edit as JSON**).

**"X isn't connected" after adding the connection.** Click **Connect *X*** in the bar or on the
node: it uses the connection you added and connects the step in place (or ⋯ › **Generate again**:
the workflow was generated before the connection existed). A connection matches a
service when its name or id contains the service name (e.g. "HubSpot", `hubspot`).

**A REST action test says HTTP 401, 403 or 404.** 401 or 403: check the auth setting and the
stored key (**Replace credential**). The test request shows which header or query parameter carried
it, masked. For the mock Acme Policy Admin the key is `MOCK_POLICY_ADMIN_KEY` in the `x-api-key`
header; if the mocks were started before that key existed, restart `npm start`. 404: compare the
request line with the API docs. The path is appended to the base URL, so don't repeat
`/policy-admin/v1` in it. "the request would leave …" means the path or a parameter value tried to
leave the base URL; that's refused on purpose.

**Test or Activate says a step "needs a connection".** It's a placeholder for a service that
isn't connected (a dashed red **Not connected** node). Click **Connect** on it, or **Connect
*service*** in the wizard's bar, and add the connection: it's connected in place. If the
connection exists already (added from the Connections screen), the same button uses it.

**A tool call fails with 403 `connection_not_allowed` or `tool_not_allowed`.** The gateway only
lets an automation use the connections and tools its definition lists. Add the tool to the agent
step (or set the filter to *All tools*) and save; a live automation is redeployed on save.

## Enabling a real LLM

The LLM is off by default. When it's configured, agent steps, text to workflow, refinement and
`ai_assess` steps use it; every place that says AI then names the model. Agent steps use the
API's native tool calling. If a generation, refinement or `ai_assess` call fails (HTTP error,
timeout, a reply without a valid JSON object), the rule-based logic runs instead and says so, for
example **LLM failed (HTTP 400) → Rule-based estimator (no AI)**, so a provider problem doesn't
break the demo. Agent steps have no rule-based stand-in: they follow their `onError` (by default,
hand the run to the review).

1. Pick a provider approved for this data. `LLM_API` selects the protocol:
   - `openai-chat` (default): OpenAI-compatible Chat Completions (OpenAI, Azure OpenAI, Amazon
     Bedrock's OpenAI-compatible endpoints).
   - `anthropic-messages`: the Anthropic Messages API (Anthropic, or Claude on Amazon Bedrock).
   - `bedrock-converse`: the Amazon Bedrock Converse API.
2. In `hackathon/.env`, uncomment and set the `LLM_*` lines (the gateway and the engine both read
   them). Examples below.
3. Restart: Ctrl+C, then `npm start`. The engine logs `ai_assess steps use …`.
4. Hard-refresh the app ([Troubleshooting](#troubleshooting)).

**Amazon Bedrock, Claude** (verified with Claude Opus 5.5 and a Bedrock API key). Claude models
aren't served on Bedrock's OpenAI-compatible routes; use the Anthropic Messages API on
bedrock-mantle:

```bash
LLM_API=anthropic-messages
LLM_BASE_URL=https://bedrock-mantle.us-east-1.api.aws/anthropic/v1
LLM_MODEL=anthropic.claude-opus-5-5
LLM_API_KEY=<Bedrock API key>
# LLM_VISION=true   # Claude reads PNG, JPEG, WebP and GIF photos (not the SVG samples)
```

or the Converse API on bedrock-runtime, where the model is an inference profile (the `us.` prefix
is required):

```bash
LLM_API=bedrock-converse
LLM_BASE_URL=https://bedrock-runtime.us-east-1.amazonaws.com
LLM_MODEL=us.anthropic.claude-opus-5-5
LLM_API_KEY=<Bedrock API key>
```

**Amazon Bedrock, OpenAI gpt-oss** (verified with `openai.gpt-oss-120b-1:0`) on the
OpenAI-compatible endpoint:

```bash
LLM_BASE_URL=https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1
LLM_MODEL=openai.gpt-oss-120b-1:0
LLM_API_KEY=<Bedrock API key>
```

Other models work on that endpoint only if their model card lists Chat Completions under
"Programmatic Access"; `https://bedrock-mantle.<region>.api.aws/v1` is the compatibility endpoint for
models that aren't on bedrock-runtime. `LLM_VISION` only applies to image-capable models. The Bedrock
API key is sent as `Authorization: Bearer`; AWS SigV4 isn't supported.

**OpenAI** and **Azure OpenAI**:

```bash
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=<your key>
LLM_MODEL=gpt-4o-mini
```

```bash
LLM_BASE_URL=https://<resource>.openai.azure.com/openai/deployments/<deployment>
LLM_API_KEY=<your key>
LLM_MODEL=<deployment>
LLM_API_KEY_HEADER=api-key
LLM_QUERY=api-version=2024-10-21
```

Optional: `LLM_TIMEOUT_MS` (default 120000), `LLM_MAX_TOKENS` (output limit for
`anthropic-messages` and `bedrock-converse`, default 8192), `LLM_ANTHROPIC_VERSION` (default
`2023-06-01`).

Provider quirks are handled for you:

- Some models reject optional parameters with HTTP 400: Claude Opus 5.5 rejects `temperature`,
  some Bedrock models reject JSON mode (`response_format`). The request is retried once without
  the parameter the error names, and it's left out for the rest of the process.
- Replies are read by taking the first JSON object after removing `<reasoning>`/`<thinking>`
  blocks and code fences (gpt-oss starts its replies with a `<reasoning>` block).

What changes in the UI:

- The header chip shows `✦ AI: <model>`; its popover says *Configured*, with `<model> via <host>
  (<api>)`.
- **Describe** offers "Automatic: AI (<model>)" (the default; the rule-based template if the call
  fails) and "AI only". The review banner says **Generated by AI**, or **Generated by rules (no
  AI)** with **LLM failed (…) → rules** when the call failed.
- **Refine** uses the model (unless you picked the rule-based template in **Describe**); the card
  says **Refined by AI**, or **Refined by rules (no AI)** with the failure.
- In the editor, the assessment step's chip says `AI: <model>, rules if it fails` for tasks with
  rule-based logic (`estimate_vehicle_damage`), and `AI: <model>` for tasks without. In runs and on
  the review form, "Assessment made by" shows `AI: <model> via <host>` and whether photos were
  sent, or `LLM failed (HTTP 401) → Rule-based estimator (no AI)`; the step details show the
  provider's error.

An `ai_assess` step in *AI only* mode, or for a task without rule-based logic, fails when the call
fails. Use the wizard's **Test** before activating.

Measured with Claude Opus 5.5 on Bedrock (`anthropic-messages`):

- Agent steps: the Acme Fraud Check step called `check_claim_fraud` and `get_claim_history`
  through the gateway and submitted its result in 2 turns, about 6 to 7 seconds; the HubSpot step
  searched, then created the contact, in 3 turns, about 6 seconds. A watchlist claim was handed to
  the adjuster (`high_risk`, `needs_human`).
- Generating the claim workflow from the demo description plus "Add the customer to HubSpot": about
  31 to 35 seconds. Before HubSpot was connected, Claude left the step out with a note; after,
  it added a HubSpot agent step with `search_contacts` and `create_contact` and `onError:
  continue`.
- Refinements: about 29 seconds ("auto-approve under $1,500": the threshold and its reason) and
  35 seconds ("only add the customer to HubSpot when the claim is approved": a new decision around
  the HubSpot step).
- A damage assessment: about 6 seconds. All generated and refined workflows validated without
  errors.

The key stays in the gateway and engine environment; it never reaches the browser or a form.
Still to do with a real provider: prompt tuning and evaluation against more sample prompts.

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
    BR[MCP tool and connection broker]
  end
  ENG[Engine<br/>local now, Fusion later]
  AG[MCP servers<br/>customer and third-party]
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
  ENG -->|engine key: tools, actions| BR
  ENG -.-> LLM
  BR --> SEC
  BR --> AG
  BR --> APPS
```

Secrets stay in the gateway. The engine gets only the per-automation webhook secret and engine key
it needs to verify events and call back. Agent steps run in the engine (LLM tool-use loop); they
list and call MCP tools, and other steps run REST actions, through the gateway's broker
routes, which inject the stored credentials and allow only what the automation's definition uses. The browser never receives a stored secret: the API
returns masked values and secret ids only.

In AWS (decided: definitions in DynamoDB, the Forms dev account, an SQS event source mapping, the
Bedrock API key in Secrets Manager, real FSS changes in dev) the same runtime package runs in the
workflow Lambda: the form posts to `forms.adobe.com` (Fastly: multipart, `x-message-id` exposed,
`/adobe/forms/af/workflow/*` routed to the workflow API), the shared FSS collector (with `workflow`
registered as a submit type in `aem-forms-shared`) stores the files in S3 and publishes the
submission, SNS routes it (`submit-route` = `workflow`) to a FIFO queue, and the Lambda calls
`createWorkflowRuntime().submit()`, which reads
the active definition from DynamoDB, calls tools with credentials from Secrets Manager, and stores
the run, the status and review links in DynamoDB. There's no webhook and no engine key: the review
form's submission (with `resumeToken`) comes through the same queue. The workflow API (the
gateway's admin and status routes on the same stores) activates definitions with
`createRuntimeEngineAdapter()`.

### Workflow definitions

App-created automations and the pre-configured one are `forms-workflow/v1` JSON definitions
(`packages/workflow-runtime/src/definition.js`), run by the generic interpreter (`packages/workflow-runtime/src/interpreter.js`):

| Step | Does |
|---|---|
| `update_status` | Sets the submission's status and public message (and outputs) |
| `ai_assess` | Runs a task with the LLM provider; without one, or when the call fails, the task's rule-based logic (labeled) |
| `lookup` | Reads a row from a data table (mock `policies`) |
| `call_action` | Runs one action of a REST connector (a custom one, or the Slack, Email and Salesforce presets) with `input` values, no LLM; output: the mapped response fields plus `httpStatus`. `onError`: `fail` (default), `continue` or `human_review`. Text inputs for `array`/`object` parameters are read as JSON |
| placeholders | An `agent` or `call_action` step with `needsConnection: {service, purpose}` and no connection: a service the description names that isn't connected yet. Valid in a draft; blocks test and activation until bound (`automations/bind`) |
| `agent` | LLM tool-use loop over the tools of the MCP connections in `tools` (filter: all, selected, all except); returns the agent task contract result plus `output.fields`. `needs_human` / `request_more_info`, or a failure with `onError: human_review` (default), hands the run to the review step (`escalateTo`, or the first `human_review` after it), skipping the steps in between |
| `decision` | `when` condition → `then` / `else` steps; records the reasons a condition failed |
| `human_review` | Creates a prefilled resume link, sends it to a reviewer (a REST action, `notify: {connection, action, input}`, or an MCP tool, `notify: {connection, tool, arguments}`; `{{ link.url }}` is the link), waits; continues with `on[<decision>]`, then the steps after it |
| `notify`, `create_record` | Retired: migrated to `call_action` on the Email, Slack or Salesforce preset when a definition is loaded, and as a run executes them ([migration](#migrating-from-app-connections)) |

Values use a small expression language (`packages/workflow-runtime/src/expressions.js`): `{{ steps.damage.output.estimate | usd }}`,
`{{ review.data.approvedAmount | default: steps.damage.output.estimate }}`,
`{{ escalation.reason }}` (why an agent handed the run over), `{{ link.url }}` (the review link, in
an MCP review request). No `eval`; roots and
filters are fixed. Conditions are JSON (`{"all": [{"path", "op", "value", "reason"}]}`), so they can
be validated, generated and explained.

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

## Target architecture: the workflow engine at scale (proposal)

> **Status: proposal, not implemented.** The [deployed engine](#aws-workflow-lambda-forms-workflow-service) runs each submission's automated steps in one Lambda invocation and parks runs in DynamoDB while they wait for a reviewer. This section proposes the production engine: a **Conductor-style state machine with a queue per kind of work, run on [Conductor OSS](https://github.com/conductor-oss/conductor)** (the open-source continuation of Netflix Conductor, Apache 2.0).

### What the target must handle

| Need | Why it matters for Form Automations |
|---|---|
| **Long waits cost nothing** | Reviews, "remind in 2 days", payment webhooks: runs wait for hours or days |
| **Every step is durable** | A crash or deploy resumes the run at the last finished step; side effects aren't repeated |
| **Long steps don't hit a ceiling** | Agents with many tool calls and slow external jobs can't be bound by one function's timeout |
| **Each kind of work scales on its own** | LLM calls, connector calls and fast steps have different bottlenecks; one slow LLM must not stall email sends |
| **Back-pressure means delay, not failure** | A throttled LLM or API makes a step wait and retry instead of failing the run |
| **Tenant fairness and quotas** | FSS is multi-tenant: one customer's burst mustn't delay everyone else |
| **Human tasks at scale** | Inbox, assignment, reminders and SLAs, not one Slack message per claim |
| **PII retention by lifecycle** | Form data is kept while a run is active or waiting, then purged; metadata is kept longer |

### How it works

The workflow is never run end to end in one place. A **decider** in the Conductor server looks at a run, works out the next step, and puts it on the **queue for that kind of work**. Workers poll their queue, do the work, and report the result. The server saves the result and the decider schedules the next step. A run moves forward one step at a time, and its state always lives in the database, never in a worker's memory.

```mermaid
flowchart LR
  subgraph FSS["Forms Submission Service"]
    F["Form on aem.page / aem.live"] --> FE["forms.adobe.com edge"]
    FE --> COL["FSS collector<br/>workflow submit type<br/>files to S3"]
    COL --> SNS[("SNS form-submission")]
  end
  SNS -->|"submit-route = workflow"| WQ[["Workflow queue<br/>fair per tenant"]]
  WQ --> ST["Starter<br/>ownership and quota checks<br/>start workflow, id = submissionId"]
  subgraph CS["Conductor server: 2+ instances"]
    DEC["Decider<br/>state machine per run"]
    TQ[["Task queues<br/>one per task type"]]
    SW["Sweeper<br/>timeouts, lost workers, retries"]
    DEC --> TQ
    SW --> DEC
  end
  ST --> DEC
  CS <--> PG[("PostgreSQL<br/>runs, tasks, queues, index")]
  TQ --> LW["LLM workers<br/>ai_assess, agent turns"]
  TQ --> CW["Connector workers<br/>REST and MCP calls, notifications"]
  TQ --> FW["Fast workers<br/>status, lookups"]
  LW -->|"result"| DEC
  CW -->|"result"| DEC
  FW -->|"result"| DEC
  LW --> LLM["LLM provider"]
  CW --> EXT["Customer systems,<br/>Slack, email, CRM"]
  LW --> S3[("S3: large payloads,<br/>PII, transcripts")]
  REV["Review form submit<br/>via FSS"] --> RH["Resume handler<br/>completes the HUMAN task"]
  RH --> DEC
  APP["EW app + Workflow API"] -->|"Activate: register the<br/>compiled definition"| CS
  APP -->|"Runs, status"| CS
```

- **Authoring doesn't change.** Automations are still `forms-workflow/v1` JSON, generated and edited in the app. **Activate** compiles the definition into a versioned Conductor workflow definition. Runs stay pinned to the version they started on.
- **Workflow state** (run status, every task's input, output, attempts and timings) is stored by the Conductor server in PostgreSQL before the next step is scheduled. Large inputs and outputs, and everything containing personal data, go to S3 through Conductor's external payload storage, so they can have their own retention.
- **Workers** are stateless containers, one deployment per task type, built with Conductor's JavaScript SDK on top of [today's runtime code](#engine-and-interpreter) (LLM client, agent, REST and MCP connectors). Each reports its result with an idempotency key (`runId:stepId`), so a redelivered task never sends a second email.
- **The sweeper** finds tasks past their timeout (a worker died, a call hung) and retries them with back-off, or follows the step's `onError`.

#### Our steps as Conductor tasks

| `forms-workflow/v1` step | Conductor task | Runs where |
|---|---|---|
| `decision` | `SWITCH` | Server, no worker |
| `update_status` | `SIMPLE` | Fast workers |
| `lookup` | `SIMPLE` | Fast workers |
| `ai_assess` | `SIMPLE`, rate-limited | LLM workers |
| `agent` | `DO_WHILE` over an LLM turn plus its tool calls, until done or out of turns | LLM workers (turns), connector workers (tools) |
| `call_action` | `SIMPLE`, rate-limited per connection | Connector workers |
| `human_review` | `SIMPLE` (notify) then `HUMAN`, with a timeout matching the review link's expiry | Connector workers, then nothing runs until the review is submitted |
| Placeholders, branches, `onError` routes | `SWITCH`, `TERMINATE` | Server |

#### A claim, end to end

```mermaid
sequenceDiagram
  autonumber
  participant M as Maya (claim form)
  participant FSS as FSS edge + collector
  participant ST as Starter
  participant C as Conductor server
  participant L as LLM workers
  participant K as Connector workers
  participant A as Ana (adjuster)
  M->>FSS: submit (multipart)
  FSS->>ST: workflow queue
  ST->>C: start workflow (id = submissionId)
  C->>L: schedule ai_assess on the LLM queue
  L-->>C: estimate 4,100
  C->>L: agent turn (DO_WHILE)
  L->>K: tool calls on the connector queue
  K-->>C: tool results
  C->>C: SWITCH: 4,100 >= 2,000, so review
  C->>K: notify the adjuster
  Note over C: HUMAN task in progress: no worker runs, for hours or days
  A->>FSS: submit the review form (resume token)
  FSS->>C: resume handler completes the HUMAN task
  C->>K: send email, create case (idempotency keys)
  C-->>M: status Approved
```

### How it scales

| Lever | How the design provides it |
|---|---|
| **A queue and worker pool per kind of work** | LLM, connector and fast workers scale independently from their own queue depth. A slow LLM can't stall email sends or status updates |
| **Admission control for the LLM** | Task definitions set `rateLimitPerFrequency` and `concurrentExecLimit` for LLM tasks, sized to the model quota. Excess tasks wait in the queue instead of failing |
| **Protecting customer APIs** | Per-connection rate limits on connector tasks; workers honour `Retry-After`; retries use exponential back-off with jitter |
| **Waiting costs nothing** | `HUMAN` and `WAIT` tasks hold no worker. Ten thousand claims waiting for adjusters cost database rows, not compute |
| **No time ceiling** | Long agents run turn by turn; each turn is a short, retryable task. Long external jobs use async calls and callbacks |
| **Cheaper LLM calls** | Workers are long-running processes: one Node worker can have many model calls in flight at once, instead of one billed function per call |
| **Crash safety** | State is saved after every task; the sweeper retries timed-out tasks; idempotency keys stop duplicate side effects |
| **Tenant isolation** | Fair queueing per tenant at the workflow queue, per-tenant concurrency caps, and Conductor task domains to give a noisy or premium tenant its own worker pool |
| **Horizontal scale of the engine** | Several stateless Conductor server instances behind a load balancer share PostgreSQL. Conductor's deployment docs describe this setup scaling to millions of concurrent executions |
| **Visibility** | Queue depth and poll metrics per task type (Prometheus) drive autoscaling and alarms; every execution is inspectable |

The LLM quota stays the binding constraint at high volume. Conductor makes that limit a queue with a predictable wait, not a wave of failed runs.

### Hosting

- **Conductor server:** at least two instances behind a load balancer, as containers on a managed Kubernetes platform (or Amazon ECS/EKS).
- **PostgreSQL** (Amazon Aurora or RDS), recommended by Conductor for production. It holds persistence, queues and the search index, so no Elasticsearch is needed. Private networking only.
- **Workers:** one container deployment per task type, autoscaled on queue depth.
- **Payloads:** S3 for external payload storage, with a lifecycle that purges personal data after the run ends.
- **Retention:** remove completed executions after the retention period.
- **Security:** encryption at rest and in transit; workers read connection credentials from Secrets Manager as today.

### Risks and costs

- **A platform to run.** A Java server, PostgreSQL and worker fleets need upgrades, on-call, capacity planning and a security review. This is the main cost compared with a managed AWS service.
- **Translation layer.** `forms-workflow/v1` has to compile to Conductor definitions, and the app's Runs view reads executions from Conductor. Both are well defined, but they're new code.
- **The LLM quota is still the ceiling.** Conductor queues work against it gracefully but doesn't raise it.

### Alternatives considered

| | **Conductor OSS** (recommended) | **Lambda durable functions** | **AWS Step Functions** | **Temporal** | **Conductor-style, self-built** on SQS + DynamoDB + Lambda |
|---|---|---|---|---|---|
| Model | State machine, a queue per task type, polling workers | Checkpointed steps in one function | Managed state machine | Workflow code replayed from history | Same as Conductor, built by us |
| Free long waits | Yes (`HUMAN`, `WAIT`) | Yes | Yes (callback tokens) | Yes (signals, timers) | Yes |
| Separate scaling per kind of work | **Native** | Via gateways | A Lambda per step type | Native (task queues) | Native |
| LLM call holds compute while waiting | One slot in a high-concurrency worker | A Lambda per call | None with the direct Bedrock integration | One slot in a worker | A Lambda per call |
| Rate limits and retries per step type | **Built in** | Retries built in, limits via gateways | Retry/Catch built in | Built in | We build them |
| Fit with workflows as JSON data | **High** (definitions are JSON) | Medium | Medium | Low (code-first) | High |
| Operations | We run server and database | Managed | Managed | We run it, or Temporal Cloud | Serverless, but we own the engine |
| Portability | Cloud-portable | AWS | AWS | Cloud-portable | AWS |

**Why Conductor OSS:**
- Its model matches our workflows: JSON definitions, a step-by-step state machine, and **a queue and worker pool per kind of work**, which is exactly where an AI-heavy workload needs isolation.
- Rate limits, concurrency limits, retries with back-off, timeouts, `HUMAN` and `WAIT` tasks, task domains and a run UI are all built in.
- It's open source and proven at large scale.

**If running a server platform isn't acceptable:**
- **AWS Step Functions** is the managed fallback: one generic interpreter state machine, with direct Bedrock calls for AI steps.
- **Lambda durable functions** is the smallest change from today's code.

**Stop-gap in today's engine until then:** give each invocation a time budget and checkpoint/re-enqueue ("yield") when it's spent. The run is already saved after every step, so continuing it in a fresh invocation removes the single-invocation ceiling.

### Where the ideas come from

| Idea | Inspired by |
|---|---|
| A state machine with a queue and worker pool per task type; a decider and a sweeper; rate limits per task type | [Netflix Conductor / Conductor OSS](https://conductor-oss.github.io/conductor/devguide/architecture/index.html), [scaling workers](https://conductor-oss.github.io/conductor/devguide/how-tos/Workers/scaling-workers.html), [task definitions](https://conductor-oss.github.io/conductor/documentation/configuration/taskdef.html) |
| Durable execution: checkpoint per step, replay after a crash, waits with no compute | [Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html), [Temporal event history](https://docs.temporal.io/workflow-execution/event) |
| One job per action; checkpoints between actions; large payloads offloaded to blobs | [Azure Logic Apps](https://learn.microsoft.com/azure/logic-apps/logic-apps-limits-and-config) (the engine behind Power Automate cloud flows) |
| Async external work: `202 Accepted` + `Location` polling, webhook callback actions | [Logic Apps webhooks and async patterns](https://learn.microsoft.com/azure/connectors/connectors-native-webhook) |
| A max run duration that includes pending approvals (30 days) | [Power Automate limits](https://learn.microsoft.com/power-automate/limits-and-config) |
| Short waits in memory, long waits (≥ 65 s) offloaded to the database and resumed by URL or timer | [n8n Wait node](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.wait) |
| Callback tokens for human approval; direct model calls without a function | [Step Functions workflow types](https://docs.aws.amazon.com/step-functions/latest/dg/choosing-workflow-type.html), [Step Functions + Bedrock](https://docs.aws.amazon.com/step-functions/latest/dg/connect-bedrock.html) |
| Heartbeats for long activities; Continue-As-New to bound history | [Temporal long-running activities](https://docs.temporal.io/design-patterns/long-running-activity), [Continue-As-New](https://docs.temporal.io/design-patterns/continue-as-new) |
| Tenant fairness on a shared queue | [Amazon SQS fair queues](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-fair-queues.html) |

## Reference

### Gateway API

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
| GET | `/connections/{id}/tools?submissionId=…` | Engine | The MCP server's tools, or the REST connector's actions as tools, that the automation may use |
| POST | `/connections/{id}/tools/{tool}` | Engine | `{submissionId, stepId, arguments}` → `{isError, result, durationMs}`; 403 `connection_not_allowed` / `tool_not_allowed` outside the definition |
| POST | `/connections/{id}/actions/{action}` | Engine | A REST connector's action (call_action steps, review requests): `{submissionId, stepId, input}` → `{ok, status, output, error, request (masked), response, durationMs, attempts}`; 403 for actions the definition doesn't use |
| * | `/admin/…` | App | Config API, see [Admin API](#admin-api) |

Engine calls use `Authorization: Bearer <engine key>` of the automation that owns the submission.
Admin calls use the dev token locally or an IMS token in Experience Workspace.

### Admin API

Under `/adobe/forms/af/admin`, with `Authorization: Bearer <ADMIN_DEV_TOKEN>` locally (an IMS token
in Experience Workspace, see [IMS sign-in](#ims-sign-in)). Secrets go in and never come back out: responses carry secret ids and
masked values only.

| Method | Path | Purpose |
|---|---|---|
| GET | `session` | Who's signed in; engine, LLM and generator status. A rejected sign-in answers 401/403 with `details` ([IMS sign-in](#ims-sign-in)) |
| GET | `connections` | `{connections, needed}`: connections with masked credentials, plus `usedBy` (automations and their steps), `health` (`{ok, label, reason}`: tool discovery errors, no credential, a failed last test), `calls24h` and `lastCall`; `needed`: services automations wait for (placeholder steps, or connection ids that don't exist, e.g. a preset not connected yet) with the automations and steps |
| GET | `connections/{id}/activity` | `{events}`: added, credential stored, tools discovered or failed, last test, and the tool and action calls of runs (newest first, at most 25) |
| GET | `secrets` | Stored secrets, masked |
| POST | `connections` | MCP server `{type: "mcp", name, id?, description?, url, auth: {type: none\|bearer\|headers, headers?}, credential?}` (a token, or an object of header values) |
| POST | `connections` (REST) | `{type: "rest", name, id?, description?, baseUrl, auth: {type: none\|api_key\|bearer\|basic\|oauth2, in?, name?, tokenUrl?, scope?, clientAuth?}, defaultHeaders?, timeoutMs?, actions?, credential?, curl?: {command, storeCredential}, preset?: slack\|email\|salesforce}`; a preset fills in what isn't given (base URL, auth, actions, id, name); the credential is a key or token, `{username, password}` or `{clientId, clientSecret}`. With `curl.storeCredential: true` (the user's consent), the credential is read from the command for the chosen auth. Actions take `bodyEncoding: json\|form` and parameters an optional `example` and `default` (used when a step gives no value; agents may leave such a parameter out) |
| PATCH, DELETE | `connections/{id}` | Update an MCP server or REST connector (moving it to another host, or changing its auth, drops the credential); remove a connection (409 while an automation uses it) |
| POST | `connections/{id}/actions` | REST: add an action |
| PUT, DELETE | `connections/{id}/actions/{name}` | REST: replace (or rename) an action; delete it |
| POST | `connections/{id}/import-curl` | REST: `{command}` → `{action, notes}`; parsing only, nothing is saved or sent |
| POST | `connections/import-curl` | `{command}` → a new connector's draft: `{connector: {name, id, baseUrl, auth}, action, credential: {found, label?, masked?}, notes}`; parsing only, the credential is never returned |
| PUT, DELETE | `connections/{id}/credential` | Store `{value}` or remove the credential |
| POST | `connections/{id}/discover` | MCP: list and remember the server's tools |
| POST | `connections/{id}/test` | MCP: `{tool, arguments}` → `{isError, result, durationMs}` (sent with the test flag). REST: `{tool: <action>, arguments}` → the masked request, response, output and duration |
| POST | `automations/generate` | `{prompt, form, reviewFormUrl, generator}` → definition, `generatedBy`, requirements, `services` |
| POST | `automations/generate`, `automations/refine` with `Accept: application/x-ndjson` | The same, streamed: one JSON object per line, `{"phase": {id, label, detail?, ai?, expectedMs?, tone?}}` as each phase starts, then `{"result": …}` or `{"error": {status, error, message}}`. Closing the request cancels the LLM call (`499 cancelled`, no fallback) |
| POST | `automations/refine` | `{definition, instruction, form, generator}` → definition, `changes`, `refinedBy`, `refinementId`, `services` |
| POST | `automations/validate` | `{definition, form}` → `{valid, errors: [{message, stepId}], requirements}` |
| POST | `automations/bind` | `{definition, stepId, connectionId, form}` → the placeholder connected in place: `{definition, stepId, type, summary, changes, requirements}`; 404 for an unknown connection, 409 without a credential |
| GET, POST | `automations` | List, or create `{name, form, prompt, definition, generationId, refinementIds}` |
| GET, PATCH | `automations/{id}` | Detail; update `{name, definition, refinementIds, generationId?}` (validated; a live automation is redeployed first). With `generationId` (the wizard's **Generate again** on a saved draft), the prompt and generator labels come from that generation |
| POST | `automations/{id}/test` | Sample submission (multipart or JSON) → test run |
| POST | `automations/{id}/activate`, `automations/{id}/deactivate` | Deploy and turn on; pause |
| DELETE | `automations/{id}` | Drafts and paused automations only (409 `automation_active` otherwise; 409 `read_only` for config-file ones; 404 outside the site). Deletes its engine workflow and every version (in AWS: `ACTIVE` and each `VERSION#`), its own secrets (webhook signing secret, engine key, webhook URL), the generated draft when no other automation came from it, then `META`. Runs and review links stay until they expire, stamped with its name. → `{id, name, form, removed: {automation, versions, secrets, generation}, runs}` |
| GET | `runs?automationId=&limit=`, `runs/{submissionId}` | Run list; detail with the engine run, trace and definition |

`changes` lists, per step, whether it was added, removed, moved or changed, with the settings'
before and after values (`packages/workflow-runtime/src/diff.js`). `generatedBy` and refinement labels come from the
gateway's own records, not from the client.

The local web server adds `/dev-content/list` and `/dev-content/source/{path}` (same token), a
subset of the DA admin API used to list forms and bind automations locally.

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

- response `{decision, confidence, summary, fields, nextAction: continue|needs_human|request_more_info|reject}`:
  the schema of an agent step's `submit_result` tool, and its output (`steps.<id>.output`).
- request `{task, instructions, submission: {id, form, data, attachments[]}, context}`: in agent
  steps, the instructions and input are sent to the LLM instead; customer agents are reached as
  MCP servers rather than through this request.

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
   the gateway with the engine key (`PATCH /submissions/{id}`, `GET /connections/{id}/tools`,
   `POST /connections/{id}/tools/{tool}`, `POST /connections/{id}/actions/{action}`,
   `POST /resume-links`). Parameters (threshold, connection ids, tools, review form URL) come from a
   data store keyed by automationId, or from the event. Agent steps need an LLM tool-use loop:
   Fusion would need an AI agent module that can call those broker routes as tools, or the gateway
   would have to host the loop (`packages/workflow-runtime/src/agent.js`) behind a route; neither is built or verified.
   Fusion has no "wait for form": route `submission.resumed` (same webhook, router on `type`)
   and look up the claim by `correlation.resumeOf`.
3. Check whether Fusion's `sha256()` accepts a base64-decoded HMAC key; if not, verify signatures in a
   small proxy in front of Fusion.
4. Implement the adapter with the calls above, set `ENGINE_TYPE=fusion`, and expose the gateway on
   public HTTPS (`GATEWAY_PUBLIC_URL`) so Fusion can call back and download attachments.
5. For the run diagram, `getRun` has to return trace entries keyed by the definition's step ids
   (`{stepId, status, branch, input, output, durationMs}`), for example by naming each Fusion module
   after its step id and mapping the execution log details. Until then, runs show the automation's
   definition without the step states.

## Production mapping

| Hackathon | Production |
|---|---|
| Gateway runtime routes | The `forms.adobe.com` edge (multipart, `x-message-id`) and the FSS collector + `workflow` validator in `aem-forms-shared`'s `aem-forms-submissionconfig-reader` (reads `fd:submit` from the published form instead of trusting `?automationId`); the collector stores the files in S3 |
| Gateway status and resume routes | The workflow API Lambda, behind the edge's `/adobe/forms/af/workflow/*` route |
| In-process delivery with retries | SNS `form-submission.fifo` → SQS FIFO workflow queue (filter `submit-route` = `workflow`), workflow consumer Lambda, DLQ |
| `MemoryStore` / `FileStore` | Submission Store and Automation Config Store |
| Secret store with `SECRETS_MASTER_KEY` | Secrets manager / KMS |
| Admin API with dev token | Config API with IMS auth and org/site permissions |
| Local engine | Workfront Fusion (or another engine) behind the adapter |

## Limitations

- Single-process store; `update()` is atomic only in memory.
- No captcha, rate limiting or per-tenant caps; CORS allows any origin by default
  (`CORS_ALLOWED_ORIGINS`).
- Only the `full` payload mode; no attachment URL re-issue endpoint, no DLQ replay.
- Resume tokens are random, stored hashed, not tied to the user.
- The SSRF check is name-based for engine webhooks. For REST connectors (base
  URL and OAuth token URL) and MCP servers, the gateway also checks what the host name resolves to
  (on Node), but the address can change between the check and the request.
- Admin auth is a single dev token locally. IMS sign-in follows da-admin's approach but hasn't
  been run against IMS with a real da.live token; anyone in an allowed email domain is an admin
  (no per-user permissions, no check against the site's DA permissions).
- One generator template (claim triage). The step language has no loops or parallel branches.
- MCP: Streamable HTTP only (the older HTTP+SSE transport isn't supported), no OAuth for MCP
  servers (Bearer or custom headers), tools only (no resources or prompts), tool results capped at
  20 kB. Agent steps run in the engine with the engine's LLM settings; there's one LLM for all
  steps.
- Service detection for "X isn't connected" is keyword-based (a fixed list of SaaS names plus
  "Run/Use/Check with/Add … to <Name>" and "in/with/from <Two Or More Words>").
- Binding a placeholder is keyword-based (tool and action names against the step's sentence);
  check the step it opens.
- Connections catalog: the drawer covers the right part of the grid; there's no table view (worth
  adding beyond about 30 connections). Activity lists the latest 25 events and reads every run's
  audit records, which is fine locally but wouldn't scale as is.
- Slack's Web API reports some errors with HTTP 200 and `"ok": false`; REST connectors judge
  success by status code only, so such a failure counts as sent (the mock answers 401 or 400).
- REST connectors: JSON or flat form-encoded bodies (no multipart or nested form fields), no
  pagination, no OAuth authorization-code flow (client credentials only), responses up to 1 MB.
  cURL import reads common options only (`-X`, `-H`, `-d` and its variants, `--json`, `-u`,
  `-G`, `--url`); others are ignored with a note. Base URL, name and sign-in inference are
  heuristics; check them in the preview. A connector can't send a credential inside the body
  (Vonage-style `api_key` fields); such APIs need a `{{parameter}}` filled by the workflow. The OAuth token
  cache is per gateway process. The template's REST matching is keyword-based.
- Experience Workspace mode has been run against local stand-ins only (`npm run smoke:ew`); see
  [what only a signed-in user can verify](#what-only-a-signed-in-user-can-verify). Only
  `?ref=local` reaches a gateway on localhost; other refs need the gateway on an HTTPS URL.
  Forms in DA are documents with the form JSON as code: DA's editor isn't a form editor.
- Workflow submit is for adaptive (JSON) forms; document-based forms aren't supported.
- `da:seed --remove-sheets` / `--only-remove` didn't take effect on the real site: DA's `DELETE`
  on `/source` answers 204 even when nothing was deleted, and admin.hlx.page refuses to unpublish
  while it still sees the source. The old sheets (`/forms/claim.json`, `/forms/review.json`,
  `/forms/claim-sheet.json`, `/forms/claim-sheet-page`) are left in place by choice; the forms
  don't use them.
