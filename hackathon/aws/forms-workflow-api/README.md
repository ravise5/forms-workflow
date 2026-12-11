# forms-workflow-api

The workflow API in AWS: the hackathon gateway's **admin API** (IMS sign-in, automations,
connections and credentials, generate, refine, validate, activate, test runs, runs) and its
**public routes** (submission status for the form's tracker, review-form prefill, attachments), on
the same stores the workflow Lambda (`../forms-workflow-service`) uses: DynamoDB, S3 and Secrets
Manager. The Form Automations app talks to it instead of the laptop gateway. Nothing here has been
deployed.

It runs the gateway's code unchanged (`../../gateway/handler.js`); only the stores and the engine
differ:

| | Laptop | AWS (this Lambda) |
|---|---|---|
| Records | `.data/store.json` | DynamoDB: `forms-workflow-automations`, `-runs`, `-connections` ([key layout](../../README.md#aws-deployment-status)) |
| Credentials | encrypted in the store (`SECRETS_MASTER_KEY`) | Secrets Manager, one secret per connection: `/helix-deploy/vega/forms-workflow/connections/{org}/{site}/{id}` |
| Attachments | `.data/blobs/` | S3 |
| Engine | local engine (webhooks) | the workflow runtime's adapter: **Activate** writes the definition version to DynamoDB, where the workflow Lambda reads it; **Test** invokes the workflow Lambda asynchronously (a POST its `processSinglePost` takes, with the test key) |

## Requests

- Routes are under `/adobe/forms/af` (`API_PATH_PREFIX` maps another prefix: behind the Forms
  Fastly service, `/adobe/forms/af/workflow`, the route the edge patch adds; or behind API
  Gateway): `admin/*` (IMS), `submissions/{id}/status`, `resume/{token}`,
  `submissions/{id}/attachments/{id}`.
- **Site**: the `x-forms-site` header (`{org}/{site}`; the app sends its Experience Workspace site),
  else `?site=`, else `WORKFLOW_SITE`. `WORKFLOW_SITES` lists the sites served; others get 400.
- **Sign-in**: the DA (darkalley) IMS token, checked against IMS and `ADMIN_ALLOWED_EMAIL_DOMAINS`
  ([IMS sign-in](../../README.md#ims-sign-in)). No dev token in AWS.
- **Status**: submissions through the Forms Submission Service are named by their SNS message id (a
  random UUID the collector returns as `x-message-id`), so `GET submissions/{uuid}/status` needs no
  token; gateway-created ids (`sub_…`, test runs) still need the status token.
- **CORS**: in the gateway (`CORS_ALLOWED_ORIGINS`, with Private Network Access preflights). Don't
  configure CORS on the Function URL: it would replace the gateway's answers. The origins: `da.live`;
  `*.preview.da.live`, where Experience Workspace frames the app
  (`{ref}--{site}--{org}.preview.da.live`); `*.aem.page` and `*.aem.live` for the forms' tracker and
  review prefill; `localhost`.

## Function URL, and streaming progress

Generate and Refine take 20 to 40 s with Claude on Bedrock, longer than API Gateway's 30 s
integration timeout, so the API is served through a **Lambda Function URL** (AuthType `NONE`: the
gateway does the IMS check), timeout 120 s.

- `src/index.js` (`main`, helix-universal, deployed with helix-deploy like the FSS consumers):
  answers in one piece. Progress lines (NDJSON) arrive with the result; the app shows the result
  either way.
- `src/streaming.js` (`createStreamingHandler`): a plain handler for a Function URL with
  `InvokeMode: RESPONSE_STREAM`, which sends each progress line as it happens, as on the laptop.
  helix-universal can't stream, so it's deployed as its own function (same bundle, handler
  `awslambda.streamifyResponse(createStreamingHandler({ awslambda }))`), and reads its settings from
  Secrets Manager itself. Optional: the buffered function is enough for the demo.

## Settings

`env/params-dev.env` (Lambda environment; replace `ACCOUNT_ID`): the table names,
`ATTACHMENTS_BUCKET`, `SECRETS_PREFIX`, `WORKFLOW_SITE`, `WORKFLOW_SITES`,
`WORKFLOW_SERVICE_FUNCTION`, `CORS_ALLOWED_ORIGINS`, `RECORD_TTL_DAYS`; optional `API_PATH_PREFIX`,
`GATEWAY_PUBLIC_URL` (the Function URL, for status and attachment links; default: the request's
origin).

Secrets Manager `/helix-deploy/vega/forms-workflow-api` (JSON, loaded into `context.env` by
`@adobe/helix-shared-secrets`, never logged):

| Key | What |
|---|---|
| `GATEWAY_SIGNING_SECRET` | Signs status tokens and attachment links (a random value) |
| `IMS_CLIENT_ID` | `darkalley` |
| `ADMIN_ALLOWED_EMAIL_DOMAINS` | `adobe.com` |
| `LLM_API`, `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` | Generate and Refine (the same Bedrock settings as the workflow Lambda) |
| `WORKFLOW_TEST_KEY` | The same value as in `/helix-deploy/vega/forms-workflow-service`: lets test runs through |

## Role (`vega-service-role-forms-workflow-api`)

Created on 2026-12-11. Defined in [`iam/`](iam/), with `ACCOUNT_ID`
placeholders: [`trust-policy.json`](iam/trust-policy.json) (Lambda assumes the role) and
[`vega-service-policy-forms-workflow-api.json`](iam/vega-service-policy-forms-workflow-api.json):

| Statement | Actions | Resources |
|---|---|---|
| `Logs` | `logs:CreateLogGroup`, `CreateLogStream`, `PutLogEvents` | `/aws/lambda/vega--forms-workflow-api` |
| `WorkflowTables` | `dynamodb:GetItem`, `PutItem`, `UpdateItem`, `DeleteItem`, `Query`, `Scan` | the three tables and their `gsi1` |
| `StoreAttachments` | `s3:GetObject`, `PutObject` | `attachments/*` in the attachments bucket (files submitted through the API, served by its signed attachment route) |
| `ServiceSettings` | `secretsmanager:GetSecretValue`, `DescribeSecret` (helix-shared-secrets) | `/helix-deploy/vega/forms-workflow-api-??????` |
| `ManageCredentials` | `secretsmanager:CreateSecret`, `PutSecretValue`, `GetSecretValue`, `DeleteSecret`, `RestoreSecret`, `TagResource` (secrets are created with tags) | `/helix-deploy/vega/forms-workflow/connections/*`, `/helix-deploy/vega/forms-workflow/secrets/*` |
| `StartTestRuns` | `lambda:InvokeFunction` (asynchronous test runs) | `vega--forms-workflow-service` and its versions and aliases |

No Bedrock permission (the Bedrock API key is in the API secret, decision D4) and no KMS
permission (AWS-managed keys). The Function URL needs no role permission; its resource policy
comes from `add-permission` below.

Create it with a session that has IAM permissions:

```bash
ACCOUNT_ID=<Forms dev account id>
sed "s/ACCOUNT_ID/$ACCOUNT_ID/g" iam/vega-service-policy-forms-workflow-api.json > /tmp/api-policy.json
aws iam create-role --role-name vega-service-role-forms-workflow-api \
  --assume-role-policy-document file://iam/trust-policy.json --tags Key=project,Value=forms-workflow Key=env,Value=dev
aws iam create-policy --policy-name vega-service-policy-forms-workflow-api \
  --policy-document file:///tmp/api-policy.json
aws iam attach-role-policy --role-name vega-service-role-forms-workflow-api \
  --policy-arn arn:aws:iam::$ACCOUNT_ID:policy/vega-service-policy-forms-workflow-api
```

## Tests

```bash
npm install --registry=https://registry.npmjs.org/
npm test   # mocha with coverage, then the gate (lines ≥ 90, branches ≥ 85)
```

`test/api.test.js`, offline (fakes of DynamoDB, S3, Secrets Manager and Lambda; a fake IMS):
sign-in, a REST connection whose credential lands in its own secret, an automation created,
tested (the workflow Lambda invocation and its event) and activated (the definition version in
DynamoDB), the run in the Runs view, tokenless status for queue submissions, review prefill, CORS,
site checks, path prefixes, both entry points.

## Becoming its own repository

It needs the gateway (`hackathon/gateway/`) and the runtime package: publish them (Artifactory),
or copy them in and change the import of `../../../gateway/handler.js`.

## Deployed (Forms dev account, 2026-12-11)

`vega--forms-workflow-api`, alias `0_1_0` (version 2), role `vega-service-role-forms-workflow-api`,
Node 22, 1024 MB, 120 s, log group retention 14 days. Function URL on the alias (auth `NONE`,
buffered, no URL-level CORS):

```
https://q3xhmo63bhbqk4jurr6gdgrmbu0ndqid.lambda-url.ap-south-1.on.aws/adobe/forms/af/
```

```bash
npm install && npm test
ACCT=$(aws sts get-caller-identity --query Account --output text)
sed "s/ACCOUNT_ID/$ACCT/g" env/params-dev.env > /tmp/api-params.env
npx hedy -v --deploy --target aws --aws-region ap-south-1 --aws-deploy-bucket helix-deploy-bucket-$ACCT \
  --aws-role arn:aws:iam::$ACCT:role/vega-service-role-forms-workflow-api \
  --aws-create-routes false --params-file /tmp/api-params.env
# then remove helix-deploy's API Gateway permission from the alias (main README, helix-deploy notes)
# once, after the first deploy:
aws lambda create-function-url-config --function-name vega--forms-workflow-api --qualifier 0_1_0 \
  --auth-type NONE --invoke-mode BUFFERED
aws lambda add-permission --function-name vega--forms-workflow-api --qualifier 0_1_0 --statement-id url \
  --action lambda:InvokeFunctionUrl --principal '*' --function-url-auth-type NONE
# public Function URLs need both permissions (since October 2025), else they answer 403
aws lambda add-permission --function-name vega--forms-workflow-api --qualifier 0_1_0 --statement-id url-invoke \
  --action lambda:InvokeFunction --principal '*' --invoked-via-function-url
```

- `src/adapter.js` is the bundle's entry: helix-universal's adapter without its secrets plugin
  (it would read the shared `/helix-deploy/vega/all`); `main` loads this function's secret.
- `@aws-sdk/*` packages aren't bundled: the Lambda runtime ships them.
- Checked: `admin/session` 401 without a token, 404 for an unknown submission, CORS for aem.page.

Point the app at it: Platform ▾ › Gateway › Change (https URLs are accepted), or set
`WORKFLOW_CLOUD.api` in `blocks/form/constant.js`, the default for the app and the form block.

Teardown: `aws lambda delete-function --function-name vega--forms-workflow-api` (also its alias,
URL and permissions), its log group, then the role.
