import { authWafRules, type CognitoWafConfig } from "./cognito-waf-spec.ts";

// A regional web ACL on the user pool covers its API and its hosted-UI domains.
export function createAuthWaf(config: CognitoWafConfig, prefix: string, name: string, userPoolArn: $util.Input<string>) {
  const acl = new aws.wafv2.WebAcl(`${prefix}AuthWaf`, {
    name: `${name}-auth`,
    scope: "REGIONAL",
    defaultAction: { allow: {} },
    ruleJson: JSON.stringify(authWafRules(config, name)),
    visibilityConfig: { sampledRequestsEnabled: true, cloudwatchMetricsEnabled: true, metricName: `${name}-auth` },
  });

  // WAF only delivers to log groups named aws-waf-logs-*; they hold client IPs, so they expire.
  const logs = new aws.cloudwatch.LogGroup(`${prefix}AuthWafLogs`, {
    name: `aws-waf-logs-${name}`,
    retentionInDays: 30,
  });

  new aws.wafv2.WebAclLoggingConfiguration(`${prefix}AuthWafLogging`, {
    resourceArn: acl.arn,
    logDestinationConfigs: [logs.arn],
    loggingFilter: {
      defaultBehavior: "DROP",
      filters: [{ behavior: "KEEP", requirement: "MEETS_ANY", conditions: [{ actionCondition: { action: "BLOCK" } }] }],
    },
  });

  new aws.wafv2.WebAclAssociation(`${prefix}AuthWafPool`, {
    resourceArn: userPoolArn,
    webAclArn: acl.arn,
  });
}
