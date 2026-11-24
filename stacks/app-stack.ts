import { basicAuthFunctionCode, geoRedirectFunctionCode, staticRouterFunctionCode, type GeoRedirectOptions } from "./web-router";
import type { ObservabilityConfig } from "./observability-spec.ts";
import type { CognitoWafConfig } from "./cognito-waf-spec.ts";
import { createAuthWaf } from "./cognito-waf.ts";
import { dmarcInboxAddress, dmarcRecord } from "./email-spec.ts";

export interface AppConfig {
  name: string;
  // Optional: a static site with no sign-in (e.g. a company site) has no pool.
  cognito?: {
    domain: string;
    // Optional hosted-auth domain on a Route53 root, e.g. "auth.datum.bumalabs.net".
    // Google brand verification needs every OAuth redirect URI on a domain we
    // can verify in Search Console, which amazoncognito.com never is.
    customDomain?: string;
    googleEnabled?: boolean;
    facebookEnabled?: boolean;
    // Sends the pool's emails through the stage's `email` identity instead of
    // Cognito's capped default sender. Needs SES production access, or only
    // verified recipients get their codes. A Custom Message trigger is attached
    // when /<app>/<stage>/CognitoCustomMessageArn exists.
    sendFromSes?: boolean;
    // A WAF on the pool that rate-limits sign-in, sign-up and reset calls per IP.
    waf?: CognitoWafConfig;
    web: {
      callbackUrls: string[];
      logoutUrls: string[];
    };
    mobile?: {
      callbackUrls: string[];
      logoutUrls: string[];
    };
  };
  storage?: {
    backupBucket?: boolean;
  };
  web?: {
    cloudFront?: boolean;
    // Custom CloudFront aliases for this stage, e.g. ["dev.datum.bumalabs.net"]
    // or, for prod, both regional domains. Each domain's root (everything after
    // the first label) must already be a Route53 hosted zone in this account —
    // this stack only looks the zone up, it never creates one (see AGENTS.md).
    domains?: string[];
    // Prod-only: auto-redirects visitors between the two regional domains based
    // on the CloudFront-Viewer-Country header (see web-router.ts).
    geoRedirect?: GeoRedirectOptions;
    // When set, gates the distribution behind HTTP Basic Auth (credentials
    // read from SSM at deploy time, see BasicAuthUsername/BasicAuthPassword)
    // — used to lock down dev/stg before they sit behind a guessable custom
    // domain, without depending on a fixed IP.
    basicAuth?: boolean;
    // "spa" (default): every 403/404 serves /index.html with a 200, for a
    // client-side router. "static": a multi-page site — directory URLs are
    // served from their index.html by a router function (see web-router.ts)
    // and missing pages get /404.html with a real 404 status.
    mode?: "spa" | "static";
    // Static mode only: host → path prefix it serves at its root, e.g.
    // {"example.com.br": "/pt-br"} for a locale that lives on its own domain.
    // Every key must also be listed in `domains`.
    hostPrefixes?: Record<string, string>;
    // Full Content-Security-Policy header value. When unset, the policy built
    // for the Datum web app (Cognito, CoinGecko, the backend URL) is used.
    csp?: string;
  };
  // An SES sending identity for this stage. The domain must sit under a
  // Route53 root, because its DKIM and DMARC records are created here.
  email?: {
    domain: string;
    // Addresses SES may send to while the account is in the SES sandbox.
    // Email identities are account-wide, so list each address in only one
    // stage's YAML, or the second stage's deploy fails on a duplicate.
    verifyRecipients?: string[];
    // Where receiving servers send their daily DMARC reports (the rua tag). A
    // mailbox on another organizational domain would also have to authorize it.
    dmarcReports?: string;
    // Receive dmarcReports into an S3 bucket, through an MX on this domain and an
    // SES receipt rule. SES has one active receipt rule set per account and
    // region, so only one stage's YAML sets it and the others point at its address.
    receiveDmarcReports?: boolean;
  };
  // A CloudWatch dashboard and alarms for this stage, fed by the
  // bmartins95/observability clients. Alarms notify the stage's alerts topic.
  observability?: ObservabilityConfig;
}

export function toPascalCase(str: string): string {
  return str.replace(/(^|[-_])([a-zA-Z])/g, (_, __, c: string) => c.toUpperCase());
}

