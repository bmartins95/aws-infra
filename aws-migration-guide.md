# AWS Infrastructure Platform Guide

`aws-infra` is a shared infrastructure platform built with SST v4. It provisions and manages AWS resources for all apps automatically — a new app only needs to add YAML config files and trigger the pipeline.

---

## How it works

```
app repo pipeline
  │
  ├─ 1. push infra/prd.yaml → aws-infra/apps/<app-name>/prd.yaml  (via GitHub API)
  ├─ 2. trigger aws-infra pipeline via repository_dispatch
  │
  │         aws-infra pipeline
  │           ├─ sst deploy (idempotent — only creates what doesn't exist)
  │           │    ├─ VPC + RDS cluster (shared, once per stage)
  │           │    └─ per-app: Cognito User Pool, S3 bucket, app clients
  │           └─ write outputs → SSM Parameter Store (/<app>/<stage>/*)
  │
  └─ 3. read SSM outputs → deploy app code (Lambda, S3/CloudFront)
```

Pulumi diffs desired state vs actual state on every run — existing resources are never recreated.

---

## Part 1 — One-time AWS account setup

### 1. Create an account

Go to [aws.amazon.com](https://aws.amazon.com) and create an account with a dedicated email address.

### 2. Secure the root account

- Enable MFA on the root account: IAM → Security credentials → Assign MFA device
- Never create access keys for root

### 3. Create a deployment IAM user

1. IAM → Users → Create user → name: `deploy`
2. Attach policy: `AdministratorAccess` (scope down later)
3. Security credentials → Create access key → CLI use case → download CSV

### 4. Install and configure AWS CLI

```bash
# Windows
winget install Amazon.AWSCLI

aws configure
# AWS Access Key ID:     <from step 3>
# AWS Secret Access Key: <from step 3>
# Default region:        us-east-1
# Default output format: json
```

Verify: `aws sts get-caller-identity` should return your account ID.

### 5. Bootstrap SST (one-time per AWS account)

```bash
cd aws-infra
npx sst bootstrap
```

This creates the S3 bucket SST uses to store Pulumi state.

---

## Part 2 — aws-infra project structure

```
aws-infra/
├── apps/
│   └── crypto-assist/
│       ├── dev.yaml
│       ├── stg.yaml
│       └── prd.yaml
├── stacks/
│   ├── platform.ts       # VPC + RDS cluster (shared per stage)
│   └── app-stack.ts      # per-app resources driven by YAML config
├── sst.config.ts
├── package.json
├── tsconfig.json
└── .github/
    └── workflows/
        └── deploy.yml    # triggered by push to main OR repository_dispatch
```

---

## Part 3 — App YAML config format

Each app has one YAML file per environment inside `aws-infra/apps/<app-name>/`:

```yaml
# aws-infra/apps/my-app/prd.yaml
name: my-app
stage: prd

cognito:
  domain: my-app                     # → my-app.auth.us-east-1.amazoncognito.com
  googleEnabled: true                 # requires GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET in SSM
  web:
    callbackUrls:
      - https://dxxxxxxxxx.cloudfront.net/callback
      - http://localhost:5173/callback
    logoutUrls:
      - https://dxxxxxxxxx.cloudfront.net
      - http://localhost:5173
  mobile:
    callbackUrls:
      - my-app://callback
    logoutUrls:
      - my-app://logout

database:
  name: my_app                        # database created within the shared RDS cluster

storage:
  backupBucket: true                  # creates an S3 bucket for the app
```

> Google OAuth credentials (client ID + secret) are **never** in YAML. Store them in SSM Parameter Store under `/<app-name>/<stage>/GoogleClientId` and `/<app-name>/<stage>/GoogleClientSecret`, then reference them from the pipeline.

---

## Part 4 — SSM Parameter Store output convention

After every deploy, aws-infra writes the following keys to SSM:

| SSM Path | Value |
|---|---|
| `/<app>/<stage>/CognitoUserPoolId` | Cognito User Pool ID |
| `/<app>/<stage>/CognitoUserPoolArn` | Cognito User Pool ARN |
| `/<app>/<stage>/CognitoWebClientId` | Web app client ID |
| `/<app>/<stage>/CognitoMobileClientId` | Mobile app client ID |
| `/<app>/<stage>/CognitoDomain` | Full Cognito hosted UI domain |
| `/<app>/<stage>/S3BackupBucket` | S3 bucket name (if storage.backupBucket: true) |
| `/platform/<stage>/DbHost` | RDS cluster endpoint |
| `/platform/<stage>/DbPort` | RDS port (5432) |
| `/platform/<stage>/DbSecretArn` | ARN of the Secrets Manager secret with DB credentials |

App pipelines read these values with:
```bash
aws ssm get-parameter --name "/my-app/prd/CognitoUserPoolId" --query "Parameter.Value" --output text
```

---

## Part 5 — Adding a new app

### In the new app repo

1. Create `infra/dev.yaml`, `infra/stg.yaml`, `infra/prd.yaml` following the schema above
2. Store Google OAuth credentials in SSM (if using Google sign-in):
   ```bash
   aws ssm put-parameter --name "/my-app/prd/GoogleClientId" --value "xxxx.apps.googleusercontent.com" --type SecureString
   aws ssm put-parameter --name "/my-app/prd/GoogleClientSecret" --value "GOCSPX-xxx" --type SecureString
   ```
3. Add the pipeline workflow to the app repo (see Part 6 below)
4. Add GitHub secret `INFRA_GITHUB_TOKEN` — a PAT with `contents:write` and `actions:write` on the `aws-infra` repo

### What happens automatically

The app pipeline pushes the YAML files to `aws-infra/apps/<app-name>/` and fires a `repository_dispatch`. The aws-infra pipeline provisions the Cognito User Pool, S3 bucket, and app clients, then writes all IDs to SSM. The app pipeline reads SSM and proceeds with deploying the app code.

---

## Part 6 — GitHub Actions workflows

### aws-infra pipeline (`.github/workflows/deploy.yml` in this repo)

Triggered by:
- Push to `main` (full redeploy of all registered apps)
- `repository_dispatch` with `event_type: deploy-app` and `client_payload.app` set to the app name

### App pipeline template

Each app repo includes a workflow that:
1. Runs tests
2. Pushes `infra/<stage>.yaml` to `aws-infra/apps/<app-name>/`
3. Fires `repository_dispatch` to `aws-infra`
4. Waits for aws-infra pipeline to complete
5. Reads SSM outputs
6. Deploys app code (Lambda + S3/CloudFront)

See the `crypto-assist` repo for the reference implementation.

---

## Part 7 — Deployed resources (prod)

> Current prod state as of 2026-06-23

| Resource | Value |
|---|---|
| RDS Cluster | `infra-prod-maindbcluster-baeusako` |
| RDS Endpoint | `infra-prod-maindbcluster-baeusako.cluster-c2pa2kiqykts.us-east-1.rds.amazonaws.com` |
| RDS Credentials | Secrets Manager: `rds!cluster-06de2a7d-3128-4d7a-b76b-c23c28d68b8a` |
| S3 Backup Bucket | `infra-prod-backupsbucket-onzmeohh` |
| **crypto-assist** Cognito User Pool | `us-east-1_viyP4Jgbe` |
| **crypto-assist** Cognito Domain | `crypto-assist.auth.us-east-1.amazoncognito.com` |
| **crypto-assist** Web Client ID | `6kgjpokpsck99tu7phcakmi84k` |
| **crypto-assist** Mobile Client ID | `349nucuq3lupb0p9je5ihrudn6` |

---

## Cost notes

- Aurora Serverless v2 scales to 0 ACU when idle — $0 during inactivity
- Cognito: free up to 50,000 MAU per user pool
- S3: negligible at small scale
- SSM Parameter Store: free tier covers standard parameters
- Estimated platform cost: $5–25/month depending on DB usage

---

## Safety rules

- Never run `sst remove --stage prod` without first creating a manual RDS snapshot
- Cognito User Pools have deletion protection enabled — removing a YAML file does not delete the pool
- DB credentials live in Secrets Manager — never copy them into env files that get committed
