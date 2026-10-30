# aws-infra — SST v4 multi-app infrastructure platform

This repo provisions and manages AWS resources for all apps. It is the single source of truth for shared infrastructure. Apps self-register by pushing YAML config files here and triggering this repo's pipeline.

## What lives here

```
apps/                  # one folder per registered app, one YAML per stage
  crypto-assist/
    dev.yaml
    stg.yaml
    prd.yaml
stacks/
  platform.ts          # VPC + RDS Aurora Serverless v2 (shared per stage)
  app-stack.ts         # per-app: Cognito, S3, app clients — driven by YAML
  web-router.ts        # CloudFront Function sources (static-site router, Basic Auth)
sst.config.ts          # entry point: reads all apps/ configs, calls stacks
.github/workflows/
  deploy.yml           # triggered by repository_dispatch from app repos
  diff.yml             # PRs: unit tests + `sst diff` for every stage
```

## Deploying

```bash
npm ci                           # install deps (js-yaml required)
npx sst deploy --stage prod      # create or update all resources
npx sst remove --stage prod      # DANGER: destroys everything (take RDS snapshot first)
```

Deployments are **idempotent** — Pulumi diffs desired vs actual state. Running deploy twice changes nothing if config hasn't changed.

## One-time migration steps (already-deployed prod)

The first run of the restructured `sst.config.ts` will orphan the old `Auth` (Cognito) and `Backups` (S3) resources that were created before the multi-app refactor. Because `removal: "retain"` is set for `prod`, they are NOT deleted from AWS — they just become untracked. The new resources get proper names (e.g., `CryptoAssistPool`).

Before running `sst deploy --stage prod` for the first time with the new code:

1. **Store Google OAuth credentials in SSM** (one-time, per app):
   ```bash
   aws ssm put-parameter --name "/crypto-assist/prod/GoogleClientId" \
     --value "<google-client-id>" \
     --type SecureString --overwrite

   aws ssm put-parameter --name "/crypto-assist/prod/GoogleClientSecret" \
     --value "<google-client-secret>" \
     --type SecureString --overwrite
   ```

2. **Release the Cognito domain** so the new pool can claim it:
   ```bash
   aws cognito-idp delete-user-pool-domain \
     --domain crypto-assist \
     --user-pool-id us-east-1_viyP4Jgbe
   ```

3. Run `npx sst deploy --stage prod`. The new `CryptoAssistPool` is created with proper SSM outputs. The old pool (`us-east-1_viyP4Jgbe`) remains in AWS but unmanaged — delete it manually once everything is verified.

4. **Update Google Cloud Console** — add the new Cognito redirect URI:
   `https://crypto-assist.auth.us-east-1.amazoncognito.com/oauth2/idpresponse`
   (The domain stays the same since we re-used `crypto-assist` prefix.)

## Adding a new app

1. The new app repo creates `infra/{stage}.yaml` (see schema below)
2. The app's GitHub pipeline calls the reusable workflow from `bmartins95/aws-shared-pipeline` — it handles pushing the YAML, triggering this repo, and waiting
3. This pipeline runs `sst deploy` — only the new app's resources are created
4. Outputs are written to SSM Parameter Store under `/<app-name>/<stage>/`
5. The app pipeline reads SSM and continues with deploying app code

**No manual changes to this repo are needed to add a new app** — unless it wants `web.domains` under a root that isn't already in `KNOWN_DNS_ROOTS` (see the custom-domains prerequisite below), in which case that's a one-line addition alongside the one-time DNS delegation.

### Reusable pipeline

The shared pipeline logic lives in `bmartins95/aws-shared-pipeline`. App repos call it with:

```yaml
register-infra:
  uses: bmartins95/aws-shared-pipeline/.github/workflows/register-infra.yml@master
  with:
    app_name: my-app
    stage: prod
  secrets: inherit
```

## SSM output paths