// Every DNS root a custom domain may live under, and who serves its records.
// `route53: true` roots are hosted zones this account actually owns, i.e. what
// was delegated — NOT necessarily the apex of each registrar-held domain:
// - datum.bumalabs.net: only the `datum` subdomain is delegated (an NS record
//   at Cloudflare).
// - bumalabs.com.br: the *entire* domain is delegated (Registro.br's DNS
//   panel has no NS record type, so subdomain-only delegation isn't
//   possible there — the whole domain's nameservers had to be repointed at
//   Route53 instead).
// `route53: false` roots stay on an external DNS provider; this stack creates
// no records there, so the ACM validation CNAMEs and the CNAMEs pointing at
// CloudFront are added by hand (see AGENTS.md):
// - bumalabs.net: the apex stays on Cloudflare, whose Email Routing handles
//   the domain's mail — moving its nameservers would break that.
// Kept as an explicit allowlist rather than generically parsing "the
// registrable part" of a domain — bumalabs.com.br has a two-label public
// suffix (.com.br) while bumalabs.net has one, so a generic parser needs a
// full public-suffix list to get this right. The most specific root wins
// (datum.bumalabs.net over bumalabs.net). Throws loudly on a typo'd or
// unexpected domain instead of silently guessing the wrong zone.
const KNOWN_DNS_ROOTS: { root: string; route53: boolean }[] = [
  { root: "datum.bumalabs.net", route53: true },
  { root: "bumalabs.com.br", route53: true },
  { root: "bumalabs.net", route53: false },
];

function dnsRootOf(domain: string): { root: string; route53: boolean } {
  const matches = KNOWN_DNS_ROOTS.filter(({ root }) => domain === root || domain.endsWith(`.${root}`));
  if (matches.length === 0) {
    throw new Error(
      `"${domain}" is not under a known DNS root (${KNOWN_DNS_ROOTS.map((r) => r.root).join(", ")})`
    );
  }
  return matches.reduce((a, b) => (b.root.length > a.root.length ? b : a));
}

// Fixed AWS constant for CloudFront distributions used as a Route53 alias
// target — the same value for every CloudFront distribution in every AWS
// account, not something Pulumi/the API surfaces per-distribution.
const CLOUDFRONT_ALIAS_HOSTED_ZONE_ID = "Z2FDTNDATAQYW2";

// A pool may hold one prefix domain and one custom domain at once, so this is
// added beside the prefix domain: redirect URIs registered at Google/Facebook
// for the prefix domain keep working until the cutover to this one is done.
// Returns the domain's URL only once it exists, so the CognitoDomain parameter
// (and the web build that reads it) never points at a domain still being created.
function createCognitoCustomDomain(
  domain: string,
  prefix: string,
  userPoolId: $util.Input<string>,
): $util.Output<string> {
  const dnsRoot = dnsRootOf(domain);
  if (!dnsRoot.route53) {
    throw new Error(`cognito.customDomain "${domain}" must be under a Route53 DNS root`);
  }
  const zone = aws.route53.getZoneOutput({ name: `${dnsRoot.root}.` });

  const cert = new aws.acm.Certificate(`${prefix}AuthCert`, {
    domainName: domain,
    validationMethod: "DNS",
  });
  const validationOption = cert.domainValidationOptions.apply((opts) => opts[0]);
  const validationRecord = new aws.route53.Record(`${prefix}AuthCertValidationRecord`, {
    zoneId: zone.zoneId,
    name: validationOption.resourceRecordName,
    type: validationOption.resourceRecordType,
    records: [validationOption.resourceRecordValue],
    ttl: 60,
  });
  const certValidation = new aws.acm.CertificateValidation(`${prefix}AuthCertValidation`, {
    certificateArn: cert.arn,
    validationRecordFqdns: [validationRecord.fqdn],
  });

  const userPoolDomain = new aws.cognito.UserPoolDomain(`${prefix}AuthDomain`, {
    domain,
    userPoolId,
    certificateArn: certValidation.certificateArn,
  });

  new aws.route53.Record(`${prefix}AuthAliasRecord`, {
    zoneId: zone.zoneId,
    name: domain,
    type: "A",
    aliases: [{
      name: userPoolDomain.cloudfrontDistribution,
      zoneId: userPoolDomain.cloudfrontDistributionZoneId,
      evaluateTargetHealth: false,
    }],
  });

  return userPoolDomain.domain.apply((d) => `https://${d}`);
}

const SUPPORT_EMAIL = "support@bumalabs.net";

interface EmailSender {
  domain: string;
  identity: aws.sesv2.EmailIdentity;
  policy: aws.sesv2.EmailIdentityPolicy;
}

