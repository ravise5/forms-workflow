# From Submit to Done: runtime path (hackathon)

Local, engine-neutral implementation of the runtime path for agentic workflows on AEM Forms (EDS):
an EDS form submission starts an external workflow that runs AI agents (including the customer's
own agents) and human-in-the-loop steps that are themselves AEM forms.

Demo use case: Maya reports a car claim with photos. The workflow runs an AI damage assessor, a
policy lookup and the customer-owned **Acme Fraud Check** agent (MCP). Claims under $2,000 with low
risk are auto-approved; otherwise Ana, an adjuster, gets a link to a prefilled AEM review form. Her
submit resumes the workflow and Maya's status tracker moves to **Approved**.

Everything here is mock data. No secrets are committed; `.env` is generated locally.

## What's here

| Part | Where | Stands in for |
|---|---|---|
| `workflow` submit action, status tracker, resume mode | `../blocks/form/workflow.js` (form block) | Production code path in the boilerplate |
| Workflow gateway | `gateway/` | FSS `workflow` submit type + workflow consumer + Status & Resume API |
| Automation config | `config/automations.json` | Automation Config Store + secrets manager |
| Acme Fraud Check | `agents/acme-fraud-check/` | A customer-owned agent exposed over MCP (and plain HTTP) |
| Engine simulator | `simulator/` | The workflow engine (e.g. a Workfront Fusion scenario) |
| Demo pages and forms | `demo/` | Claim form (Maya) and review form (Ana) on an EDS site |

The gateway (`gateway/handler.js`) only uses Web APIs (Request/Response, Web Crypto, fetch), so it
can be deployed as an edge worker; `gateway/server.js` is the Node adapter. Nothing in this folder
is n8n- or Fusion-specific: the gateway delivers a signed event to the webhook URL configured for
an automation.

## Run the demo

Requires Node 22+. No dependencies to install for the services.

```bash
cd hackathon
npm start          # creates .env with fresh secrets on first run, starts all services
```

| URL | What |
|---|---|
| http://localhost:3001/hackathon/demo/ | Demo index |
| http://localhost:3001/hackathon/demo/claim.html | Maya's claim form |
| http://localhost:8790/ | "Inbox": Slack/email messages the workflow sent, plus execution traces |
| http://localhost:8787/adobe/forms/af/ | Workflow gateway |
| http://localhost:8791/mcp | Acme Fraud Check (MCP) |

Walkthrough:

1. Open the claim form. Use policy `P-88231`, describe "the rear bumper is dented and the tail light
   is cracked" and attach the sample photos from `demo/photos/`. Submit.
2. The thank-you message shows a live tracker: Received, AI reviewing, In review. The inbox shows
   the execution steps (damage assessor $3,400, policy active, Acme Fraud Check `low_risk (0.91)`)
   and a Slack message to Ana with a **Review claim** link.
3. Open the link. The review form is prefilled with the claim and the AI findings. Approve $3,150.
   Ana's own tracker shows her decision being recorded.
4. Maya's tracker flips to **Approved** ("We'll pay $2,650 after your $500 deductible").

Auto-approve path: policy `P-10442` and "a stone chipped the windshield" ($450).
Other mock policies: `P-66666` (fraud watchlist, high risk), `P-30017` (lapsed).

`SIM_STEP_DELAY_MS` in `.env` controls how fast the simulated steps run. `npm run reset` clears
stored submissions.

## Tests

```bash
npm test               # unit tests (node:test): signing, gateway, fraud agent
npm run smoke          # end-to-end over HTTP against freshly started services (ports +10000)
npm run smoke:browser  # end-to-end in Chromium through the real form block (needs `npm install`
                       # in the repository root for Playwright)
npm run lint           # root ESLint rules with the Node environment
```

The form block changes are covered by `../test/unit/workflow.test.js` (`npm run test:unit` in the
repository root).

## How it works

```mermaid
sequenceDiagram
  participant F as Form block
  participant G as Gateway
  participant E as Engine (simulator / Fusion)
  participant A as Acme Fraud Check (MCP)
  F->>G: POST submit/{form}?automationId=… (multipart: data + photos)
  G-->>F: 201 {submissionId, statusUrl}
  G->>E: signed CloudEvent submission.created (attachment URLs)
  E->>G: PATCH submissions/{id} PROCESSING
  E->>A: tools/call check_claim_fraud (agent task contract)
  E->>G: PATCH IN_REVIEW, POST resume-links
  E-->>E: Slack/email Ana the review link
  F->>G: GET resume/{token} (prefill), POST submit/{form}?resume=…
  G->>E: signed CloudEvent submission.resumed (correlation.resumeOf)
  E->>G: PATCH original COMPLETED
  F->>G: GET statusUrl (polling)
```

### Form block

A form opts in through its definition; it only references an automation:

