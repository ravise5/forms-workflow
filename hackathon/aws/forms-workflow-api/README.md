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

- Routes are under `/adobe/forms/af` (`API_PATH_PREFIX` maps another prefix, e.g. behind API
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
  configure CORS on the Function URL: it would replace the gateway's answers.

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

## Role (`vega-service-role-forms-workflow-api`, pending approval)

DynamoDB `GetItem`, `PutItem`, `UpdateItem`, `DeleteItem`, `Query`, `Scan` on the three tables and
their `gsi1`; `s3:GetObject`, `s3:PutObject` on the attachments bucket; Secrets Manager
`CreateSecret`, `PutSecretValue`, `GetSecretValue`, `DeleteSecret`, `RestoreSecret`, `TagResource`
on `/helix-deploy/vega/forms-workflow/connections/*` and `/helix-deploy/vega/forms-workflow/secrets/*`,
`GetSecretValue` on `/helix-deploy/vega/forms-workflow-api`; `lambda:InvokeFunction` on
`vega--forms-workflow-service`; CloudWatch Logs.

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

## Deploying (once access exists)

```bash
npm install && npm test
npx hedy -v --deploy --target aws --aws-region ap-south-1 \
  --aws-role arn:aws:iam::<account>:role/vega-service-role-forms-workflow-api --params-file env/params-dev.env
aws lambda create-function-url-config --function-name vega--forms-workflow-api:<alias> --auth-type NONE
aws lambda add-permission --function-name vega--forms-workflow-api:<alias> --statement-id url \
  --action lambda:InvokeFunctionUrl --principal '*' --function-url-auth-type NONE
```

Then point the app at the Function URL: its "Gateway URL" field (https URLs are accepted), or the
`workflow-gateway` metadata.