function createCognito(
  cognito: NonNullable<AppConfig["cognito"]>,
  prefix: string,
  paramBase: string,
  stage: string,
  sender?: EmailSender,
  customMessageArn?: `arn:${string}`,
) {
  // Known independently of the pool (account/region, not the not-yet-created pool ID)
  // so the trigger's permissions below can scope to "any pool in this account/region"
  // rather than a bare "*" — the pool's own ARN can't be referenced here since this
  // trigger is declared as part of the pool's own construction, before it exists.
  const accountId = aws.getCallerIdentityOutput({}).accountId;
  const region = aws.getRegionOutput({}).name;

  const pool = new sst.aws.CognitoUserPool(`${prefix}Pool`, {
    usernames: ["email"],
    domain: { prefix: cognito.domain },
    // The fallback Cognito sends when the Custom Message trigger is missing or returns the event unchanged.
    verify: sender && {
      emailSubject: "Your Datum code",
      emailMessage: "Your Datum verification code is {####}.",
    },
    transform: sender && {
      userPool: (args, opts) => {
        args.emailConfiguration = {
          emailSendingAccount: "DEVELOPER",
          sourceArn: sender.identity.arn,
          fromEmailAddress: `Datum <no-reply@${sender.domain}>`,
          replyToEmailAddress: SUPPORT_EMAIL,
        };
        // Cognito refuses a DEVELOPER sender until the identity policy lets it send.
        opts.dependsOn = [sender.policy];
      },
    },
    triggers: {
      ...(customMessageArn && { customMessage: customMessageArn }),
      preSignUp: {
        handler: "functions/cognito-pre-signup/index.handler",
        permissions: [
          {
            actions: ["cognito-idp:ListUsers", "cognito-idp:AdminLinkProviderForUser"],
            resources: [
              $util.interpolate`arn:aws:cognito-idp:${region}:${accountId}:userpool/*`,
            ],
          },
        ],
      },
    },
  });

  // SST's pool.addIdentityProvider() has a bug in v4 where it logs "Created" in Pulumi
  // state but the AWS API call never lands. Using aws.cognito.IdentityProvider directly
  // works correctly for every social IdP below. Passing providerName (an Output<string>)
  // into the providers array also gives Pulumi an implicit dependency so the IdP is
  // created before the clients.
  let googleIdP: aws.cognito.IdentityProvider | undefined;
  if (cognito.googleEnabled) {
    const clientId = aws.ssm.getParameterOutput({
      name: `${paramBase}/GoogleClientId`,
      withDecryption: true,
    });
    const clientSecret = aws.ssm.getParameterOutput({
      name: `${paramBase}/GoogleClientSecret`,
      withDecryption: true,
    });

    googleIdP = new aws.cognito.IdentityProvider(`${prefix}GoogleIdP`, {
      userPoolId: pool.id,
      providerName: "Google",
      providerType: "Google",
      providerDetails: {
        client_id: clientId.value,
        client_secret: clientSecret.value,
        authorize_scopes: "email profile openid",
      },
      attributeMapping: {
        email: "email",
        email_verified: "email_verified",
        name: "name",
        username: "sub",
      },
    }, {
      // Prod state has this resource under the old SST-wrapper URN (sst:aws:CognitoIdentityProvider
      // parent). The alias tells Pulumi they are the same physical resource → UPDATE instead of
      // CREATE+DELETE, avoiding DuplicateProviderException. Safe no-op on stages where the new
      // URN already exists in state.
      aliases: [`urn:pulumi:${stage}::infra::sst:aws:CognitoIdentityProvider$aws:cognito/identityProvider:IdentityProvider::GoogleIdentityProvider`],
    });
  }

  let facebookIdP: aws.cognito.IdentityProvider | undefined;
  if (cognito.facebookEnabled) {
    const clientId = aws.ssm.getParameterOutput({
      name: `${paramBase}/FacebookClientId`,
      withDecryption: true,
    });
    const clientSecret = aws.ssm.getParameterOutput({
      name: `${paramBase}/FacebookClientSecret`,
      withDecryption: true,
    });

    facebookIdP = new aws.cognito.IdentityProvider(`${prefix}FacebookIdP`, {
      userPoolId: pool.id,
      providerName: "Facebook",
      providerType: "Facebook",
      providerDetails: {
        client_id: clientId.value,
        client_secret: clientSecret.value,
        authorize_scopes: "email public_profile",
      },
      attributeMapping: {
        email: "email",
        name: "name",
        username: "id",
      },
    });
  }

  // Each IdP's providerName is Output<string> — keeps the array as Input<string>[]
  // which pool.addClient() expects, and establishes the dependency automatically.
  const providers = [
    ...(googleIdP ? [googleIdP.providerName] : []),
    ...(facebookIdP ? [facebookIdP.providerName] : []),
    "COGNITO",
  ];

  const webClient = pool.addClient(`${prefix}Web`, {
    providers,
    callbackUrls: cognito.web.callbackUrls,
    transform: {
      client: (args) => {
        args.logoutUrls = cognito.web.logoutUrls;
      },
    },
  });

  let mobileClient: ReturnType<typeof pool.addClient> | undefined;
  if (cognito.mobile) {
    const mobile = cognito.mobile;
    mobileClient = pool.addClient(`${prefix}Mobile`, {
      providers,
      callbackUrls: mobile.callbackUrls,
      transform: {
        client: (args) => {
          args.logoutUrls = mobile.logoutUrls;
        },
      },
    });
  }

  if (cognito.waf) {
    createAuthWaf(cognito.waf, prefix, `${prefix.toLowerCase()}-${stage}`, pool.nodes.userPool.arn);
  }

  const cognitoDomain = cognito.customDomain
    ? createCognitoCustomDomain(cognito.customDomain, prefix, pool.id)
    : $util.interpolate`https://${cognito.domain}.auth.${region}.amazoncognito.com`;

  new aws.ssm.Parameter(`${prefix}CognitoUserPoolId`, {
    name: `${paramBase}/CognitoUserPoolId`,
    type: "String",
    value: pool.id,
    overwrite: true,
  });

  new aws.ssm.Parameter(`${prefix}CognitoUserPoolArn`, {
    name: `${paramBase}/CognitoUserPoolArn`,
    type: "String",
    value: pool.nodes.userPool.arn,
    overwrite: true,
  });

  new aws.ssm.Parameter(`${prefix}CognitoDomain`, {
    name: `${paramBase}/CognitoDomain`,
    type: "String",
    value: cognitoDomain,
    overwrite: true,
  });

  new aws.ssm.Parameter(`${prefix}CognitoWebClientId`, {
    name: `${paramBase}/CognitoWebClientId`,
    type: "String",
    value: webClient.id,
    overwrite: true,
  });

  if (mobileClient) {
    new aws.ssm.Parameter(`${prefix}CognitoMobileClientId`, {
      name: `${paramBase}/CognitoMobileClientId`,
      type: "String",
      value: mobileClient.id,
      overwrite: true,
    });
  }
}

