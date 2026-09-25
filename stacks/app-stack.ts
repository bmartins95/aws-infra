export interface AppConfig {
  name: string;
  cognito: {
    domain: string;
    googleEnabled?: boolean;
    facebookEnabled?: boolean;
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
    // on the CloudFront-Viewer-Country header.
    geoRedirect?: {
      defaultDomain: string;
      brDomain: string;
    };
    // When set, gates the distribution behind HTTP Basic Auth (credentials
    // read from SSM at deploy time, see BasicAuthUsername/BasicAuthPassword)
    // — used to lock down dev/stg before they sit behind a guessable custom
    // domain, without depending on a fixed IP.
    basicAuth?: boolean;
  };
}

function toPascalCase(str: string): string {
  return str.replace(/(^|[-_])([a-zA-Z])/g, (_, __, c: string) => c.toUpperCase());
}

// The Route53 zones this account actually owns, i.e. what was delegated —
// NOT necessarily the apex of each registrar-held domain. The two domains
// ended up delegated differently because their registrars support different
// mechanisms:
// - bumalabs.net: only the `datum` subdomain is delegated (an NS record at
//   Cloudflare) — the apex itself stays on Cloudflare's own DNS.
// - bumalabs.com.br: the *entire* domain is delegated (Registro.br's DNS
//   panel has no NS record type, so subdomain-only delegation isn't
//   possible there — the whole domain's nameservers had to be repointed at
//   Route53 instead).
// Kept as an explicit allowlist rather than generically parsing "the
// registrable part" of a domain — bumalabs.com.br has a two-label public
// suffix (.com.br) while bumalabs.net has one, so a generic parser needs a
// full public-suffix list to get this right, and we only ever have these two
// roots anyway. Throws loudly on a typo'd or unexpected domain instead of
// silently guessing the wrong zone.
const KNOWN_DNS_ROOTS = ["datum.bumalabs.net", "bumalabs.com.br"];

function rootDomainOf(domain: string): string {
  const root = KNOWN_DNS_ROOTS.find((r) => domain === r || domain.endsWith(`.${r}`));
  if (!root) {
    throw new Error(`"${domain}" is not under a known DNS root (${KNOWN_DNS_ROOTS.join(", ")})`);
  }
  return root;
}

// Fixed AWS constant for CloudFront distributions used as a Route53 alias
// target — the same value for every CloudFront distribution in every AWS
// account, not something Pulumi/the API surfaces per-distribution.
const CLOUDFRONT_ALIAS_HOSTED_ZONE_ID = "Z2FDTNDATAQYW2";

