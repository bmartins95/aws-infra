# AWS Migration Guide

This document covers everything that happens **outside** the `crypto-assist` repo:

1. AWS account setup
2. Creating and deploying the `aws-infra` shared infrastructure project

Once the shared stack is deployed and its outputs are known (DB URL, Cognito pool ID, S3 bucket name), return to `MIGRATION_PLAN.md` to migrate the app itself.

---

## Part 1 — AWS account setup

### 1. Create an account

Go to [aws.amazon.com](https://aws.amazon.com) and create an account. Use a dedicated email address.

### 2. Secure the root account

- Enable MFA on the root account immediately: IAM → Security credentials → Assign MFA device
- Never create access keys for root — use it only for billing and account-level settings

### 3. Create a deployment IAM user

1. IAM → Users → Create user → name: `deploy`
2. Attach policy: `AdministratorAccess` (can be scoped down later)
3. After creation: Security credentials → Create access key → select "CLI" use case → download the CSV

### 4. Install and configure AWS CLI

```bash
# macOS
brew install awscli

# Windows
winget install Amazon.AWSCLI
```

```bash
aws configure
# AWS Access Key ID:     <from step 3>
# AWS Secret Access Key: <from step 3>
# Default region:        us-east-1
# Default output format: json
```

Verify: `aws sts get-caller-identity` should return your account ID.

### 5. Choose a region

- `us-east-1` (N. Virginia) — lowest cost, all services available, good default
- `sa-east-1` (São Paulo) — lower latency from Brazil, ~15–20% more expensive

For a portfolio app with no strict latency requirements, `us-east-1` is the pragmatic choice.

---

## Part 2 — Create the `aws-infra` project

This is a new Git repository, separate from `crypto-assist`. It owns all shared AWS resources.

### 1. Create the repo and bootstrap SST

```bash
mkdir aws-infra && cd aws-infra
git init
npx sst@latest init
# choose: TypeScript, no example
```

Then bootstrap SST in your AWS account (one-time operation — creates the S3 bucket SST uses for state):

```bash
npx sst bootstrap
```

### 2. Project structure

```
aws-infra/
├── sst.config.ts        <- shared resources: RDS, Cognito, S3
├── package.json
├── tsconfig.json
└── AGENTS.md            <- copy template from Part 5 below
```

### 3. Define shared resources in `sst.config.ts`

```typescript
import { defineConfig } from "sst/config";

export default defineConfig({
  config(_input) {
    return { name: "infra", region: "us-east-1" };
  },
  stacks(app) {
    app.stack(function SharedStack({ stack }) {
      // PostgreSQL — Aurora Serverless v2 scales to 0 ACU when idle
      const db = new sst.aws.Postgres("MainDb", {
        scaling: { min: "0 ACU", max: "4 ACU" },
      });

      // S3 bucket for app backups
      const bucket = new sst.aws.Bucket("Backups");

      // Cognito User Pool
      const auth = new sst.aws.CognitoUserPool("Auth", {
        usernames: ["email"],
      });

      stack.addOutputs({
        DbUrl: db.url,
        BucketName: bucket.name,
        UserPoolId: auth.id,
      });
    });
  },
});
```

> **Aurora Serverless v2 vs RDS t3.micro:**
> Aurora scales to 0 when idle (billing stops), which fits the $25/month budget well across two low-traffic apps. A fixed `t3.micro` RDS instance is ~$15/month always-on and has more predictable latency. Choose Aurora if the apps are mostly idle; choose t3.micro for consistent response times.

### 4. Deploy the shared stack

```bash
npx sst deploy --stage prod
```

Note the outputs printed at the end — you need `DbUrl`, `BucketName`, and `UserPoolId` for the app env vars.

---

## Part 3 — Configure Cognito

### 1. Add Google as an identity provider

1. Go to [Google Cloud Console](https://console.cloud.google.com) → APIs & Services → Credentials
2. Edit the existing OAuth 2.0 client (the one previously used with Supabase)
3. Add Authorized redirect URI: `https://<your-cognito-domain>.auth.us-east-1.amazoncognito.com/oauth2/idpresponse`
4. In AWS Console → Cognito → your User Pool → Sign-in experience → Federated identity provider sign-in → Add an IdP → Google
5. Enter Google client ID and secret
6. Attribute mapping: `email` → `email`

### 2. Enable the Cognito hosted UI domain

Cognito → App integration → Domain → Create Cognito domain:
- Pick `your-app-name.auth.us-east-1.amazoncognito.com` (free subdomain)
- Or attach a custom domain (requires an ACM certificate in `us-east-1`)

### 3. Create app clients

Cognito → App integration → App clients → Create app client:

**Web client** (`crypto-assist-web`):
- Auth flows: `ALLOW_USER_PASSWORD_AUTH`, `ALLOW_REFRESH_TOKEN_AUTH`
- OAuth 2.0 grant type: Authorization code (PKCE)
- Callback URLs: `http://localhost:5173/callback`, `https://yourdomain.com/callback`
- Sign-out URLs: `http://localhost:5173`, `https://yourdomain.com`
- Identity providers: Cognito user pool + Google

**Mobile client** (`crypto-assist-mobile`):
- No client secret (public client)
- OAuth 2.0 grant type: Authorization code (PKCE)
- Callback URLs: `crypto-assist://callback` (your Expo scheme)
- Identity providers: Cognito user pool + Google

---

## Part 4 — GitHub Actions for crypto-assist

Add `.github/workflows/deploy.yml` to the `crypto-assist` repo after the migration:

```yaml
name: Deploy

on:
  push:
    branches: [master]

jobs:
  test-and-deploy-backend:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - run: npm ci
        working-directory: backend
      - run: npm test
        working-directory: backend
      - name: Deploy to Lambda
        working-directory: backend
        run: npx sst deploy --stage prod
        env:
          AWS_ACCESS_KEY_ID: ${{ secrets.AWS_ACCESS_KEY_ID }}
          AWS_SECRET_ACCESS_KEY: ${{ secrets.AWS_SECRET_ACCESS_KEY }}
          AWS_REGION: us-east-1

  test-and-deploy-web:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - run: npm ci
        working-directory: web
      - run: npm test
        working-directory: web
      - run: npm run build
        working-directory: web
        env:
          VITE_COGNITO_USER_POOL_ID: ${{ secrets.COGNITO_USER_POOL_ID }}
          VITE_COGNITO_CLIENT_ID: ${{ secrets.COGNITO_WEB_CLIENT_ID }}
          VITE_COGNITO_DOMAIN: ${{ secrets.COGNITO_DOMAIN }}
          VITE_BACKEND_URL: ${{ secrets.BACKEND_URL }}
      - name: Sync to S3
        run: aws s3 sync web/dist s3://${{ secrets.WEB_BUCKET }} --delete
        env:
          AWS_ACCESS_KEY_ID: ${{ secrets.AWS_ACCESS_KEY_ID }}
          AWS_SECRET_ACCESS_KEY: ${{ secrets.AWS_SECRET_ACCESS_KEY }}
          AWS_REGION: us-east-1
      - name: Invalidate CloudFront cache
        run: aws cloudfront create-invalidation --distribution-id ${{ secrets.CF_DISTRIBUTION_ID }} --paths "/*"
        env:
          AWS_ACCESS_KEY_ID: ${{ secrets.AWS_ACCESS_KEY_ID }}
          AWS_SECRET_ACCESS_KEY: ${{ secrets.AWS_SECRET_ACCESS_KEY }}
          AWS_REGION: us-east-1
```

**Required GitHub secrets** (Settings → Secrets → Actions):

| Secret | Where to get it |
|--------|-----------------|
| `AWS_ACCESS_KEY_ID` | IAM user credentials |
| `AWS_SECRET_ACCESS_KEY` | IAM user credentials |
| `COGNITO_USER_POOL_ID` | `aws-infra` stack output |
| `COGNITO_WEB_CLIENT_ID` | Cognito → App clients |
| `COGNITO_DOMAIN` | Cognito → App integration → Domain |
| `BACKEND_URL` | Lambda function URL (from `sst deploy` output) |
| `WEB_BUCKET` | S3 bucket name for the web frontend |
| `CF_DISTRIBUTION_ID` | CloudFront distribution ID for the web frontend |

---

## Part 5 — AGENTS.md template for `aws-infra`

Copy this into `aws-infra/AGENTS.md`:

```markdown
# aws-infra — SST v3 shared infrastructure

This repo defines all shared AWS resources used by crypto-assist and any future apps.
Deploy this **before** deploying individual apps.

## What lives here

- `sst.config.ts` — single stack: RDS PostgreSQL, Cognito User Pool, S3 backup bucket
- All resources are tagged and namespaced under `infra-<stage>`

## Deploying

```bash
npx sst deploy --stage prod      # create or update the shared stack
npx sst remove --stage prod      # destroy (only do this intentionally; take DB snapshot first)
```

## Adding a new app

1. In the new app's repo: `npm install sst`
2. Create `sst.config.ts` in the app root; link shared outputs:
   ```typescript
   import { Resource } from "sst";
   // Resource.MainDb.url, Resource.Auth.id, Resource.Backups.name
   ```
3. `npx sst deploy --stage prod` deploys the app stack; it reads shared outputs via SST resource linking.

## Cost notes

- Aurora Serverless v2 bills per ACU-hour and scales to 0 when idle — $0 during inactivity
- Cognito: free up to 50,000 MAU
- S3: negligible at small scale
- Estimated shared cost: $5–25/month depending on DB usage

## Stack names

- `infra-prod` — production
- `infra-dev` — optional dev/staging environment

Never delete the prod stack without first creating a manual RDS snapshot.
```
