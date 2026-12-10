# Workflow Submission

The `workflow` submit action hands a submission to an external workflow engine through the
workflow gateway (the Forms Submission Service in production; `hackathon/gateway` locally). The
workflow can run agents and human-in-the-loop steps; the form shows the workflow's status and can be
reopened as a prefilled "resume" form.

Code: `blocks/form/workflow.js`, loaded on demand by `form.js` for workflow forms (and for DA
sheet forms whose submit configuration is in their own workbook, to look for it).
Supported for adaptive (JSON) forms and for document-based (sheet) forms in DA.

DA sheet forms: when the sheet's submit row has an `Action` that isn't a SharePoint or Google
spreadsheet, `setupForm()` reads `{form}.json?sheet=submit-action-workflow`
(`readSheetWorkflowConfig`). A row there (`Id | AutomationId`, or `ResumeOnly`) becomes
`fd:submit: {actionName: 'workflow', workflow}` on the sheet's definition, which then follows the
flow below.
- `submit.js` posts sheet workflow forms multipart (`sheetSubmissionBody`): `data` holds the
  fields, each file field as `[{name, size, mediaType}]` with the files the file component
  reported, plus one part per file named `/{field}/{fileName}`.
- Resume prefill sets the rows' `Value` by name; in FSS mode a hidden `resumeToken` row is added.
- The form path FSS sees is the sheet's `.json` path.

## Configuration

In the form definition (publicly readable, so never put secrets or webhook URLs here):

```json
"properties": {
  "fd:submit": {
    "actionName": "workflow",
    "workflow": {
      "automationId": "auto_claims_fnol",
      "resumeOnly": false,
      "statusLabels": { "processing": "AI reviewing", "completed": "Approved" }
    }
  }
}
```

- `automationId`: the automation the gateway delivers the submission to.
- `resumeOnly`: the form can only be opened from a resume link (e.g. a review form).
- `statusLabels`: overrides for `received`, `processing`, `review`, `completed`, `rejected`.

