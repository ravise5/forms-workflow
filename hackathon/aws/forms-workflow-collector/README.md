# forms-workflow-collector (the project's own collector)

Until the Forms Submission Service team ships the `workflow` submit type, this project deploys its
own copy of the FSS collector in the Forms dev account, next to the FSS one: the
`aem-forms-collector` garage-week branch with the workflow patches and the shared library
`1.7.0-workflow.2`. It publishes to the same SNS topic, `form-submission.fifo`, so submissions take
the real path from there (the `workflow` filter subscription, the workflow queue, the workflow
Lambda).

## IAM

`vega-service-role-forms-workflow-collector` (trust: Lambda) with
`vega-service-policy-forms-workflow-collector` ([iam/](iam/), `ACCOUNT_ID` placeholders):

| Sid | Allows | On |
|---|---|---|
| `Logs` | create log group and stream, put events | `/aws/lambda/vega--forms-workflow-collector` |
| `PublishSubmissions` | `sns:Publish` | `form-submission.fifo` (no KMS key; the topic's default policy allows the account) |
| `SubmitConfigurationCacheOfThisSite` | `dynamodb:GetItem`, `PutItem`, `DeleteItem` | `forms-source-location-cache`, only keys of this site (`dynamodb:LeadingKeys` `*--forms-workflow--ravise5.aem.page/*` and `.live/*`). `DeleteItem` drops a form's entry before each submission, so an automation activated in the app applies at once |
| `StoreUploadsOfThisSite` | `s3:PutObject` | `uploads/*--forms-workflow--ravise5.aem.page/*` and `.live/*` in the attachments bucket |
| `ServiceSettings` | `secretsmanager:GetSecretValue`, `DescribeSecret` | `/helix-deploy/vega/forms-workflow-collector` (helix-shared-secrets fails a request without it) |

No access to `customer-secrets`: the shared library swallows those errors (an info log line).

Created on 2026-12-11 with:

```bash
cd hackathon/aws/forms-workflow-collector
ACCT=$(aws sts get-caller-identity --query Account --output text)
sed "s/ACCOUNT_ID/$ACCT/g" iam/vega-service-policy-forms-workflow-collector.json > /tmp/collector-policy.json
aws iam create-role --role-name vega-service-role-forms-workflow-collector \
  --assume-role-policy-document file://iam/trust-policy.json --tags Key=project,Value=forms-workflow Key=env,Value=dev
aws iam create-policy --policy-name vega-service-policy-forms-workflow-collector \
  --policy-document file:///tmp/collector-policy.json --tags Key=project,Value=forms-workflow Key=env,Value=dev
aws iam attach-role-policy --role-name vega-service-role-forms-workflow-collector \
  --policy-arn arn:aws:iam::$ACCT:policy/vega-service-policy-forms-workflow-collector
```

Teardown: `detach-role-policy`, `delete-policy`, `delete-role`.

## The function

`vega--forms-workflow-collector`, alias `1_10_2`, deployed on 2026-12-11. Node 22, 1024 MB, 60 s,
role above. Function URL (auth `NONE`, buffered, no URL-level CORS):

```
https://7gmutomfgc767s2ys2v4nf445q0bcoog.lambda-url.ap-south-1.on.aws/adobe/forms/af/submit/{base64 form path}
```

- `function-url.js`: the Function URL handler. The edge logic (`../../lib/fss-edge.js`, shared
  with `npm run local:aws`'s local edge) runs first:
  - only `POST` (and `OPTIONS`) `/adobe/forms/af/submit/{base64 path}`, the path decoded and
    checked as Fastly does;
  - the form's host from `x-adobe-form-hostname`, else the Referer or Origin, and only hosts
    matching `WORKFLOW_FORM_HOSTS` (403 otherwise);
  - the form's FSS cache entry dropped, so the collector reads the form again and an automation
    activated in the app applies at once;
  - CORS for `https://*.aem.page`, `https://*.aem.live` and `https://da.live`, exposing
    `x-message-id`.

  Then the collector's own Lambda adapter runs in process, with the decoded path as its suffix, as
  API Gateway's `{path+}` gives it.
- `adapter.js`: the bundle's entry (helix-deploy `--adapter-file`), with the DynamoDB client for
  the cache entry and the host pattern.
- `scripts/build.mjs`: copies these files and `lib/fss-edge.js` into the collector checkout
  (`FSS_COLLECTOR_DIR`, `src/forms-workflow/`, excluded from its git) and runs its helix-deploy.
  - Name `vega/forms-workflow-collector@{version}`.
  - Environment: `WORKFLOW_FORM_HOSTS=^[a-z0-9-]+--forms-workflow--ravise5\.aem\.(page|live)$`,
    plus `FORMS_SOURCE_LOCATION_CACHE` and `CONFIG_CACHE_TTL_HOURS` from the collector's
    `params/public.json`. With `--deploy` it also sets `AWS_FORMS_SNS_TOPIC` and
    `ATTACHMENTS_BUCKET`.
- The checkout: `aem-forms-collector` `garageweek/2026-dec` with the two workflow patches, and the
  shared library `1.7.0-workflow.2` (local Verdaccio) installed.
- Tests: `test/collector-function-url.test.js` (and `test/local-aws.test.js` for the edge).

```bash
cd hackathon/aws/forms-workflow-collector
node scripts/build.mjs            # build and validate the bundle, no AWS call
node scripts/build.mjs --deploy   # deploy a new version (the alias moves to it)
# then remove helix-deploy's API Gateway permission (see the main README's helix-deploy notes)
```

Created once, after the first deploy:

```bash
F=vega--forms-workflow-collector; A=1_10_2
aws lambda create-function-url-config --function-name $F --qualifier $A --auth-type NONE --invoke-mode BUFFERED
aws lambda add-permission --function-name $F --qualifier $A --statement-id url \
  --action lambda:InvokeFunctionUrl --principal '*' --function-url-auth-type NONE
aws lambda add-permission --function-name $F --qualifier $A --statement-id url-invoke \
  --action lambda:InvokeFunction --principal '*' --invoked-via-function-url
```

Its settings secret `/helix-deploy/vega/forms-workflow-collector` is `{}`; its log group has a
14-day retention.

Teardown: `aws lambda delete-function --function-name vega--forms-workflow-collector` (also its
versions, alias, URL and permissions), the log group, the secret, then the role.