export function createAppStack(config: AppConfig, stage: string) {
  const prefix = toPascalCase(config.name);
  const paramBase = `/${config.name}/${stage}`;

  // Known independently of the pool (account/region, not the not-yet-created pool ID)
  // so the trigger's permissions below can scope to "any pool in this account/region"
  // rather than a bare "*" — the pool's own ARN can't be referenced here since this
  // trigger is declared as part of the pool's own construction, before it exists.
  const accountId = aws.getCallerIdentityOutput({}).accountId;
  const region = aws.getRegionOutput({}).name;

  const pool = new sst.aws.CognitoUserPool(`${prefix}Pool`, {
    usernames: ["email"],
    domain: { prefix: config.cognito.domain },
    triggers: {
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
  if (config.cognito.googleEnabled) {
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
  if (config.cognito.facebookEnabled) {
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
    callbackUrls: config.cognito.web.callbackUrls,
    transform: {
      client: (args) => {
        args.logoutUrls = config.cognito.web.logoutUrls;
      },
    },
  });

  let mobileClient: ReturnType<typeof pool.addClient> | undefined;
  if (config.cognito.mobile) {
    const mobile = config.cognito.mobile;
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

  let bucket: sst.aws.Bucket | undefined;
  if (config.storage?.backupBucket) {
    bucket = new sst.aws.Bucket(`${prefix}Backups`);
  }

  const cognitoDomain = $util.interpolate`https://${config.cognito.domain}.auth.${region}.amazoncognito.com`;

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

  if (bucket) {
    new aws.ssm.Parameter(`${prefix}S3BackupBucket`, {
      name: `${paramBase}/S3BackupBucket`,
      type: "String",
      value: bucket.name,
      overwrite: true,
    });
  }

  if (config.web?.cloudFront) {
    const domains = config.web.domains ?? [];
    const backendApiUrl = aws.ssm.getParameterOutput({
      name: `${paramBase}/BackendApiUrl`,
    });

    const cspPolicy = new aws.cloudfront.ResponseHeadersPolicy(`${prefix}WebCspPolicy`, {
      securityHeadersConfig: {
        contentSecurityPolicy: {
          contentSecurityPolicy: $util.interpolate`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com; font-src 'self' https://cdn.jsdelivr.net https://fonts.gstatic.com; img-src 'self' https://coin-images.coingecko.com https://cdn.zerion.io https://chain-icons.s3.amazonaws.com ${backendApiUrl.value}; connect-src 'self' https://cognito-idp.us-east-1.amazonaws.com https://*.amazoncognito.com https://api.coingecko.com ${backendApiUrl.value}`,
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
    // zone creation + NS-delegation step this depends on.
    let certValidation: aws.acm.CertificateValidation | undefined;
    if (domains.length > 0) {
      const cert = new aws.acm.Certificate(`${prefix}WebCert`, {
        domainName: domains[0],
        subjectAlternativeNames: domains.slice(1),
        validationMethod: "DNS",
      });

      const validationRecords = domains.map((domain, i) => {
        const zone = aws.route53.getZoneOutput({ name: `${rootDomainOf(domain)}.` });
        const validationOption = cert.domainValidationOptions.apply(
          (opts) => opts.find((o) => o.domainName === domain)!
        );
        return new aws.route53.Record(`${prefix}CertValidation${i}`, {
          zoneId: zone.zoneId,
          name: validationOption.resourceRecordName,
          type: validationOption.resourceRecordType,
          records: [validationOption.resourceRecordValue],
          ttl: 60,
        });
      });

      certValidation = new aws.acm.CertificateValidation(`${prefix}WebCertValidation`, {
        certificateArn: cert.arn,
        validationRecordFqdns: validationRecords.map((r) => r.fqdn),
      });
    }

    // Prod-only: redirects visitors between the two regional domains based on
    // the viewer's country, so a shared link or old bookmark always lands
    // people on the domain meant for their region.
    let geoRedirectFunction: aws.cloudfront.Function | undefined;
    if (config.web.geoRedirect) {
      const { defaultDomain, brDomain } = config.web.geoRedirect;
      geoRedirectFunction = new aws.cloudfront.Function(`${prefix}GeoRedirect`, {
        runtime: "cloudfront-js-2.0",
        code: `function handler(event) {
  var request = event.request;
  var host = request.headers.host.value;
  var countryHeader = request.headers["cloudfront-viewer-country"];
  if (!countryHeader) return request;
  var country = countryHeader.value;
  if (country === "BR" && host === "${defaultDomain}") {
    return { statusCode: 302, statusDescription: "Found", headers: { location: { value: "https://${brDomain}" + request.uri } } };
  }
  if (country !== "BR" && host === "${brDomain}") {
    return { statusCode: 302, statusDescription: "Found", headers: { location: { value: "https://${defaultDomain}" + request.uri } } };
  }
  return request;
}`,
      });
    }

    // Dev/stg lockdown: gates every request behind HTTP Basic Auth instead of
    // an IP allowlist, so it isn't tied to a fixed/static IP and works from
    // anywhere. CloudFront Functions have no network access at request time,
    // so the expected credentials are resolved from SSM at deploy time and
    // baked into the function's code — the same tradeoff this stack already
    // makes for the Google/Facebook IdP client secrets above.
    let basicAuthFunction: aws.cloudfront.Function | undefined;
    if (config.web.basicAuth) {
      const username = aws.ssm.getParameterOutput({
        name: `${paramBase}/BasicAuthUsername`,
        withDecryption: true,
      });
      const password = aws.ssm.getParameterOutput({
        name: `${paramBase}/BasicAuthPassword`,
        withDecryption: true,
      });
      const expectedHeader = $util.all([username.value, password.value]).apply(
        ([u, p]) => "Basic " + Buffer.from(`${u}:${p}`).toString("base64")
      );

      basicAuthFunction = new aws.cloudfront.Function(`${prefix}BasicAuth`, {
        runtime: "cloudfront-js-2.0",
        code: $util.interpolate`function handler(event) {
  var request = event.request;
  var auth = request.headers.authorization && request.headers.authorization.value;
  if (auth !== "${expectedHeader}") {
    return {
      statusCode: 401,
      statusDescription: "Unauthorized",
      headers: {
        "www-authenticate": { value: 'Basic realm="Restricted"' },
        "content-type": { value: "text/html; charset=utf-8" },
        "cache-control": { value: "no-store" },
      },
      body: {
        encoding: "text",
        data: "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width, initial-scale=1'><title>Sign-in required</title></head>" +
          "<body style='font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5'>" +
          "<h1 style='font-size:1.25rem'>Sign-in required</h1>" +
          "<p>The username or password was wrong, or the sign-in was cancelled. Both are case-sensitive; on a phone, check the keyboard did not capitalize the first letter.</p>" +
          "<p><a href=''>Try again</a></p></body></html>",
      },
    };
  }
  return request;
}`,
      });
    }

    // Prod's geo-redirect and dev/stg's Basic Auth are mutually exclusive in
    // practice (no stage config sets both) — CloudFront only supports one
    // function per event type per cache behavior anyway, so this picks
    // whichever one this stage actually configured.
    const viewerRequestFunction = geoRedirectFunction ?? basicAuthFunction;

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
        responseHeadersPolicyId: cspPolicy.id,
        functionAssociations: viewerRequestFunction
          ? [{ eventType: "viewer-request", functionArn: viewerRequestFunction.arn }]
          : undefined,
      },
      customErrorResponses: [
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
    domains.forEach((domain, i) => {
      const zone = aws.route53.getZoneOutput({ name: `${rootDomainOf(domain)}.` });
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
