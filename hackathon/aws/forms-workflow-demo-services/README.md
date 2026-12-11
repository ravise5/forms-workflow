# forms-workflow-demo-services

The demo's mock apps and the customer-owned Acme Fraud Check MCP server as two Lambda functions
behind Function URLs. A workflow Lambda can't reach the laptop's `:8791` and `:8792`, so in AWS
these stand in for them. Same code as on the laptop (`mocks/apps.js`,
`agents/acme-fraud-check/`); mock data, mock credentials and no AI.

| Function | Handler | Serves | In AWS it's |
|---|---|---|---|
| `forms-workflow-demo-mocks` | `aws/forms-workflow-demo-services/src/mocks.handler` | Slack, Email and Salesforce APIs (the REST presets); Slack, Email, Salesforce and HubSpot MCP servers; the Acme Policy Admin REST API; the inbox page `/` and `/api/messages` | `DEMO_MOCKS_URL` |
| `forms-workflow-demo-acme-fraud` | `aws/forms-workflow-demo-services/src/acme-fraud.handler` | `POST /mcp` (Bearer `ACME_FRAUD_API_KEY`), `GET /health` | The `acme-fraud-check` connection's URL: its URL + `/mcp` |

- `src/function-url.js`: runs a fetch handler behind a Function URL (payload format 2.0: query,
  headers, cookies, base64 bodies; binary answers base64). The handler is created on the first
  call and kept while the instance is warm; a failed start answers 500 and is retried by the next
  call.
- **Settings**: `DEMO_SECRET_ID` names a Secrets Manager secret holding a JSON object with the mock
  credentials: `MOCK_SLACK_WEBHOOK_TOKEN`, `MOCK_EMAIL_API_KEY`, `MOCK_SALESFORCE_TOKEN`,
  `MOCK_HUBSPOT_TOKEN`, `MOCK_POLICY_ADMIN_KEY`, `ACME_FRAUD_API_KEY`. The function's environment
  holds no credential. Each is required: the URLs are public, and every mock checks its
  credential, as on the laptop. Use fresh random values, never real credentials.
- **The inbox lives in the instance's memory** (as on the laptop): run the mocks function with
  reserved concurrency 1, so every call and the inbox page reach the same instance. A cold start
  empties it. Every call is also logged to CloudWatch, one JSON line each.

## Tests

```bash
npm test          # adapter, both handlers through Function URL events, settings (no AWS)
npm run package   # dist/forms-workflow-demo-services.zip; imports the packaged handlers to check it
```

## Deployed (Forms dev account, 2026-12-11)

| Function | URL |
|---|---|
| `forms-workflow-demo-mocks` | https://jj7qpa7wplc55g6z3thczcnp3e0jfujv.lambda-url.ap-south-1.on.aws/ (inbox page; `DEMO_MOCKS_URL` is this URL without the trailing slash) |
| `forms-workflow-demo-acme-fraud` | https://yi2maasirmmby3xbtclyqbhabm0nvrin.lambda-url.ap-south-1.on.aws/mcp (the connection's URL), `/health` |

Log groups `/aws/lambda/forms-workflow-demo-mocks` and `/aws/lambda/forms-workflow-demo-acme-fraud`
were created first, with 14-day retention. The secret was created from a temporary file (mode
600) holding six `secrets.token_hex(24)` values, deleted right after.

Teardown:

```bash
for fn in mocks acme-fraud; do
  aws lambda delete-function --function-name forms-workflow-demo-$fn     # also removes its URL and permissions
  aws logs delete-log-group --log-group-name /aws/lambda/forms-workflow-demo-$fn
done
aws secretsmanager delete-secret --secret-id /helix-deploy/vega/forms-workflow-demo
```

## Deploying

Role `vega-service-role-forms-workflow-demo`: [`iam/trust-policy.json`](iam/trust-policy.json)
and [`iam/vega-service-policy-forms-workflow-demo.json`](iam/vega-service-policy-forms-workflow-demo.json)
(logs of the two functions, `GetSecretValue` on `/helix-deploy/vega/forms-workflow-demo`).

```bash
ACCOUNT_ID=<Forms dev account id>; REGION=ap-south-1
aws secretsmanager create-secret --region $REGION --name /helix-deploy/vega/forms-workflow-demo \
  --secret-string file://<a JSON file with the six values>     # then delete that file
sed "s/ACCOUNT_ID/$ACCOUNT_ID/g" iam/vega-service-policy-forms-workflow-demo.json > /tmp/demo-policy.json
aws iam create-role --role-name vega-service-role-forms-workflow-demo --assume-role-policy-document file://iam/trust-policy.json
aws iam create-policy --policy-name vega-service-policy-forms-workflow-demo --policy-document file:///tmp/demo-policy.json
aws iam attach-role-policy --role-name vega-service-role-forms-workflow-demo \
  --policy-arn arn:aws:iam::$ACCOUNT_ID:policy/vega-service-policy-forms-workflow-demo
npm run package
for fn in mocks acme-fraud; do
  aws lambda create-function --region $REGION --function-name forms-workflow-demo-$fn --runtime nodejs22.x \
    --handler aws/forms-workflow-demo-services/src/$fn.handler --zip-file fileb://dist/forms-workflow-demo-services.zip \
    --role arn:aws:iam::$ACCOUNT_ID:role/vega-service-role-forms-workflow-demo --memory-size 256 --timeout 10 \
    --environment "Variables={DEMO_SECRET_ID=/helix-deploy/vega/forms-workflow-demo}"
  aws lambda create-function-url-config --region $REGION --function-name forms-workflow-demo-$fn --auth-type NONE
  # public Function URLs need both permissions (since October 2025), else they answer 403
  aws lambda add-permission --region $REGION --function-name forms-workflow-demo-$fn --statement-id url \
    --action lambda:InvokeFunctionUrl --principal '*' --function-url-auth-type NONE
  aws lambda add-permission --region $REGION --function-name forms-workflow-demo-$fn --statement-id url-invoke \
    --action lambda:InvokeFunction --principal '*' --invoked-via-function-url
done
aws lambda put-function-concurrency --region $REGION --function-name forms-workflow-demo-mocks \
  --reserved-concurrent-executions 1
```

Updating the code: `npm run package`, then `aws lambda update-function-code --function-name
forms-workflow-demo-<fn> --zip-file fileb://dist/forms-workflow-demo-services.zip`.

## Connecting them

- **Workflow API** (`env/params-dev.env`, the Lambda's environment): `DEMO_MOCKS_URL` = the mocks
  URL (no trailing slash), so the app's "Ready to connect" offers HubSpot MCP and Acme Policy Admin
  on it, and `MOCK_CREDENTIALS_IN` names this secret in the hints. Not `MOCKS_URL`: that would
  point the Slack, email and Salesforce presets at the mocks too, and in AWS they are the real
  services.
- **Connections** in the app (Connections tab): the same URLs, with the matching mock credential
  from the secret, stored as the connection's credential (Secrets Manager, one secret per
  connection).
- **Ana's inbox**: the mocks URL in a browser (the review link arrives in its Slack column).
