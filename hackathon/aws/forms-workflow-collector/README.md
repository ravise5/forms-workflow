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

The function and its Function URL come in the next deployment phase.