| Path | Value |
|---|---|
| `/<app>/<stage>/CognitoUserPoolId` | Cognito User Pool ID |
| `/<app>/<stage>/CognitoWebClientId` | Web app client ID |
| `/<app>/<stage>/CognitoMobileClientId` | Mobile app client ID |
| `/<app>/<stage>/CognitoDomain` | Cognito hosted UI domain |
| `/<app>/<stage>/S3BackupBucket` | S3 backup bucket name (if `storage.backupBucket: true`) |
| `/<app>/<stage>/EmailDomain` | SES sending domain, verified with Easy DKIM (if `email` is set) |
| `/<app>/<stage>/WebBucketName` | S3 web assets bucket name (if `web.cloudFront: true`) |
| `/<app>/<stage>/WebDistributionId` | CloudFront distribution ID (if `web.cloudFront: true`) |
| `/<app>/<stage>/WebUrl` | Canonical web URL — the first entry in `web.domains` if set, else the CloudFront default domain (if `web.cloudFront: true`) |
| `/<app>/<stage>/WebOrigins` | Comma-separated list of every origin the web app is reachable at (all of `web.domains`, or the CloudFront default domain if unset) — feed this to a backend's CORS `allow_origins`, not `WebUrl`, whenever more than one domain may be configured (if `web.cloudFront: true`) |
| `/platform/<stage>/DbHost` | RDS cluster endpoint |
| `/platform/<stage>/DbSecretArn` | Secrets Manager ARN for DB credentials |
| `/platform/<stage>/AlertsTopicArn` | SNS topic every alarm on this stage notifies (see "Observability" below) |

## Stage naming

- `dev` → development environment
- `stg` → staging environment
- `prod` → production (maps to `prd` in YAML stage field)

## YAML config schema

```yaml
name: my-app
cognito:                    # optional — omit for an app with no sign-in (e.g. a static site)
  domain: my-app            # Cognito hosted UI domain prefix
  customDomain: auth.my-app.example.com  # optional — see "Custom auth domain" below
  googleEnabled: false      # requires SSM: /<app>/<stage>/GoogleClientId + GoogleClientSecret
  sendFromSes: true         # optional, needs `email` and SES production access: see "Cognito emails from SES" below
  waf:                      # optional: see "Cognito WAF" below
    rateLimit: 100          # sign-in, sign-up and reset calls per IP per 5 minutes (at least 10)
  web:
    callbackUrls:
      - https://dxxx.cloudfront.net/callback  # add after first deploy
      - http://localhost:5173/callback
    logoutUrls:
      - https://dxxx.cloudfront.net
      - http://localhost:5173
  mobile:
    callbackUrls:
      - my-app://callback
    logoutUrls:
      - my-app://logout
storage:
  backupBucket: true        # creates a private S3 bucket
web:
  cloudFront: true          # creates S3 + CloudFront distribution for the web SPA
  domains:                  # optional: custom CloudFront aliases instead of the default *.cloudfront.net domain
    - my-app.example.com
    - my-app.example.com.br # a second domain is only useful with geoRedirect below
  geoRedirect:               # optional, only makes sense with 2+ domains — auto-redirects
    defaultDomain: my-app.example.com     # visitors by CloudFront-Viewer-Country between them
    brDomain: my-app.example.com.br       # (BR → brDomain, everyone else → defaultDomain)
  basicAuth: true            # optional: gates the whole distribution behind HTTP Basic Auth
                              # (requires SSM: /<app>/<stage>/BasicAuthUsername + BasicAuthPassword,
                              # both SecureString — put these yourself, Pulumi never generates secrets)
  mode: static               # optional, default "spa" — see "Static sites" below
  hostPrefixes:              # optional, static mode only: host → path prefix it serves at its root
    my-app.example.com.br: /pt-br
  csp: "default-src 'self'"  # optional: full Content-Security-Policy; defaults to Datum's policy,
                              # which also requires SSM /<app>/<stage>/BackendApiUrl to exist
email:                       # optional: an SES sending identity for this stage
  domain: dev.my-app.example.com   # must be under a Route53 root; DKIM CNAMEs, a p=none DMARC TXT, and a
                                   # mail.<domain> MAIL FROM (MX + SPF TXT) are created, and Cognito may send as it
  verifyRecipients:          # optional, SES sandbox only: addresses SES may send to. Email identities are
    - support@example.com    # account-wide, so list each address in ONE stage's YAML (a second one fails)
observability:               # optional: CloudWatch dashboard + alarms, see "Observability" below
  functionPrefix: my-app-backend-dev   # Lambda function name prefix the dashboard charts
  providers:                 # external APIs the app tracks with track_call()
    coingecko:
      monthlyQuota: 10000    # optional: alarm when a day's calls run past 80% of this ÷ 30
      quotaStages: [dev, stg, prod]  # optional: stages sharing the key, summed (default: this stage)
      quotaMetric: AlchemyComputeUnits  # optional: count this metric (sent with a Provider dimension) instead of ApiCalls
    zerion:
      minRemainingPct: 20    # optional: alarm when the provider's own quota header drops below this
    paddle: {}
  counters:                  # optional: app-defined metrics with their own alarm
    ConnectionSyncFailures: { threshold: 5, periodMinutes: 60 }
  sesReputation: true        # optional, ONE stage only: alarms on the account-wide SES bounce and complaint rates
```

