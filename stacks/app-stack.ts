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
  };
}

function toPascalCase(str: string): string {
  return str.replace(/(^|[-_])([a-zA-Z])/g, (_, __, c: string) => c.toUpperCase());
}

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
    const backendApiUrl = aws.ssm.getParameterOutput({
      name: `${paramBase}/BackendApiUrl`,
    });

    const cspPolicy = new aws.cloudfront.ResponseHeadersPolicy(`${prefix}WebCspPolicy`, {
      securityHeadersConfig: {
        contentSecurityPolicy: {
          contentSecurityPolicy: $util.interpolate`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com; font-src 'self' https://cdn.jsdelivr.net https://fonts.gstatic.com; img-src 'self' https://coin-images.coingecko.com ${backendApiUrl.value}; connect-src 'self' https://cognito-idp.us-east-1.amazonaws.com https://*.amazoncognito.com https://api.coingecko.com ${backendApiUrl.value}`,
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

    const distribution = new aws.cloudfront.Distribution(`${prefix}WebCdn`, {
      enabled: true,
      defaultRootObject: "index.html",
      priceClass: "PriceClass_200",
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
      },
      customErrorResponses: [
        { errorCode: 403, responseCode: 200, responsePagePath: "/index.html" },
        { errorCode: 404, responseCode: 200, responsePagePath: "/index.html" },
      ],
      restrictions: {
        geoRestriction: { restrictionType: "none" },
      },
      viewerCertificate: {
        cloudfrontDefaultCertificate: true,
      },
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
      value: $util.interpolate`https://${distribution.domainName}`,
      overwrite: true,
    });
  }
}
