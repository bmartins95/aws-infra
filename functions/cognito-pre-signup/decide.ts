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