### Cognito emails from SES

`cognito.sendFromSes: true` switches the pool from Cognito's default sender (capped at a small daily quota) to the stage's `email` identity, sending as `Datum <no-reply@<email.domain>>` with `support@bumalabs.net` as Reply-To, and sets a plain English fallback message.

- **SES production access comes first.** In the SES sandbox only verified addresses receive mail, so turning this on there stops sign-up and reset codes from reaching anyone else.
- **Custom Message trigger:** if `/<app>/<stage>/CognitoCustomMessageArn` exists, the pool calls that Lambda to render its emails. The app's own deploy writes it, and it runs after this stack, so the first deploy that turns on `sendFromSes` sends the fallback text and the trigger attaches on the next deploy.
- If the app ever replaces that Lambda (a new function name), run this stack again right away: until then the pool calls a function that no longer exists, and sign-up fails.

### Cognito WAF

`cognito.waf` creates a regional web ACL `<app>-<stage>-auth` on the user pool. It covers the pool's API and its hosted-UI domains.

- **`AuthRateLimit`** blocks an IP that makes more than `rateLimit` counted calls in 5 minutes. It counts only sign-in, sign-up and reset calls (`X-Amz-Target` InitiateAuth, RespondToAuthChallenge, SignUp, ConfirmSignUp, ResendConfirmationCode, ForgotPassword, ConfirmForgotPassword) and the hosted UI's `/login`, `/signup`, `/forgotPassword` and `/confirmForgotPassword`. Session renewals (`GetTokensFromRefreshToken`) and the `/oauth2/*` social redirects are never counted.
- **`IpReputation`** is the AWS managed `AWSManagedRulesAmazonIpReputationList`.
- A blocked call reaches the app as a `ForbiddenException`.
- Only blocked requests are logged, to `aws-waf-logs-<app>-<stage>`, kept for 30 days because they hold client IPs.

Spec tests: `node --experimental-strip-types --test stacks/cognito-waf-spec.test.ts`.

### Observability

Every stage has one SNS topic, `platform-<stage>-alerts`, shared by every app. Its ARN is in `/platform/<stage>/AlertsTopicArn`. The topic e-mails the address in SSM `/platform/<stage>/AlertEmail` (a plain String, kept out of git). Set it to `none` for a stage whose alarms should stay silent. **The parameter must exist before a deploy**, or the deploy fails. After the first deploy, AWS sends a confirmation e-mail, and nothing arrives until someone clicks its link.

An app's `observability:` block creates alarms and a `<app>-<stage>` dashboard. Both read the `Observability` metrics namespace written by the [bmartins95/observability](https://github.com/bmartins95/observability) clients. Every alarm notifies the stage's topic on ALARM and on OK, and missing data counts as fine.

| Alarm | Fires when |
|---|---|
| `<app>-<stage>-api-rate-limited` | any listed provider answered 429 in 5 min |
| `<app>-<stage>-api-failures` | 10+ failed provider calls in 15 min |
| `<app>-<stage>-backend-errors` / `-web-errors` / `-job-errors` | `Errors{Source}` ≥ 5 / 20 / 1 in 15 / 15 / 5 min |
| `<app>-<stage>-<counter>` | a `counters` entry reaches its threshold |
| `<app>-<stage>-<provider>-quota-pace` | the last day's calls, or `quotaMetric` units (summed over `quotaStages`), ≥ 80% of `monthlyQuota` ÷ 30 |
| `<app>-<stage>-<provider>-quota-remaining` | the lowest `ApiQuotaRemainingPct` over `quotaStages` < `minRemainingPct` |
| `<app>-<stage>-ses-bounce-rate` / `-ses-complaint-rate` | `sesReputation` is set and the account's SES bounce rate ≥ 5% / complaint rate ≥ 0.1% |

