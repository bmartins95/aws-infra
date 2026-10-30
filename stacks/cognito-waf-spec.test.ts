import { test } from "node:test";
import assert from "node:assert/strict";
import { authWafRules, COUNTED_PATH_PATTERN, COUNTED_TARGET_PATTERN } from "./cognito-waf-spec.ts";

const target = new RegExp(COUNTED_TARGET_PATTERN);
const path = new RegExp(COUNTED_PATH_PATTERN);

test("counts every sign-in, sign-up and reset call", () => {
  for (const op of [
    "InitiateAuth",
    "RespondToAuthChallenge",
    "SignUp",
    "ConfirmSignUp",
    "ResendConfirmationCode",
    "ForgotPassword",
    "ConfirmForgotPassword",
  ]) {
    assert.ok(target.test(`AWSCognitoIdentityProviderService.${op}`), op);
  }
});

test("never counts session renewals or signed-in calls", () => {
  for (const op of ["GetTokensFromRefreshToken", "GetUser", "RevokeToken", "InitiateAuthX", "GlobalSignOut"]) {
    assert.ok(!target.test(`AWSCognitoIdentityProviderService.${op}`), op);
  }
});

test("counts the hosted UI's password forms but not the OAuth redirects", () => {
  for (const p of ["/login", "/signup", "/forgotPassword", "/confirmForgotPassword"]) {
    assert.ok(path.test(p), p);
  }
  for (const p of ["/oauth2/authorize", "/oauth2/idpresponse", "/oauth2/token", "/logout", "/login/extra"]) {
    assert.ok(!path.test(p), p);
  }
});

test("blocks an IP over the limit within a 5-minute window, scoped to auth calls", () => {
  const [rate] = authWafRules({ rateLimit: 100 }, "datum-dev");
  assert.equal(rate.Name, "AuthRateLimit");
  assert.deepEqual(rate.Action, { Block: {} });
  const stmt = rate.Statement.RateBasedStatement;
  assert.ok(stmt);
  assert.equal(stmt.Limit, 100);
  assert.equal(stmt.EvaluationWindowSec, 300);
  assert.equal(stmt.AggregateKeyType, "IP");
  const [header, uri] = stmt.ScopeDownStatement.OrStatement.Statements;
  assert.deepEqual(header.RegexMatchStatement.FieldToMatch, { SingleHeader: { Name: "x-amz-target" } });
  assert.deepEqual(uri.RegexMatchStatement.FieldToMatch, { UriPath: {} });
});

test("adds the AWS IP-reputation list after the rate rule and names metrics after the stage", () => {
  const rules = authWafRules({ rateLimit: 100 }, "datum-prod");
  assert.deepEqual(rules.map(r => [r.Name, r.Priority]), [["AuthRateLimit", 0], ["IpReputation", 1]]);
  assert.deepEqual(rules[1].Statement.ManagedRuleGroupStatement, {
    VendorName: "AWS",
    Name: "AWSManagedRulesAmazonIpReputationList",
  });
  assert.deepEqual(rules.map(r => r.VisibilityConfig.MetricName), ["datum-prod-auth-rate-limit", "datum-prod-ip-reputation"]);
});

test("refuses a limit WAF would reject", () => {
  assert.throws(() => authWafRules({ rateLimit: 9 }, "datum-dev"), /at least 10/);
  assert.throws(() => authWafRules({ rateLimit: 50.5 }, "datum-dev"), /integer/);
});
