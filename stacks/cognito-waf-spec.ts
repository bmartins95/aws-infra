// WAF rules for an app's `cognito.waf:` YAML block, in the WAF API's JSON shape.
// Kept free of SST/Pulumi globals so they can be unit-tested with
// `node --test stacks/cognito-waf-spec.test.ts`.

export interface CognitoWafConfig {
  // Sign-in, sign-up and reset calls one IP may make per 5 minutes before it is blocked.
  rateLimit: number;
}

// WAF refuses a rate-based limit below 10.
const MIN_RATE_LIMIT = 10;
const WINDOW_SECONDS = 300;

// GetTokensFromRefreshToken is left out so signed-in sessions never count against the limit.
export const COUNTED_TARGET_PATTERN =
  "^AWSCognitoIdentityProviderService\\.(InitiateAuth|RespondToAuthChallenge|SignUp|ConfirmSignUp|ResendConfirmationCode|ForgotPassword|ConfirmForgotPassword)$";
// The hosted UI's password forms; Google and Facebook sign-in only use /oauth2/*.
export const COUNTED_PATH_PATTERN = "^/(login|signup|forgotPassword|confirmForgotPassword)$";

function visibility(metricName: string) {
  return { SampledRequestsEnabled: true, CloudWatchMetricsEnabled: true, MetricName: metricName };
}

function regexMatch(pattern: string, fieldToMatch: object) {
  return {
    RegexMatchStatement: {
      RegexString: pattern,
      FieldToMatch: fieldToMatch,
      TextTransformations: [{ Priority: 0, Type: "NONE" }],
    },
  };
}

export function authWafRules(config: CognitoWafConfig, metricPrefix: string) {
  if (!Number.isInteger(config.rateLimit) || config.rateLimit < MIN_RATE_LIMIT) {
    throw new Error(`cognito.waf.rateLimit must be an integer of at least ${MIN_RATE_LIMIT}, got ${config.rateLimit}`);
  }
  return [
    {
      Name: "AuthRateLimit",
      Priority: 0,
      Action: { Block: {} },
      Statement: {
        RateBasedStatement: {
          Limit: config.rateLimit,
          EvaluationWindowSec: WINDOW_SECONDS,
          AggregateKeyType: "IP",
          ScopeDownStatement: {
            OrStatement: {
              Statements: [
                regexMatch(COUNTED_TARGET_PATTERN, { SingleHeader: { Name: "x-amz-target" } }),
                regexMatch(COUNTED_PATH_PATTERN, { UriPath: {} }),
              ],
            },
          },
        },
      },
      VisibilityConfig: visibility(`${metricPrefix}-auth-rate-limit`),
    },
    {
      Name: "IpReputation",
      Priority: 1,
      OverrideAction: { None: {} },
      Statement: {
        ManagedRuleGroupStatement: { VendorName: "AWS", Name: "AWSManagedRulesAmazonIpReputationList" },
      },
      VisibilityConfig: visibility(`${metricPrefix}-ip-reputation`),
    },
  ];
}