A provider key is often shared by every stage, so put the quota settings in one stage's YAML only (prod), with `quotaStages` listing the stages that share the key. Otherwise each stage alarms on the same quota.

Alarms on the app's own Lambdas (errors, timeouts) belong in the app's SST config, since their function names only exist after the app deploys. Read `/platform/<stage>/AlertsTopicArn` for their actions.

The dashboard's "Latest errors" table lists the app's log groups when the stack deploys. On an app's very first deploy those don't exist yet, so the table appears from the next deploy on.

Spec tests: `node --experimental-strip-types --test stacks/observability-spec.test.ts`.

### Static sites (`web.mode: static`)

The default `spa` mode answers every 403/404 with `/index.html` and a 200, for a client-side router. `static` is for a multi-page static build (Astro, Next export, …) where each page is its own `dir/index.html`:

- A viewer-request router (`<Prefix>WebRouter`, source in `stacks/web-router.ts`) serves `/about/` from `/about/index.html`, 301s `/about` → `/about/` and `www.<host>` → `<host>`, and applies the Basic Auth gate when `basicAuth: true`.
- Missing pages get `/404.html` with a real 404 status (the build must emit one).
- `hostPrefixes` lets one distribution serve a locale from its own domain: with `{my-app.example.com.br: /pt-br}`, `my-app.example.com.br/x/` serves `/pt-br/x/index.html`, and `/pt-br/...` on any host 301s there with the prefix stripped. Files (any path whose last segment has a dot) are never rewritten, so assets are shared by every host.
- `geoRedirect` is not supported in static mode (both would need the single viewer-request function slot).

Router tests: `node --test stacks/web-router.test.ts` (Node 22.6+).

**CloudFront two-step setup:** The first deploy creates the CloudFront distribution and writes its URL to SSM `/<app>/<stage>/WebUrl`. After that first deploy, read the URL and add it to `cognito.web.callbackUrls` / `logoutUrls` in the YAML, then push again to update the Cognito client.

**Custom domains (`web.domains`) — one-time prerequisite:** each domain's root must be listed in `KNOWN_DNS_ROOTS` at the top of `stacks/app-stack.ts`, either as a Route53 hosted zone in this account (`route53: true`) or as a root whose DNS stays at an external provider (`route53: false`, see below). For Route53 roots this stack only looks up the zone, it never creates one. Getting a new root delegated is a one-time manual step (not automatable from here, since it requires access to whichever registrar/DNS provider currently holds the domain), and the exact mechanism depends on what that provider supports:

- **Subdomain delegation (preferred when the registrar supports NS records, e.g. Cloudflare):** delegates only a subtree, so the registrar keeps control of everything else under the domain (MX records, other subdomains, ...). Repeated once per project/subdomain that wants this treatment.
  1. `aws route53 create-hosted-zone --name <subdomain-root> --caller-reference <anything-unique>` — prints 4 NS records.
  2. Add those 4 NS records as an **NS record** for that subdomain's name at the registrar.
  3. Add `<subdomain-root>` to `KNOWN_DNS_ROOTS`.
- **Whole-domain delegation (required when the registrar has no NS record type, e.g. Registro.br for `.com.br` — confirmed missing from its DNS zone editor in practice):** hands the entire domain's DNS to Route53. Done once per domain, ever — every project after that is just a new record in the same zone, no further registrar-side steps.
  1. `aws route53 create-hosted-zone --name <bare-apex-domain> --caller-reference <anything-unique>` — prints 4 NS records.
  2. Change the domain's own nameservers (not an NS *record* within a zone — the registrar's top-level "change nameservers" setting) to those 4.
  3. Add `<bare-apex-domain>` to `KNOWN_DNS_ROOTS`.