function createEmail(email: NonNullable<AppConfig["email"]>, prefix: string, paramBase: string): EmailSender {
  const accountId = aws.getCallerIdentityOutput({}).accountId;
  const region = aws.getRegionOutput({}).name;
  const dnsRoot = dnsRootOf(email.domain);
  if (!dnsRoot.route53) {
    throw new Error(`email.domain "${email.domain}" must be under a Route53 root`);
  }
  const zone = aws.route53.getZoneOutput({ name: `${dnsRoot.root}.` });
  const identity = new aws.sesv2.EmailIdentity(`${prefix}EmailIdentity`, { emailIdentity: email.domain });
  const tokens = identity.dkimSigningAttributes.tokens;
  // Easy DKIM always issues three tokens.
  for (let i = 0; i < 3; i++) {
    new aws.route53.Record(`${prefix}EmailDkim${i}`, {
      zoneId: zone.zoneId,
      name: tokens.apply((t) => `${t[i]}._domainkey.${email.domain}`),
      type: "CNAME",
      ttl: 1800,
      records: [tokens.apply((t) => `${t[i]}.dkim.amazonses.com`)],
    });
  }
  new aws.route53.Record(`${prefix}EmailDmarc`, {
    zoneId: zone.zoneId,
    name: `_dmarc.${email.domain}`,
    type: "TXT",
    ttl: 1800,
    records: [dmarcRecord(email)],
  });
  const inboxAddress = dmarcInboxAddress(email);
  if (inboxAddress) createDmarcInbox(email.domain, inboxAddress, prefix, zone.zoneId);
  // A MAIL FROM on the sending domain aligns SPF with the From address, so DMARC passes on SPF as well as DKIM.
  const mailFrom = `mail.${email.domain}`;
  new aws.sesv2.EmailIdentityMailFromAttributes(`${prefix}EmailMailFrom`, {
    emailIdentity: identity.emailIdentity,
    mailFromDomain: mailFrom,
    behaviorOnMxFailure: "USE_DEFAULT_VALUE",
  });
  new aws.route53.Record(`${prefix}EmailMailFromMx`, {
    zoneId: zone.zoneId,
    name: mailFrom,
    type: "MX",
    ttl: 1800,
    records: [$util.interpolate`10 feedback-smtp.${region}.amazonses.com`],
  });
  new aws.route53.Record(`${prefix}EmailMailFromSpf`, {
    zoneId: zone.zoneId,
    name: mailFrom,
    type: "TXT",
    ttl: 1800,
    records: ["v=spf1 include:amazonses.com ~all"],
  });
  const policy = new aws.sesv2.EmailIdentityPolicy(`${prefix}EmailCognitoPolicy`, {
    emailIdentity: identity.emailIdentity,
    policyName: "cognito-send",
    policy: $util.jsonStringify({
      Version: "2012-10-17",
      Statement: [{
        Effect: "Allow",
        Principal: { Service: "cognito-idp.amazonaws.com" },
        Action: ["ses:SendEmail", "ses:SendRawEmail"],
        Resource: identity.arn,
        Condition: {
          StringEquals: { "aws:SourceAccount": accountId },
          ArnLike: { "aws:SourceArn": $util.interpolate`arn:aws:cognito-idp:${region}:${accountId}:userpool/*` },
        },
      }],
    }),
  });
  (email.verifyRecipients ?? []).forEach((address, i) => {
    new aws.sesv2.EmailIdentity(`${prefix}EmailRecipient${i}`, { emailIdentity: address });
  });
  new aws.ssm.Parameter(`${prefix}EmailDomain`, {
    name: `${paramBase}/EmailDomain`,
    type: "String",
    value: email.domain,
    overwrite: true,
  });
  return { domain: email.domain, identity, policy };
}