```json
"properties": {
  "fd:submit": {
    "actionName": "workflow",
    "workflow": { "automationId": "auto_claims_fnol", "statusLabels": { "completed": "Approved" } }
  }
}
```

The gateway base URL comes from `setWorkflowGatewayUrl()`, the `workflow-gateway` page metadata or
defaults to `https://forms.adobe.com/adobe/forms/af/`. See
[`docs/context/workflow-submission.md`](../docs/context/workflow-submission.md).

### Event contract

CloudEvents 1.0, structured mode, sent as `application/json` (per automation:
`target.contentType`).

```json
{
  "specversion": "1.0",
  "type": "com.adobe.forms.submission.created",
  "source": "urn:adobe:forms:acme/insurance/hackathon/demo/forms/claim",
  "id": "evt_…",
  "time": "2026-12-07T10:15:00.000Z",
  "subject": "sub_…",
  "datacontenttype": "application/json",
  "dataschema": "https://forms.adobe.com/schemas/submission/v1",
  "data": {
    "submissionId": "sub_…",
    "automationId": "auto_claims_fnol",
    "form": { "id": "hackathon/demo/forms/claim", "locale": "en" },
    "site": { "origin": "http://localhost:3001", "hostname": null },
    "data": { "policyNumber": "P-88231", "photos": [{ "attachmentId": "att_…", "name": "bumper-1.svg", "url": "…" }] },
    "attachments": [{ "id": "att_…", "field": "photos", "name": "bumper-1.svg", "contentType": "image/svg+xml",
      "size": 860, "url": "…?expires=…&sig=…", "expiresAt": "…" }],
    "correlation": { "resumeOf": null, "parentSubmissionId": null, "executionRef": null },
    "links": { "self": "…/submissions/sub_…", "status": "…/submissions/sub_…/status?token=…" }
  }
}
```

`com.adobe.forms.submission.resumed` has the same shape, with `correlation.resumeOf` set to the
original submission and `correlation.executionRef` copied from it.