- **No delegation — DNS stays at the external provider (`route53: false`):** for an apex that can't be delegated without breaking something else — `bumalabs.net`, whose mail runs on Cloudflare Email Routing. The stack still creates the ACM certificate and the CloudFront aliases, but creates no DNS records; they are added by hand at the provider, once:
  1. Deploy. `<Prefix>WebCertValidation` waits (up to ~75 min) for the certificate to be validated. While it waits, read the validation CNAMEs:
     ```bash
     arn=$(aws acm list-certificates --region us-east-1 --query "CertificateSummaryList[?DomainName=='<first domain>'].CertificateArn" --output text)
     aws acm describe-certificate --region us-east-1 --certificate-arn "$arn" --query "Certificate.DomainValidationOptions[].ResourceRecord"
     ```
  2. Add each external domain's validation CNAME at the provider (on Cloudflare: **DNS only**, grey cloud). Keep them forever — ACM renewals reuse them.
  3. Once the deploy finishes, CNAME each external domain to the distribution (`aws cloudfront get-distribution --id $(aws ssm get-parameter --name /<app>/<stage>/WebDistributionId --query Parameter.Value --output text) --query Distribution.DomainName`). An apex CNAME works on Cloudflare (CNAME flattening). Again **DNS only**: proxying would put Cloudflare's own CDN and certificate in front of CloudFront.

Once delegated, every stage/app under that root (`dev.my-app.example.com`, a second app's `other.example.com`, or for a whole-domain delegation literally any subdomain at all) works with zero further manual DNS steps — only the ACM cert + CloudFront alias records, which this stack fully automates. Today: `datum.bumalabs.net` is subdomain-delegated; the `bumalabs.net` apex (and `www`) stays on Cloudflare as an external-DNS root; `bumalabs.com.br` is whole-domain-delegated (Registro.br's panel has no NS record type — any future project on this domain is just a new record, no registrar steps at all).

## Known SST v4 bugs and workarounds

### `pool.addIdentityProvider()` does not create the AWS resource

SST v4 (confirmed up to 4.15.2) has a bug where `pool.addIdentityProvider()` logs "Created" in the Pulumi output but never calls the AWS API. The identity provider will not exist in the pool.

**Workaround:** use `aws.cognito.IdentityProvider` directly and reference its `.providerName` Output in the providers array — this also establishes the implicit Pulumi dependency so the IdP is created before the clients:

```typescript
const googleIdP = new aws.cognito.IdentityProvider(`${prefix}GoogleIdP`, {
  userPoolId: pool.id,
  providerName: "Google",
  providerType: "Google",
  providerDetails: { client_id: clientId.value, client_secret: clientSecret.value, authorize_scopes: "email profile openid" },
  attributeMapping: { email: "email", name: "name", username: "sub" },
});
const providers = googleIdP ? [googleIdP.providerName, "COGNITO"] : ["COGNITO"];
```

This pattern is already in `stacks/app-stack.ts`. Do not revert to `pool.addIdentityProvider()`.

### Google OAuth per-stage setup

To enable Google login for a stage:
1. Store credentials in SSM: `/crypto-assist/{stage}/GoogleClientId` and `GoogleClientSecret` (SecureString)
2. Set `googleEnabled: true` in the stage YAML
3. Add the Cognito callback URL to Google Cloud Console **Authorized Redirect URIs**:
   `https://{cognito-domain}.auth.us-east-1.amazoncognito.com/oauth2/idpresponse`
   - dev: `https://crypto-assist-dev.auth.us-east-1.amazoncognito.com/oauth2/idpresponse` ✅ (done)
   - prod: `https://crypto-assist.auth.us-east-1.amazoncognito.com/oauth2/idpresponse` ✅ (done)

### Facebook OAuth per-stage setup

To enable Facebook login for a stage:
1. Create a Facebook App at developers.facebook.com with the "Facebook Login for Business" product
2. Store credentials in SSM: `/crypto-assist/{stage}/FacebookClientId` and `FacebookClientSecret` (SecureString)
3. Set `facebookEnabled: true` in the stage YAML
4. Add the Cognito callback URL to the Facebook App's **Valid OAuth Redirect URIs**:
   `https://{cognito-domain}.auth.us-east-1.amazoncognito.com/oauth2/idpresponse`
   - dev: `https://crypto-assist-dev.auth.us-east-1.amazoncognito.com/oauth2/idpresponse`
   - prod: `https://crypto-assist.auth.us-east-1.amazoncognito.com/oauth2/idpresponse`

Both `dev.yaml` and `prod.yaml` ship with `facebookEnabled: false` until steps 1-2 are done for that stage — flipping the flag before the SSM parameters exist fails the deploy (`aws.ssm.getParameterOutput` errors on a missing parameter).

