export interface AppConfig {
  name: string;
  cognito: {
    domain: string;
    googleEnabled?: boolean;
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
}

function toPascalCase(str: string): string {
  return str.replace(/(^|[-_])([a-zA-Z])/g, (_, __, c: string) => c.toUpperCase());
}

export function createAppStack(config: AppConfig, stage: string) {
  const prefix = toPascalCase(config.name);
  const paramBase = `/${config.name}/${stage}`;

  const pool = new sst.aws.CognitoUserPool(`${prefix}Pool`, {
    usernames: ["email"],
    domain: { prefix: config.cognito.domain },
  });

  let googleIdP: ReturnType<typeof pool.addIdentityProvider> | undefined;
  if (config.cognito.googleEnabled) {
    const clientId = aws.ssm.getParameterOutput({
      name: `${paramBase}/GoogleClientId`,
      withDecryption: true,
    });
    const clientSecret = aws.ssm.getParameterOutput({
      name: `${paramBase}/GoogleClientSecret`,
      withDecryption: true,
    });

    googleIdP = pool.addIdentityProvider("Google", {
      type: "google",
      details: {
        authorize_scopes: "email profile openid",
        client_id: clientId.value,
        client_secret: clientSecret.value,
      },
      attributes: {
        email: "email",
        name: "name",
        username: "sub",
      },
    });
  }

  const webClient = pool.addClient(`${prefix}Web`, {
    providers: googleIdP ? [googleIdP.providerName, "COGNITO"] : ["COGNITO"],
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
      providers: googleIdP ? [googleIdP.providerName, "COGNITO"] : ["COGNITO"],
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

  const region = aws.getRegionOutput({});
  const cognitoDomain = $util.interpolate`https://${config.cognito.domain}.auth.${region.name}.amazoncognito.com`;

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

}