Gateway base URL, first match wins: `setWorkflowGatewayUrl()` (constant.js), `?gateway=` on the
page (loopback URLs only, for local development, so a link can't send submissions elsewhere), the
`workflow-gateway` page metadata, `WORKFLOW_GATEWAY_URL` (`https://forms.adobe.com/adobe/forms/af/`).

Submit mode, page metadata `workflow-submit` (or `?workflow-submit=` for local testing):

- `gateway` (default): the gateway contract below.
- `fss`: like any Forms Submission Service form. The action is
  `{collector}submit/{btoa(formPath)}`, with the collector URL from `?workflow-collector=` (loopback
  only), else the `workflow-collector` metadata, else `WORKFLOW_GATEWAY_URL`. The gateway URL above
  is then the workflow API, used for status and review prefill. Local setup: `npm run local:aws` in
  `hackathon/`.

Forms can also be stored in DA as documents whose `form` block holds the form JSON as code
(`<pre><code>`); the block renders it like a Universal Editor embed. The Form Automations app reads
and updates them (`tools/form-automations/ew.js`); see `hackathon/README.md`.

## Flow

1. `setupForm()` (form.js) sees `actionName: workflow` (outside edit mode) and calls
   `prepareWorkflowSubmission()` before the model is created:
   - New submission: action = `{gateway}submit/{btoa(formPath)}?automationId={id}`. `formPath` is
     resolved like other submission-service actions.
   - Resume mode (`?resume=<token>` on the page): `GET {gateway}resume/{token}` returns
     `{submissionId, data}`; `data` is merged into `formDef.data` so the model imports it, and the
     action becomes `{gateway}submit/{btoa(formPath)}?resume={token}`.
   - Invalid, used or expired token, unreachable gateway, or `resumeOnly` without a token: the form
     is replaced by `createUnavailableForm(message)` (`data-workflow-state="unavailable"`).
2. `registerWorkflowForm()` marks the form `data-submit-type="workflow"`.
3. Submission is af-core's normal submit: multipart with `data`, `submitMetadata` and one part per
   file named `/{field}/{fileName}`. `extractIdFromUrl()` ignores the query string, so the form id
   derived from the action is unaffected.
   In FSS mode, a resume form gets a hidden `resumeToken` field holding the token, since af-core
   exports only data bound to fields. The resumed submission then travels the same path as the
   original one.
4. `submitSuccess()` (submit.js): when the form is a workflow form, `workflowResponse()` reads
   `{submissionId, statusUrl}` from the body (gateway mode), or the FSS `x-message-id` header. In
   FSS mode the status URL is `{gateway}submissions/{id}/status?site={org}/{site}`, and the tracker
   shows `QUEUED` while it answers 404, because the message is still on its way through SNS and
   SQS. Then the thank-you message is shown, the form is hidden
   (`data-workflow-state="submitted"`) instead of reset, and `showWorkflowStatus()` inserts the
   tracker after the message. Other submit types are unchanged.

## Status tracker

`createStatusTracker({ statusUrl, reference, labels })` renders an ordered list of four steps and a
`role="status"` message, and polls `statusUrl` every 3 s (doubling up to 30 s after errors). It
stops on a terminal status or when removed from the page.

| Status | Step |
|---|---|
| `QUEUED`, `DELIVERED` | Received |
| `PROCESSING` | Processing |
| `IN_REVIEW`, `AWAITING_INPUT` | In review |
| `COMPLETED` / `REJECTED` | Completed / Rejected (terminal) |
| `FAILED`, `DELIVERY_FAILED` | The step in progress is marked failed (terminal) |

Step states are exposed as `data-state` (`done`, `current`, `pending`, `skipped`, `failed`,
`rejected`). "In review" is `skipped` when a completed workflow never entered review (from
`history` in the status response). The status response's `publicMessage` is shown below the steps.

## Gateway contract used by the block

| Request | Response |
|---|---|
| `POST submit/{formRef}?automationId=…` | `201 {submissionId, statusUrl}` |
| `POST submit/{formRef}?resume=…` | `201 {submissionId, statusUrl, resumeOf}`; `statusUrl` tracks the resumed submission, the tracker shows `resumeOf` as the reference |
| `GET resume/{token}` | `200 {submissionId, data, expiresAt}`, `404` unknown, `410` used or expired |
| `GET {statusUrl}` | `200 {status, publicMessage, history, updatedAt}` |
| FSS mode: `POST {collector}submit/{formRef}` | `201`, `x-message-id: {submissionId}` |
| FSS mode: `GET submissions/{id}/status?site=` | As `statusUrl`; `404` until the workflow service has taken the message |

The engine side of the contract (CloudEvents, signatures, status updates, resume links) is documented
in `hackathon/README.md`.

## Setting it up: Form Automations app

`tools/form-automations.html` (+ `tools/form-automations/`) is an Experience Workspace fullscreen app
(DA App SDK) that creates automations from a plain-language description, registers MCP servers as
connections (tools discovered and tested through the gateway), defines custom REST connectors for
APIs without MCP (actions by hand or imported from cURL; run by deterministic `call_action` steps
or used as agent tools, always through the gateway), stores connection credentials
(write-only, through the gateway's admin API) and shows runs. Activating an
automation writes only `fd:submit.workflow.automationId` (and `actionName: workflow`) into the form
definition.

Workflows are shown as a flow diagram (`views/diagram.js`: dependency-free auto-layout, DOM nodes
over an SVG edge layer, labeled branches that merge back). In the wizard's review step it's
editable (`views/workflow-editor.js`, `views/step-editor.js`): select a step to edit it in a side
panel, add/move/delete steps, refine with a follow-up instruction (`POST admin/automations/refine`,
which returns a step-level diff). Edits are pure functions on the definition
(`views/workflow-edit.js`), validated by the gateway (`POST admin/automations/validate`) before
save. In Runs (and the wizard's test step) the engine's trace is overlaid on the diagram: per-step
state, the path taken, and step inputs, outputs and durations; it polls while the run is live.
Labels stay honest: assessment steps say "rules (no AI)" unless an LLM is configured, and generated
or refined workflows say whether rules or an LLM produced them. `agent` steps run an LLM tool-use
loop over the MCP connections they're allowed to use (the engine calls tools only through the
gateway's broker routes, which hold the credentials); without an LLM they're never faked: they hand
the run to a human_review step (or follow `onError`). Their node shows the model and tool chips, and
the run details show each tool call (connection, tool, arguments, result, duration) and the
structured result. Without the SDK (page opened directly) it runs in local mode against the hackathon
gateway. Inside Experience Workspace (`?ref=local` frames `http://localhost:3000`), it uses the SDK's
IMS token (validated by the gateway: client `darkalley`, IMS profile, email domain) and site, lists
forms stored as DA documents, and on Activate writes the automation id into the embedded form JSON
and previews the page; see `hackathon/README.md` ("Run in Experience Workspace").