### Custom auth domain

Google brand verification (app name and logo on the consent screen) requires every authorised domain, including the redirect URI's, to be verified in Search Console — impossible for `amazoncognito.com`. `cognito.customDomain` adds a hosted-auth domain under a Route53 root (ACM cert, Cognito custom domain, alias record) **beside** the prefix domain, and switches `/<app>/<stage>/CognitoDomain` and the CSP `connect-src` to it.

Cutover order, so sign-in never breaks:
1. Add `https://<customDomain>/oauth2/idpresponse` to Google's **Authorized redirect URIs** and Facebook's **Valid OAuth Redirect URIs**, keeping the prefix-domain ones.
2. Set `customDomain` in the stage YAML and deploy; the app's web build then picks up the new `CognitoDomain`.
3. After sign-in is verified through the custom domain, remove the prefix-domain redirect URIs from Google and Facebook.

The parent of `customDomain` must already resolve (an A record), or Cognito rejects the domain.

## Cross-provider account linking

A Pre Sign-up Lambda trigger (`functions/cognito-pre-signup/`, wired via `triggers.preSignUp` on `CryptoAssistPool` in `stacks/app-stack.ts`) links a new federated (Google/Facebook) sign-up to an existing account sharing the same verified email, instead of creating a duplicate Cognito user. `email_verified` is mapped in Google's `attributeMapping` so the Lambda can read it; **Facebook has no equivalent field in its Graph API at all** — its emails are treated as verified by policy, since Facebook only ever grants the `email` OAuth permission for addresses it has itself verified. There is nothing to read for Facebook; this is a hardcoded assumption in `functions/cognito-pre-signup/index.ts`, not a mapped attribute.

Linking only proceeds when exactly one existing user (status `CONFIRMED` — native — or `EXTERNAL_PROVIDER` — an already-federated account, which never transitions to `CONFIRMED`) matches the incoming email and that email is verified. Any ambiguous match (>1 existing user) or an unexpected error from the Cognito API **fails the sign-up closed** — it never silently falls back to creating an unlinked duplicate, since that would recreate the exact bug this exists to fix. A retry of an already-linked identity (e.g. a client retry after a network blip) is treated as a no-op, not a second failure.

The linking decision logic (`functions/cognito-pre-signup/decide.ts`) is unit-tested with Node's built-in test runner — no new test framework was added to this repo for it:

```bash
node --test functions/cognito-pre-signup/decide.test.ts
```

**IAM permission note:** the trigger's permissions (`cognito-idp:ListUsers`, `cognito-idp:AdminLinkProviderForUser`) are scoped to `arn:aws:cognito-idp:{region}:{accountId}:userpool/*` (this account/region, wildcarding only the pool ID) rather than the pool's own exact ARN — the pool's ARN doesn't exist yet at the point the trigger is declared as part of the pool's own construction, a genuine circular reference in Pulumi/SST.

### `AdminLinkProviderForUser` cannot merge two already-existing accounts

Confirmed live against the dev pool: this API only links a federated identity that has **not yet** created its own Cognito shadow user. Calling it against an already-independently-existing user (e.g. a pre-existing duplicate Google/Facebook account created before this feature shipped) fails with `InvalidParameterException: Merging is not currently supported, provide a SourceUser that has not been signed up in order to link`. There is no supported Cognito API to retroactively merge two already-existing users.

To resolve pre-existing duplicates retroactively, use `scripts/merge-duplicate-cognito-users.ts`:

```bash
npx tsx scripts/merge-duplicate-cognito-users.ts --stage dev --dry-run   # review first
npx tsx scripts/merge-duplicate-cognito-users.ts --stage dev            # then run for real
```

It groups users by email, keeps the oldest account as canonical, and:
- **Deletes** each non-canonical **federated** account (`AdminDeleteUser`) — that person's next sign-in via the same provider is then a genuinely new sign-up, which the Pre Sign-up Lambda above links correctly to the canonical account.
- **Disables** (never deletes) a non-canonical **native** (email/password) account instead — there is no provider to re-authenticate through, so it can't be resolved the same way.

The script never touches wallet data (`ops` table) — it has no network path to Aurora (private VPC subnet, no path from a local machine). Before running for real, manually confirm which duplicate account(s) actually hold wallet data (e.g. sign in as each identity and check), since the script can only warn you to check, not check itself. It is idempotent by construction: a deleted user no longer appears in `ListUsers`, so re-running finds no remaining duplicate group.