Headers ([Standard Webhooks](https://www.standardwebhooks.com)): `webhook-id` (the event id, stable
across retries), `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256(id.timestamp.body)>`
with the base64 key from the `whsec_…` secret, and `Idempotency-Key: <submissionId>`. Delivery is
at-least-once: 5xx, 408, 429 and network errors are retried with exponential back-off; other 4xx
fail fast (`DELIVERY_FAILED`). `lib/webhooks.js` signs and verifies; it is tested against the
Standard Webhooks reference vector.

### Gateway API

All routes are under `/adobe/forms/af`, mirroring the FSS layout.

| Method | Path | Caller | Purpose |
|---|---|---|---|
| POST | `/submit/{base64(formPath)}?automationId=…` | Browser | New submission (multipart or JSON); files are stored and sent as expiring signed URLs |
| POST | `/submit/{base64(formPath)}?resume={token}` | Browser | Resumed submission; the token is single use, but released again if delivery fails |
| GET | `/submissions/{id}/status?token=…` | Browser | `{status, publicMessage, history, updatedAt}` |
| PATCH | `/submissions/{id}` | Engine | `{status?, publicMessage?, outputs?, executionRef?}` |
| POST | `/resume-links` | Engine | `{submissionId, formUrl, prefill, expiresIn?}` → `{token, url, expiresAt}` |
| GET | `/resume/{token}` | Browser | `{submissionId, data, expiresAt}`; 404 unknown, 410 used or expired |
| GET | `/submissions/{id}/attachments/{attachmentId}?expires=…&sig=…` | Signed URL | Attachment download |

Engine calls use `Authorization: Bearer <engine key>` for the automation that owns the submission.
Statuses: `QUEUED, DELIVERED, PROCESSING, AWAITING_INPUT, IN_REVIEW, COMPLETED, REJECTED, FAILED,
DELIVERY_FAILED`; engines can set `PROCESSING` through `FAILED`. A form must be listed in the
automation's `forms` to submit to it.

### Agents

Every agent step uses the agent task contract:

- request `{task, instructions, submission: {id, form, data, attachments[]}, context}`
- response `{decision, confidence, summary, fields, nextAction: continue|needs_human|request_more_info|reject, audit}`

Acme Fraud Check exposes it as the MCP tool `check_claim_fraud` (`POST /mcp`, Streamable HTTP with
JSON responses, `outputSchema` + `structuredContent`) and over plain HTTP (`POST /agent`). It is
deterministic: the demo claim returns `low_risk` with confidence 0.91. Calls require
`Authorization: Bearer $ACME_FRAUD_API_KEY`.

## Configuration and secrets

`config/automations.json` maps an automationId to its target and **references** its secrets:

```json
"auto_claims_fnol": {
  "forms": ["/hackathon/demo/forms/claim"],
  "target": { "url": "env:AUTO_CLAIMS_FNOL_WEBHOOK_URL", "contentType": "application/json" },
  "secretRef": "env:AUTO_CLAIMS_FNOL_WEBHOOK_SECRET",
  "engineKeyRef": "env:AUTO_CLAIMS_FNOL_ENGINE_KEY"
}
```

The gateway refuses literal secrets in this file. Form definitions are publicly readable, so they
only carry the automationId. Values live in `.env` (see `.env.example`; `npm run init` generates
them). The webhook URL can be a reference too, because engine webhook URLs often act as credentials.
`GATEWAY_ALLOW_LOCAL_TARGETS=true` lets the gateway deliver to the local simulator; without it,
targets must be HTTPS and not resolve to private addresses by name. Redirects from targets are not
followed. Services listen on `127.0.0.1` unless `BIND_HOST` is set.

## Connecting a real engine (Workfront Fusion custom webhook)

1. **Expose the gateway.** The engine calls back (PATCH, resume links) and downloads attachments,
   so the gateway needs a public HTTPS URL: deploy `gateway/handler.js` as an edge worker, or use
   an approved tunnel. Set `GATEWAY_PUBLIC_URL` to it; status, attachment and resume URLs are built
   from it, and the demo pages served by `npm start` pick it up. On an EDS site, set the
   `workflow-gateway` page metadata to `<public URL>/adobe/forms/af/`.
2. **Create the webhook.** In Fusion, add a scenario starting with *Webhooks > Custom webhook*.
   Enable **JSON pass-through** (raw body) and **Get request headers**. Put its URL in
   `AUTO_CLAIMS_FNOL_WEBHOOK_URL` and set `GATEWAY_ALLOW_LOCAL_TARGETS=false`.
3. **Verify signatures.** Compute HMAC-SHA256 of `{{webhook-id}}.{{webhook-timestamp}}.{{raw body}}`
   with the base64 key (the secret without `whsec_`) and compare it with the value after `v1,`;
   also check the timestamp is recent. Check in the sandbox that Fusion's `sha256()` accepts a
   base64-encoded HMAC key; if it can't, verify in a small proxy in front of Fusion.
4. **Respond quickly.** Optionally use a *Webhook response* module returning 202 and
   `{"executionId": "…"}`; the gateway stores it as `executionRef`.
5. **Rebuild the flow.** Mirror `simulator/claims-workflow.js` with HTTP modules (or Fusion's AI
   and MCP modules): `PATCH /submissions/{id}` with `Authorization: Bearer <engine key>`, call Acme
   Fraud Check (MCP, or `POST /agent`), then `POST /resume-links` and send the link via Slack or
   email. Fusion has no wait-for-form step, so route `submission.resumed` events (same webhook,
   router on `type`) and look up the claim by `correlation.resumeOf`.
6. Stop the simulator (or leave it running; it only receives events sent to its own URL).

## Production mapping

| Hackathon | Production |
|---|---|
| `POST /submit/…` in the gateway | FSS collector; `workflow` validator in `aem-forms-shared`'s `aem-forms-submissionconfig-reader`, which reads `fd:submit` from the published form instead of trusting `?automationId` |
| In-process delivery with retries | SNS → SQS FIFO workflow queue (filter on `submit-route`), workflow consumer Lambda, DLQ |
| `MemoryStore` / `FileStore` | Submission Store (retention, encryption at rest) |
| `config/automations.json` + `.env` | Automation Config Store + secrets manager |
| Status, PATCH, resume routes | Status & Resume API on forms.adobe.com |

## Limitations

- Single process store; `update()` is atomic only in memory. Use a Durable Object or similar at the edge.
- No captcha, rate limiting or per-tenant concurrency caps; CORS allows any origin by default.
- Only the `full` payload mode; no `thin`/`masked` modes, no attachment URL re-issue endpoint and
  no DLQ replay.
- Resume tokens are opaque random tokens stored hashed (not JWTs) and aren't tied to the user.
- The SSRF check is name-based; it doesn't resolve DNS.
- Workflow submit is for adaptive (JSON) forms; document-based (sheet) forms aren't supported yet.
- The review form lists photo links rather than thumbnails.

## Next: Form Automations app (Experience Workspace)

The app writes the same pieces this phase reads:

- An authenticated config API over the automation store (create, enable, list) and a secrets store;
  the app never persists secrets.
- Writing `fd:submit` (`actionName: workflow`, `automationId`) into the form when an automation is
  activated.
- An engine adapter once the engine is decided (e.g. Fusion: create a scenario from a template and
  its custom webhook, then store the webhook URL and generated secret as references).
- Agent registry (name, MCP/A2A/HTTP URL, auth reference) and a test call using the agent task
  contract; Acme Fraud Check is ready to register.
- Runs view from the submission store (`history`, `outputs`, `delivery`, `executionRef`).
