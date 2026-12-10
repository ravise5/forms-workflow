# forms-workflow-service

AEM Forms submission consumer that runs **agentic form workflows**: when a form whose submit action
is `workflow` is submitted, it runs the automation's workflow (`forms-workflow/v1`: agent steps with
MCP and REST tools, decisions, REST actions, human review through AEM forms) with the
[workflow runtime](../../packages/workflow-runtime/README.md), and stores the run, the status the
submitter sees and any review links in DynamoDB.

Built on the FSS consumer template (Handler, `SubmissionProcessor`, helix-deploy) and modeled on the
Marketo consumer. This folder is ready to become its own repository; nothing here has been deployed.

```
form submit → FSS collector → SNS form-submission.fifo (submit-route = workflow)
  → SQS form-submission-workflow.fifo → this Lambda (SQS event source mapping, decision D3)
     Handler.processRecords → WorkflowProcessor.process → runtime.submit
       new submission: the automation's active definition (DynamoDB) → steps → run, status
       review form (resumeToken): the waiting run continues
```

## Submit type and configuration

- Submit type `workflow` (`getSubmissionType()`); the form's `fd:submit`:
  `{"actionName": "workflow", "workflow": {"automationId": "auto_…"}}`; the shared library turns it
  into `config.workflow = [{automationId}]` (`getConfigs()`).
- Review forms: `{"workflow": {"resumeOnly": true}}`, and the submission carries a hidden
  `resumeToken` field (from the review link).
- The submission id is the SNS message id: what the collector returned to the browser as
  `x-message-id`, so the tracker can ask for the status.
- Files: the collector (once patched: `../fss-patches`, coming next) stores them in S3 and puts
  `{field, name, size, contentType, s3Key}` in the payload's `attachments`; steps get presigned URLs,
  only for keys under `uploads/{hostname}/` whose host belongs to the run's site.
- Site: from the form host `{ref}--{site}--{org}.aem.page|live`, else `WORKFLOW_SITE`.

## Results (the template contract)

| `process()` returns | When | Queue |
|---|---|---|
| `workflow_processed` (SUCCESS) | The run's state is stored: started, waiting for a review, finished, or failed in a business sense (the submitter is told); or a redelivery of a run that already executed | Deleted |
| `workflow_failed` (FAILED) | Transient: a store or AWS call failed before any step ran, or a redelivery while the first delivery may still be running | Retried (`batchItemFailures`), then the DLQ after 5 receives |
| `workflow_rejected` (REJECTED, new) | Permanent: no or paused automation, an unknown, used or expired review link, unknown site | Deleted, counted as a validation failure |