### `sst state repair` — manual recovery only, do not automate

`sst state repair` was run unconditionally before every deploy for a while (added to work
around a one-time Google IdP pending-replacement issue — now fixed properly via the `aliases`
workaround below). Running it on every deploy is dangerous: it can decide a stateful resource
(the Cognito Pool, the Aurora cluster in `platform.ts`) is unrecognized and drop it from
tracking, so the next `sst deploy` creates a brand-new one — orphaning the old one (with real
user data) silently in AWS. This reproduced as data appearing wiped after every dev deploy.

It has been removed from `.github/workflows/deploy.yml`. If state genuinely gets corrupted
(e.g. an interrupted deploy), run it manually and inspect the diff before deploying again:

```bash
npx sst state repair --stage <stage>   # exits 1 even when it reports "No changes made"
```

### CloudFront CSP `connect-src` must list every endpoint the browser calls

The CSP in `stacks/app-stack.ts` blocks browser `fetch`/XHR to any host not in `connect-src`.
A blocked call produces **no visible app error** when the frontend catches fetch failures —
the feature just silently degrades on deployed environments while working on localhost
(the Vite dev server serves no CSP header). Incident 2026-07-06: coin search only showed
already-owned coins because `api.coingecko.com` was never added to `connect-src` (`img-src`
had the CoinGecko image host, which made the omission easy to miss).

When a frontend change adds a direct browser call to a new external API, add the host to
`connect-src` in the same change. Current non-obvious entry: `https://api.coingecko.com` —
required until crypto-assist's PLAN item 13 moves coin search/prices behind the backend,
after which it should be removed again. `https://api.pwnedpasswords.com` is for auth-kit's
leaked-password check (crypto-assist Item 35). If it is blocked, the check lets every password through silently.

To verify what an environment actually serves: `curl -sSI <cloudfront-url> | grep -i content-security-policy`.

### Renaming a Pulumi resource without recreating it (use `aliases`)

If you rename a resource in code (or change its parent path in the URN), Pulumi treats it as DELETE + CREATE, which fails if the AWS resource already exists. Use the `aliases` option to tell Pulumi the new name maps to the old URN:

```typescript
new aws.cognito.IdentityProvider("NewName", { ...inputs }, {
  aliases: ["urn:pulumi:prod::infra::OldParentType$aws:cognito/...:IdentityProvider::OldName"],
});
```

The alias is looked up against the current state. If it matches, Pulumi does an UPDATE in place. If it does not match (e.g., the resource was already migrated in a previous deploy), the alias is silently ignored. It is safe to leave aliases in place permanently.

This pattern was used to migrate `GoogleIdentityProvider` (nested under the old SST `CognitoIdentityProvider` wrapper) to the top-level `CryptoAssistGoogleIdP` resource.

## Safety rules

- Never delete the prod stack without first creating a manual RDS snapshot
- Cognito User Pools have deletion protection — removing a YAML does not delete the pool automatically
- Google OAuth credentials live in SSM SecureString, never in YAML files
- DB credentials live in Secrets Manager — never in `.env` files that could be committed

## Cost notes

- Aurora Serverless v2 scales to 0 ACU when idle ($0 during inactivity)
- Cognito: free up to 50,000 MAU per user pool
- SSM Parameter Store: standard parameters are free
- NAT instance (`nat: "ec2"`, t4g.nano): ~$3–4/month. Gives private-subnet Lambdas
  outbound internet (Cognito JWKS, CoinGecko, Secrets Manager). A managed NAT Gateway
  would be ~$32/month — the EC2 NAT instance is the cost-conscious choice for this platform.
- Estimated platform cost: $8–30/month depending on DB usage
- Cognito WAF: about $7/month per stage that sets `cognito.waf` ($5 per web ACL, $1 per rule) plus $0.60 per million requests, billed by the hour
- Observability: custom metrics cost $0.30 each per month, billed only for hours they are sent. Alarms beyond the first 10 cost $0.10 each, and dashboards beyond the first 3 cost $3 each. Metric dimensions are limited to App, Stage and Provider, Source or Job, so the cost doesn't grow with traffic.