function createDmarcInbox(domain: string, address: string, prefix: string, zoneId: $util.Input<string>) {
  const accountId = aws.getCallerIdentityOutput({}).accountId;
  const region = aws.getRegionOutput({}).name;
  const bucket = new aws.s3.BucketV2(`${prefix}DmarcReports`, {});
  new aws.s3.BucketPublicAccessBlock(`${prefix}DmarcReportsPublicAccess`, {
    bucket: bucket.id,
    blockPublicAcls: true,
    blockPublicPolicy: true,
    ignorePublicAcls: true,
    restrictPublicBuckets: true,
  });
  new aws.s3.BucketLifecycleConfigurationV2(`${prefix}DmarcReportsExpiry`, {
    bucket: bucket.id,
    rules: [{ id: "expire-after-a-year", status: "Enabled", filter: {}, expiration: { days: 365 } }],
  });
  const ruleSet = new aws.ses.ReceiptRuleSet(`${prefix}InboundRules`, { ruleSetName: `${prefix}-inbound` });
  const policy = new aws.s3.BucketPolicy(`${prefix}DmarcReportsPolicy`, {
    bucket: bucket.id,
    policy: $util.jsonStringify({
      Version: "2012-10-17",
      Statement: [{
        Effect: "Allow",
        Principal: { Service: "ses.amazonaws.com" },
        Action: "s3:PutObject",
        Resource: $util.interpolate`${bucket.arn}/*`,
        Condition: {
          StringEquals: { "aws:SourceAccount": accountId },
          ArnLike: { "aws:SourceArn": $util.interpolate`arn:aws:ses:${region}:${accountId}:receipt-rule-set/${ruleSet.ruleSetName}:receipt-rule/*` },
        },
      }],
    }),
  });
  // SES checks it can write to the bucket when the rule is created, so the policy must exist first.
  new aws.ses.ReceiptRule(`${prefix}DmarcReportsRule`, {
    name: "dmarc-reports",
    ruleSetName: ruleSet.ruleSetName,
    recipients: [address],
    enabled: true,
    scanEnabled: true,
    tlsPolicy: "Optional",
    s3Actions: [{ position: 1, bucketName: bucket.bucket, objectKeyPrefix: "dmarc/" }],
  }, { dependsOn: [policy] });
  new aws.ses.ActiveReceiptRuleSet(`${prefix}InboundActive`, { ruleSetName: ruleSet.ruleSetName });
  new aws.route53.Record(`${prefix}EmailInboundMx`, {
    zoneId,
    name: domain,
    type: "MX",
    ttl: 1800,
    records: [$util.interpolate`10 inbound-smtp.${region}.amazonaws.com`],
  });
}

// Written by the app's own deploy, which runs after this stack, so the first
// deploy that turns on sendFromSes finds nothing and attaches the trigger on the next one.
async function customMessageArn(paramBase: string): Promise<`arn:${string}` | undefined> {
  const { names, values } = await aws.ssm.getParametersByPath({ path: paramBase, withDecryption: false });
  const value = values[names.indexOf(`${paramBase}/CognitoCustomMessageArn`)];
  return value?.startsWith("arn:") ? `arn:${value.slice("arn:".length)}` : undefined;
}

