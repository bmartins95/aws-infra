import { test } from "node:test";
import assert from "node:assert/strict";
import { decide } from "./decide.ts";

test("no matching user passes through as a new standalone sign-up", () => {
  const result = decide({ emailVerified: true, matches: [], lookupError: false });
  assert.equal(result.outcome, "passthrough");
  assert.equal(result.reason, "no-match");
});

test("exactly one verified match links to the existing user", () => {
  const result = decide({
    emailVerified: true,
    matches: [{ username: "google_123" }],
    lookupError: false,
  });
  assert.equal(result.outcome, "link");
  assert.equal(result.targetUsername, "google_123");
  assert.equal(result.reason, "linked");
});

test("a match exists but the email is not verified passes through, never links", () => {
  const result = decide({
    emailVerified: false,
    matches: [{ username: "google_123" }],
    lookupError: false,
  });
  assert.equal(result.outcome, "passthrough");
  assert.equal(result.reason, "unverified-email");
});

test("more than one matching user fails closed, never guesses", () => {
  const result = decide({
    emailVerified: true,
    matches: [{ username: "cognito_native" }, { username: "facebook_456" }],
    lookupError: false,
  });
  assert.equal(result.outcome, "fail");
  assert.equal(result.reason, "ambiguous-match");
});

test("a lookup error fails closed rather than falling back to a new account", () => {
  const result = decide({ emailVerified: true, matches: [], lookupError: true });
  assert.equal(result.outcome, "fail");
  assert.equal(result.reason, "lookup-error");
});
