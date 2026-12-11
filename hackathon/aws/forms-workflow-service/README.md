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
     Handler.processRecords → WorkflowSubmitProcessor.process → runtime.submit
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
- Files: the collector (once the FSS team applies the collector patch prepared for it) stores them in
  S3 under `uploads/{hostname}/{date}/{uuid}/{field}/{index}-{filename}` and puts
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

- `src/processor/workflow-submit-processor.js` (`WorkflowSubmitProcessor`, named as the
  `create-submission-processor` skill generates it: `getSubmissionType()` returns
  `ProcessingConfig.WORKFLOW_SUBMISSION_TYPE`, `getConfigs()` reads
  `submitConfig.config[getSubmissionType()]`), `src/runtime.js` (new), wired in `src/index.js`.
- The collector's file references (`payload.attachments`: `{field, name, contentType, size, s3Key}`)
  get ids, and each file field of the data references its files (`linkFiles`), so a workflow's
  `input.photos` gets presigned URLs as on the gateway path.
- `test/dev/server.mjs` (the template's dev server): also takes the service secret's JSON in
  `SERVICE_SECRET_JSON`, since helix-shared-secrets loads nothing locally. With
  `WORKFLOW_ALLOW_LOCAL_TARGETS=true`, and only there, tool calls may go to http and local addresses
  (the laptop's mocks); the Lambda always refuses them.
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
| Role | `vega-service-role-forms-workflow-consumer`: see [Role](#role-vega-service-role-forms-workflow-consumer) |

## Role (`vega-service-role-forms-workflow-consumer`)

Defined in [`iam/`](iam/), with `ACCOUNT_ID` placeholders:
[`trust-policy.json`](iam/trust-policy.json) (Lambda assumes the role) and
[`vega-service-policy-forms-workflow-consumer.json`](iam/vega-service-policy-forms-workflow-consumer.json):

| Statement | Actions | Resources |
|---|---|---|
| `Logs` | `logs:CreateLogGroup`, `CreateLogStream`, `PutLogEvents` | `/aws/lambda/vega--forms-workflow-service` |
| `WorkflowQueue` | `sqs:ReceiveMessage`, `DeleteMessage`, `GetQueueAttributes`, `ChangeMessageVisibility` (event source mapping), `GetQueueUrl` (the template's polling path) | `form-submission-workflow.fifo` |
| `WorkflowTables` | `dynamodb:GetItem`, `PutItem`, `UpdateItem`, `DeleteItem`, `Query`, `Scan` | the three tables and their `gsi1` |
| `SubmitConfigurationCache` | `dynamodb:GetItem` | `forms-source-location-cache` (read only; the collector writes it) |
| `ReadAttachments` | `s3:GetObject` (presigned URLs are signed with the role) | `uploads/*` in the attachments bucket (the collector's files; the only keys the runtime presigns) |
| `ServiceSettings` | `secretsmanager:GetSecretValue`, `DescribeSecret` (helix-shared-secrets) | `/helix-deploy/vega/forms-workflow-service-??????` |
| `ReadConnectionCredentials` | `secretsmanager:GetSecretValue` | `/helix-deploy/vega/forms-workflow/connections/*` |

No Bedrock permission: the LLM is called with the Bedrock API key from the service secret
(decision D4). No KMS permission: the secrets and the bucket use AWS-managed keys. Settings named
`*_SECRET_ID` (read by the runtime from Secrets Manager) would need a `GetSecretValue` statement too.

Create it with a session that has IAM permissions:

```bash
ACCOUNT_ID=<Forms dev account id>
sed "s/ACCOUNT_ID/$ACCOUNT_ID/g" iam/vega-service-policy-forms-workflow-consumer.json > /tmp/consumer-policy.json
aws iam create-role --role-name vega-service-role-forms-workflow-consumer \
  --assume-role-policy-document file://iam/trust-policy.json --tags Key=project,Value=forms-workflow Key=env,Value=dev
aws iam create-policy --policy-name vega-service-policy-forms-workflow-consumer \
  --policy-document file:///tmp/consumer-policy.json
aws iam attach-role-policy --role-name vega-service-role-forms-workflow-consumer \
  --policy-arn arn:aws:iam::$ACCOUNT_ID:policy/vega-service-policy-forms-workflow-consumer
```

## Dependencies

- **Shared library** (`@aemformssubmission/aem-forms-submissionconfig-reader`): pinned to
  **`1.7.0-workflow.2`**, published only to a **local Verdaccio registry**, as the consumer
  template's `create-submission-processor` skill does: the garage-week build 1.7.0-garage.11 plus the
  `workflow` submit type (`ProcessingConfig.WORKFLOW_SUBMISSION_TYPE`, `WorkflowValidator`) and its
  DA-sheet support (`submit-action-workflow` tab).
  `npm install` needs Verdaccio running and a git-ignored `.npmrc` here with
  `@aemformssubmission:registry=http://localhost:4873/` ([how](../../README.md#local-end-to-end-with-verdaccio-per-create-submission-processor)).
  Once the FSS team publishes a garage build with `workflow` to Artifactory, pin that and delete
  the `.npmrc`. With 1.7.0-garage.11 (no `workflow`), a submit-configuration cache miss is retried.
- **Lockfile**: not committed in this public repository, because it resolves the shared library
  from the internal registry. `npm install` creates it; the service's own repository commits it,
  like the template.
- **Workflow runtime** (`@forms-workflow/runtime`): `file:../../packages/workflow-runtime` here; in
  its own repository, publish it (Artifactory) or copy the package in.
- Everything else comes from registry.npmjs.org.

## Tests

```bash
npm install         # the shared library from the local Verdaccio (.npmrc here), the rest from npmjs
npm test            # unit + integration with coverage, then the gate (lines ≥ 90, branches ≥ 85)
```

- `test/unit`: `WorkflowSubmitProcessor` (statuses, site, resume, test runs, the collector's file
  references), `Handler` (records, FIFO stop, rejections, cache miss, single POST and test key,
  polling), `index` (routing, `queueSafe`), `runtime` (which S3 keys get presigned URLs, local
  targets only in the dev server).
- `test/integration/WorkflowService.test.js`: SNS-wrapped SQS records through `main()`, the Handler,
  the processor and the runtime on in-memory fakes of DynamoDB and Secrets Manager: a claim to its
  review, the review to approval, redeliveries, a used link, a throttled write retried.
- No test calls AWS. The template's post-deploy test needs a deployed function and a real form.
- Against the real Forms dev resources, with the collector and this consumer running locally:
  `scripts/local-e2e.mjs` ([steps](../../README.md#local-end-to-end-with-verdaccio-per-create-submission-processor)).

## Becoming its own repository

Create the repository from the consumer template, then copy this folder's `src/`, `test/`, `env/`,
`iam/`, `README.md` and the `package.json` dependencies and `wsk` block over it. Keep the
template's CI workflows, release configuration, `.claude` skills, `DoD.md` and ESLint setup.

## Definition of Done status (dev)

| Area | Status |
|---|---|
| Processor implemented and registered | Done |
| Config and secrets, `wsk` filled | Code done; `ACCOUNT_ID` placeholders; service secret exists |
| Tests, coverage gate, lint | Done (35 tests; lines 97.4 %, branches 90.4 %); local end to end against dev AWS done |
| SQS queue and DLQ, SNS filter subscription | Exist in dev |
| Trigger | SQS event source mapping (D3): pending approval |
| Execution role | Pending approval |
| Deployed via CI | Blocked: repository |
| Dashboard, alarms, Splunk log filter | Not started |
| Real submission confirmed downstream | Blocked: shared-library release and collector redeploy |

## Deployed (Forms dev account, 2026-12-11)

`vega--forms-workflow-service`, alias `0_1_0` (version 2), role
`vega-service-role-forms-workflow-consumer`, Node 22, 2048 MB, 600 s, log group retention 14 days.
The SQS event source mapping (`form-submission-workflow.fifo` → the alias, batch size 1,
`ReportBatchItemFailures`, maximum concurrency 5) exists **disabled**: it is switched on once the
demo's connections point at the cloud mocks, and `npm run local:aws` must not poll the same queue
then.

```bash
# with dev credentials (KLAM); the shared library comes from the local Verdaccio (see the main README)
npm install && npm test
ACCT=$(aws sts get-caller-identity --query Account --output text)
sed "s/ACCOUNT_ID/$ACCT/g" env/params-dev.env > /tmp/service-params.env
npx hedy -v --deploy --target aws --aws-region ap-south-1 --aws-deploy-bucket helix-deploy-bucket-$ACCT \
  --aws-role arn:aws:iam::$ACCT:role/vega-service-role-forms-workflow-consumer \
  --aws-create-routes false --params-file /tmp/service-params.env
# then remove helix-deploy's API Gateway permission from the alias (main README, helix-deploy notes)
# once, after the first deploy (created disabled):
aws lambda create-event-source-mapping --function-name arn:aws:lambda:ap-south-1:$ACCT:function:vega--forms-workflow-service:0_1_0 \
  --event-source-arn arn:aws:sqs:ap-south-1:$ACCT:form-submission-workflow.fifo --batch-size 1 \
  --function-response-types ReportBatchItemFailures --scaling-config MaximumConcurrency=5 --no-enabled
```

- `src/adapter.js` is the bundle's entry: helix-universal's adapter without its secrets plugin,
  which would read the shared `/helix-deploy/vega/all`. `main` loads this function's secret.
- `@aws-sdk/*` packages aren't bundled (helix-deploy marks them external): the Lambda Node.js 22
  runtime ships them, including `s3-request-presigner` and `lib-dynamodb`. They're dev
  dependencies here only for helix-deploy's local bundle check.
- Health check: invoke the alias with a Function URL-style event whose `pathParameters.path` is
  `_status_check/healthcheck.json`.

Teardown: delete the event source mapping, then `aws lambda delete-function --function-name
vega--forms-workflow-service`, its log group, then the role.