export async function createAppStack(config: AppConfig, stage: string) {
  const prefix = toPascalCase(config.name);
  const paramBase = `/${config.name}/${stage}`;

  const sender = config.email && createEmail(config.email, prefix, paramBase);

  if (config.cognito) {
    if (config.cognito.sendFromSes && !sender) {
      throw new Error(`${config.name}: cognito.sendFromSes needs an email block`);
    }
    const useSes = config.cognito.sendFromSes ? sender : undefined;
    createCognito(config.cognito, prefix, paramBase, stage, useSes, useSes && await customMessageArn(paramBase));
  }

  if (config.storage?.backupBucket) {
    const bucket = new sst.aws.Bucket(`${prefix}Backups`);
    new aws.ssm.Parameter(`${prefix}S3BackupBucket`, {
      name: `${paramBase}/S3BackupBucket`,
      type: "String",
      value: bucket.name,
      overwrite: true,
    });
  }

  if (config.web?.cloudFront) {
    const web = config.web;
    const domains = web.domains ?? [];
    const isStatic = web.mode === "static";
    const hostPrefixes = web.hostPrefixes ?? {};

    if (isStatic && web.geoRedirect) {
      throw new Error(`${config.name}: web.geoRedirect is not supported with web.mode "static"`);
    }
    if (!isStatic && web.hostPrefixes) {
      throw new Error(`${config.name}: web.hostPrefixes requires web.mode "static"`);
    }
    for (const host of Object.keys(hostPrefixes)) {
      if (!domains.includes(host)) {
        throw new Error(`${config.name}: web.hostPrefixes host "${host}" is not in web.domains`);
      }
    }

    // Only the default (Datum) policy needs the backend URL — a missing
    // BackendApiUrl parameter would otherwise fail the deploy of an app that
    // has no backend at all.
    const csp = web.csp ?? (() => {
      const backendApiUrl = aws.ssm.getParameterOutput({
        name: `${paramBase}/BackendApiUrl`,
      });
      // The OAuth token exchange is a fetch to the hosted-auth domain.
      const cognitoCustomDomain = config.cognito?.customDomain ? ` https://${config.cognito.customDomain}` : "";
      return $util.interpolate`default-src 'self'; script-src 'self' https://cdn.paddle.com https://js.stripe.com https://*.js.stripe.com; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com https://cdn.paddle.com https://sandbox-cdn.paddle.com; font-src 'self' https://cdn.jsdelivr.net https://fonts.gstatic.com; img-src 'self' blob: data: https://coin-images.coingecko.com https://cdn.zerion.io https://chain-icons.s3.amazonaws.com https://qr.stripe.com ${backendApiUrl.value}; frame-src https://buy.paddle.com https://sandbox-buy.paddle.com https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com; connect-src 'self' https://cognito-idp.us-east-1.amazonaws.com https://*.amazoncognito.com${cognitoCustomDomain} https://api.coingecko.com https://api.pwnedpasswords.com https://api.stripe.com ${backendApiUrl.value}`;
    })();

    const cspPolicy = new aws.cloudfront.ResponseHeadersPolicy(`${prefix}WebCspPolicy`, {
      securityHeadersConfig: {
        contentSecurityPolicy: {
          contentSecurityPolicy: csp,
          override: true,
        },
      },
    });

    const webAssets = new aws.s3.BucketV2(`${prefix}WebAssets`, {
      forceDestroy: stage !== "prod",
    });

    new aws.s3.BucketPublicAccessBlock(`${prefix}WebAssetsPublicAccess`, {
      bucket: webAssets.id,
      blockPublicAcls: true,
      blockPublicPolicy: true,
      ignorePublicAcls: true,
      restrictPublicBuckets: true,
    });

    const oac = new aws.cloudfront.OriginAccessControl(`${prefix}WebOac`, {
      originAccessControlOriginType: "s3",
      signingBehavior: "always",
      signingProtocol: "sigv4",
    });

    // ACM cert + DNS validation for the custom domain(s). Zones are looked up,
    // never created here — see AGENTS.md for the one-time manual Route53
    // zone creation + NS-delegation step this depends on. Domains under an
    // external-DNS root get no validation record here: CertificateValidation
    // simply waits until their CNAMEs are added by hand at that provider.
    let certValidation: aws.acm.CertificateValidation | undefined;
    if (domains.length > 0) {
      const cert = new aws.acm.Certificate(`${prefix}WebCert`, {
        domainName: domains[0],
        subjectAlternativeNames: domains.slice(1),
        validationMethod: "DNS",
      });

      // Record names keep each domain's index in `domains`, so adding an
      // external domain never renames (= recreates) an existing record.
      const validationRecords: aws.route53.Record[] = [];
      domains.forEach((domain, i) => {
        const dnsRoot = dnsRootOf(domain);
        if (!dnsRoot.route53) return;
        const zone = aws.route53.getZoneOutput({ name: `${dnsRoot.root}.` });
        const validationOption = cert.domainValidationOptions.apply(
          (opts) => opts.find((o) => o.domainName === domain)!
        );
        validationRecords.push(new aws.route53.Record(`${prefix}CertValidation${i}`, {
          zoneId: zone.zoneId,
          name: validationOption.resourceRecordName,
          type: validationOption.resourceRecordType,
          records: [validationOption.resourceRecordValue],
          ttl: 60,
        }));
      });

      // When validationRecordFqdns is given, the provider insists on a record
      // for *every* domain on the certificate and fails at once otherwise. With
      // external-DNS domains (validated by hand), leave it out: the resource
      // then just waits for the certificate to be ISSUED, still after the
      // Route53 records (dependsOn).
      const hasExternalDns = domains.some((domain) => !dnsRootOf(domain).route53);
      certValidation = new aws.acm.CertificateValidation(`${prefix}WebCertValidation`, {
        certificateArn: cert.arn,
        validationRecordFqdns: hasExternalDns ? undefined : validationRecords.map((r) => r.fqdn),
      }, { dependsOn: validationRecords });
    }

    // Prod-only: redirects visitors between the two regional domains based on
    // the viewer's country, so a shared link or old bookmark always lands
    // people on the domain meant for their region.
    let geoRedirectFunction: aws.cloudfront.Function | undefined;
    let viewerCountryPolicy: aws.cloudfront.OriginRequestPolicy | undefined;
    if (web.geoRedirect) {
      geoRedirectFunction = new aws.cloudfront.Function(`${prefix}GeoRedirect`, {
        runtime: "cloudfront-js-2.0",
        code: geoRedirectFunctionCode(web.geoRedirect),
      });
      // CloudFront hands a function the viewer's country only when a policy asks
      // for the header; without this the redirect never saw a country and never ran.
      viewerCountryPolicy = new aws.cloudfront.OriginRequestPolicy(`${prefix}ViewerCountry`, {
        headersConfig: { headerBehavior: "whitelist", headers: { items: ["CloudFront-Viewer-Country"] } },
        cookiesConfig: { cookieBehavior: "none" },
        queryStringsConfig: { queryStringBehavior: "none" },
      });
    }

    // Dev/stg lockdown: gates every request behind HTTP Basic Auth instead of
    // an IP allowlist, so it isn't tied to a fixed/static IP and works from
    // anywhere. CloudFront Functions have no network access at request time,
    // so the expected credentials are resolved from SSM at deploy time and
    // baked into the function's code — the same tradeoff this stack already
    // makes for the Google/Facebook IdP client secrets above.
    let basicAuthHeader: $util.Output<string> | undefined;
    if (web.basicAuth) {
      const username = aws.ssm.getParameterOutput({
        name: `${paramBase}/BasicAuthUsername`,
        withDecryption: true,
      });
      const password = aws.ssm.getParameterOutput({
        name: `${paramBase}/BasicAuthPassword`,
        withDecryption: true,
      });
      basicAuthHeader = $util.all([username.value, password.value]).apply(
        ([u, p]) => "Basic " + Buffer.from(`${u}:${p}`).toString("base64")
      );
    }

    let basicAuthFunction: aws.cloudfront.Function | undefined;
    if (basicAuthHeader && !isStatic) {
      basicAuthFunction = new aws.cloudfront.Function(`${prefix}BasicAuth`, {
        runtime: "cloudfront-js-2.0",
        code: basicAuthHeader.apply(basicAuthFunctionCode),
      });
    }

    // Static mode: one router function does Basic Auth (if any), www and
    // host-prefix redirects, and index.html resolution — see web-router.ts.
    let staticRouterFunction: aws.cloudfront.Function | undefined;
    if (isStatic) {
      staticRouterFunction = new aws.cloudfront.Function(`${prefix}WebRouter`, {
        runtime: "cloudfront-js-2.0",
        code: basicAuthHeader
          ? basicAuthHeader.apply((header) => staticRouterFunctionCode({ basicAuthHeader: header, hostPrefixes }))
          : staticRouterFunctionCode({ hostPrefixes }),
      });
    }

    // CloudFront only supports one function per event type per cache
    // behavior. Static mode folds everything into its router; in SPA mode,
    // prod's geo-redirect and dev/stg's Basic Auth are mutually exclusive in
    // practice (no stage config sets both), so this picks whichever one this
    // stage actually configured.
    const viewerRequestFunction = staticRouterFunction ?? geoRedirectFunction ?? basicAuthFunction;

    const distribution = new aws.cloudfront.Distribution(`${prefix}WebCdn`, {
      enabled: true,
      defaultRootObject: "index.html",
      priceClass: "PriceClass_200",
      aliases: domains.length > 0 ? domains : undefined,
      origins: [{
        domainName: webAssets.bucketRegionalDomainName,
        originId: "s3",
        originAccessControlId: oac.id,
      }],
      defaultCacheBehavior: {
        targetOriginId: "s3",
        viewerProtocolPolicy: "redirect-to-https",
        allowedMethods: ["GET", "HEAD", "OPTIONS"],
        cachedMethods: ["GET", "HEAD"],
        cachePolicyId: "658327ea-f89d-4fab-a63d-7e88639e58f6", // CachingOptimized
        originRequestPolicyId: viewerCountryPolicy?.id,
        responseHeadersPolicyId: cspPolicy.id,
        functionAssociations: viewerRequestFunction
          ? [{ eventType: "viewer-request", functionArn: viewerRequestFunction.arn }]
          : undefined,
      },
      // S3 behind OAC answers 403 (not 404) for a missing key, so both map
      // to the same "not found" page.
      customErrorResponses: isStatic
        ? [
            { errorCode: 403, responseCode: 404, responsePagePath: "/404.html" },
            { errorCode: 404, responseCode: 404, responsePagePath: "/404.html" },
          ]
        : [
            { errorCode: 403, responseCode: 200, responsePagePath: "/index.html" },
            { errorCode: 404, responseCode: 200, responsePagePath: "/index.html" },
          ],
      restrictions: {
        geoRestriction: { restrictionType: "none" },
      },
      viewerCertificate: certValidation
        ? {
            acmCertificateArn: certValidation.certificateArn,
            sslSupportMethod: "sni-only",
            minimumProtocolVersion: "TLSv1.2_2021",
          }
        : {
            cloudfrontDefaultCertificate: true,
          },
    });

    // Route53 alias record per custom domain, pointing at this distribution.
    // External-DNS domains get a CNAME to the distribution added by hand.
    domains.forEach((domain, i) => {
      const dnsRoot = dnsRootOf(domain);
      if (!dnsRoot.route53) return;
      const zone = aws.route53.getZoneOutput({ name: `${dnsRoot.root}.` });
      new aws.route53.Record(`${prefix}AliasRecord${i}`, {
        zoneId: zone.zoneId,
        name: domain,
        type: "A",
        aliases: [{
          name: distribution.domainName,
          zoneId: CLOUDFRONT_ALIAS_HOSTED_ZONE_ID,
          evaluateTargetHealth: false,
        }],
      });
    });

    new aws.s3.BucketPolicy(`${prefix}WebAssetPolicy`, {
      bucket: webAssets.id,
      policy: $util.jsonStringify({
        Version: "2012-10-17",
        Statement: [{
          Effect: "Allow",
          Principal: { Service: "cloudfront.amazonaws.com" },
          Action: "s3:GetObject",
          Resource: $util.interpolate`${webAssets.arn}/*`,
          Condition: {
            StringEquals: {
              "AWS:SourceArn": distribution.arn,
            },
          },
        }],
      }),
    });

    new aws.ssm.Parameter(`${prefix}WebBucketName`, {
      name: `${paramBase}/WebBucketName`,
      type: "String",
      value: webAssets.bucket,
      overwrite: true,
    });

    new aws.ssm.Parameter(`${prefix}WebDistributionId`, {
      name: `${paramBase}/WebDistributionId`,
      type: "String",
      value: distribution.id,
      overwrite: true,
    });

    new aws.ssm.Parameter(`${prefix}WebUrl`, {
      name: `${paramBase}/WebUrl`,
      type: "String",
      value: domains.length > 0 ? `https://${domains[0]}` : $util.interpolate`https://${distribution.domainName}`,
      overwrite: true,
    });

    // Comma-separated list of every origin this stage's web app is reachable
    // at — consumed by the backend's CORS config, which needs to allow both
    // regional domains in prod, not just the canonical one WebUrl reports.
    new aws.ssm.Parameter(`${prefix}WebOrigins`, {
      name: `${paramBase}/WebOrigins`,
      type: "String",
      value: domains.length > 0
        ? domains.map((d) => `https://${d}`).join(",")
        : $util.interpolate`https://${distribution.domainName}`,
      overwrite: true,
    });
  }
}