Steps never run twice for a submission: see the runtime's
[delivery guarantees](../../packages/workflow-runtime/README.md#delivery-guarantees).

## Changes from the consumer template

- `src/processor/WorkflowProcessor.js`, `src/runtime.js` (new), wired in `src/index.js`.
- `Handler.processRecords()`: the **SQS event source mapping** path. Lambda puts the queue's messages
  in `context.records`; the answer is `{batchItemFailures}`. Records are processed in order; at the
  first failure, it and every record after it are retried (FIFO). `index.js` routes records before
  the template's method check, and `queueSafe` fails the invocation when records get any other
  answer (e.g. a secrets error), so Lambda retries the batch instead of deleting it.
- `REJECTED_STATUS`: dropped and counted as a validation failure, never retried.
- The form definition is fetched only for processors that use it (`usesFormDefinition = false` here).
- `processSinglePost()` takes `workflow: {automationId}` for **test runs** of automations that aren't
  bound to the form yet, with the `x-workflow-test-key` header equal to `WORKFLOW_TEST_KEY`. Only
  a test run's `submissionId` and `attachments` are used; any other POST gets a new id and no files.
- Messages that fail for a transient reason before processing (the submit configuration or form
  unreachable) stay on the queue on the polling path too; the template deletes them with the
  misconfigured ones.
- `Handler.dependencies`: the shared library's AWS calls, replaceable in tests (no AWS in tests).
- `@adobe/helix-shared-secrets` (`.with(secrets)`, like the collector) loads
  `/helix-deploy/vega/forms-workflow-service` into `context.env`.
- The EventBridge polling path (`processQueueMessages`) still works.

## Settings

`env/params-dev.env` (Lambda environment, not secret; replace `ACCOUNT_ID`, kept out of this public
repo): `SQS_QUEUE_NAME`, `WORKFLOW_AUTOMATIONS_TABLE`, `WORKFLOW_RUNS_TABLE`,
`WORKFLOW_CONNECTIONS_TABLE`, `ATTACHMENTS_BUCKET`, `SECRETS_PREFIX`, `WORKFLOW_SITE`,
`RUN_LEASE_SECONDS`, `RECORD_TTL_DAYS`, `FORMS_SOURCE_LOCATION_CACHE`.

Secrets Manager `/helix-deploy/vega/forms-workflow-service` (JSON, loaded into `context.env`):
`LLM_API`, `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` (the Bedrock key, decision D4), and
`WORKFLOW_TEST_KEY` (only if test runs come through `processSinglePost`). Never logged.

## Infrastructure (provisioned separately; deploy creates only the Lambda)

| What | Setting |
|---|---|
| Lambda | `vega--forms-workflow-service`, Node 22, 2048 MB, timeout **600 s** (`wsk.timeout`) |
| Queue | `form-submission-workflow.fifo`, visibility 900 s (≥ `RUN_LEASE_SECONDS` 660 ≥ timeout 600), DLQ after 5 receives. AWS recommends visibility ≥ 6 × the function timeout (3600 s) for throttling retries; 900 s is safe here because an early redelivery is recognized as `pending` and retried, never run twice |
| Event source mapping | Batch size 1–5, no batching window, `FunctionResponseTypes: ["ReportBatchItemFailures"]`, maximum concurrency e.g. 5 (Bedrock rate limits) |
| SNS subscription | `form-submission.fifo` → the queue, `{"submit-route":["workflow"]}`, raw message delivery **off** (the Handler reads the SNS envelope) |
| Role | `vega-service-role-forms-workflow-consumer`: `sqs:ReceiveMessage`, `DeleteMessage`, `GetQueueAttributes`, `ChangeMessageVisibility` on the queue; DynamoDB `GetItem`, `PutItem`, `UpdateItem`, `DeleteItem`, `Query`, `Scan` on the three tables and their `gsi1`, `GetItem` on `forms-source-location-cache`; `s3:GetObject` on the attachments bucket; `secretsmanager:GetSecretValue` on `/helix-deploy/vega/forms-workflow-service` and `/helix-deploy/vega/forms-workflow/connections/*`; CloudWatch Logs |

## Dependencies

- **Shared library** (`@aemformssubmission/aem-forms-submissionconfig-reader`): there's no
  Artifactory token yet, so it's installed from a local clone copied into `vendor/` (git-ignored):
  `npm run vendor:shared -- /path/to/aem-forms-shared`, then `npm install`. Version 1.6.0 has no
  `workflow` type: a submit-configuration **cache miss** is retried until the patched library (see
  `../fss-patches`) is vendored or released; the FSS cache (`forms-source-location-cache`) is read as
  is. To use Artifactory: an `.npmrc` (never committed) with
  `@aemformssubmission:registry=<the Artifactory npm URL>` and its token, and the dependency
  `"@aemformssubmission/aem-forms-submissionconfig-reader": "<the release with workflow>"`.
- **Workflow runtime** (`@forms-workflow/runtime`): `file:../../packages/workflow-runtime` here; in
  its own repository, publish it (Artifactory) or copy the package in.
- Everything else comes from registry.npmjs.org.

## Tests

```bash
npm run vendor:shared -- /path/to/aem-forms-shared   # once
npm install --registry=https://registry.npmjs.org/
npm test            # unit + integration with coverage, then the gate (lines ≥ 90, branches ≥ 85)
```

- `test/unit`: `WorkflowProcessor` (statuses, site, resume, test runs), `Handler` (records, FIFO
  stop, rejections, cache miss, single POST and test key, polling), `index` (routing, `queueSafe`),
  `runtime` (which S3 keys get presigned URLs).
- `test/integration/WorkflowService.test.js`: SNS-wrapped SQS records through `main()`, the Handler,
  the processor and the runtime on in-memory fakes of DynamoDB and Secrets Manager: a claim to its
  review, the review to approval, redeliveries, a used link, a throttled write retried.
- No test calls AWS. The template's post-deploy test needs a deployed function and a real form.

## Becoming its own repository

Create the repository from the consumer template, then copy this folder's `src/`, `test/`, `env/`,
`scripts/`, `README.md` and the `package.json` dependencies and `wsk` block over it. Keep the
template's CI workflows, release configuration, `.claude` skills, `DoD.md` and ESLint setup.

## Definition of Done status (dev)

| Area | Status |
|---|---|
| Processor implemented and registered | Done |
| Config and secrets, `wsk` filled | Code done; `ACCOUNT_ID` placeholders; service secret exists |
| Tests, coverage gate, lint | Done (33 tests; lines 97.5 %, branches 91.6 %) |
| SQS queue and DLQ, SNS filter subscription | Exist in dev |
| Trigger | SQS event source mapping (D3): pending approval |
| Execution role | Pending approval |
| Deployed via CI | Blocked: repository, Artifactory token |
| Dashboard, alarms, Splunk log filter | Not started |
| Real submission confirmed downstream | Blocked: shared-library release and collector redeploy |

## Deploying (once access exists)

```bash
# with dev credentials (KLAM) and the Artifactory token in .npmrc
npm install
npm test
npx hedy -v --deploy --target aws --aws-region ap-south-1 \
  --aws-role arn:aws:iam::<account>:role/vega-service-role-forms-workflow-consumer \
  --params-file env/params-dev.env
aws lambda create-event-source-mapping --function-name vega--forms-workflow-service:<alias> \
  --event-source-arn <form-submission-workflow.fifo ARN> --batch-size 1 \
  --function-response-types ReportBatchItemFailures --scaling-config MaximumConcurrency=5
```
