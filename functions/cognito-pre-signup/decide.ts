export type LinkingOutcome = "link" | "passthrough" | "fail";

export interface LinkingDecision {
  outcome: LinkingOutcome;
  targetUsername?: string;
  reason: string;
}

export interface DecideInput {
  emailVerified: boolean;
  matches: { username: string }[];
  lookupError: boolean;
}

export function decide(input: DecideInput): LinkingDecision {
  if (input.lookupError) {
    return { outcome: "fail", reason: "lookup-error" };
  }
  if (input.matches.length === 0) {
    return { outcome: "passthrough", reason: "no-match" };
  }
  if (input.matches.length > 1) {
    return { outcome: "fail", reason: "ambiguous-match" };
  }
  if (!input.emailVerified) {
    return { outcome: "passthrough", reason: "unverified-email" };
  }
  return { outcome: "link", targetUsername: input.matches[0].username, reason: "linked" };
}

export type NativeSignupOutcome = "reject" | "passthrough";

export interface NativeSignupDecision {
  outcome: NativeSignupOutcome;
  reason: string;
}

export interface NativeSignupMatch {
  emailVerified: boolean;
}

// AdminLinkProviderForUser can only attach an IdP identity that has never signed
// up before to an existing user — it cannot merge two already-persisted Cognito
// accounts. So unlike decide() above (federated sign-in -> link to existing
// account), a native sign-up can never be linked to an existing federated
// account; the only safe move is to reject it and point the user at the
// provider they already have, rather than silently creating a second,
// disconnected account with its own empty wallet.
export function decideNativeSignup(matches: NativeSignupMatch[]): NativeSignupDecision {
  if (matches.some((m) => m.emailVerified)) {
    return { outcome: "reject", reason: "linked-to-provider" };
  }
  return { outcome: "passthrough", reason: "no-verified-match" };
}
