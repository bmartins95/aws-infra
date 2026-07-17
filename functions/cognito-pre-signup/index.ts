import {
  AdminLinkProviderForUserCommand,
  CognitoIdentityProviderClient,
  InvalidParameterException,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { decide, decideNativeSignup } from "./decide.js";

interface PreSignUpEvent {
  triggerSource: string;
  userPoolId: string;
  userName: string;
  request: {
    userAttributes: Record<string, string>;
  };
  response: {
    autoConfirmUser: boolean;
    autoVerifyEmail: boolean;
  };
}

const client = new CognitoIdentityProviderClient({});

const PROVIDER_NAMES: Record<string, string> = {
  google: "Google",
  facebook: "Facebook",
};

// A federated user's Cognito shadow record never reaches "CONFIRMED" — it stays
// "EXTERNAL_PROVIDER" indefinitely once that sign-in has succeeded at least once.
// Only these two statuses represent a genuine, already-usable existing account;
// UNCONFIRMED/RESET_REQUIRED/etc. are excluded so linking never targets an
// incomplete or compromised account.
const MATCHABLE_STATUSES = new Set(["CONFIRMED", "EXTERNAL_PROVIDER"]);

function parseFederatedUsername(userName: string): { providerName: string; subject: string } {
  const separatorIndex = userName.indexOf("_");
  const prefix = userName.slice(0, separatorIndex).toLowerCase();
  const subject = userName.slice(separatorIndex + 1);
  const providerName = PROVIDER_NAMES[prefix];
  if (!providerName) {
    throw new Error(`unrecognized federated username prefix: ${prefix}`);
  }
  return { providerName, subject };
}

function isEmailVerified(providerName: string, userAttributes: Record<string, string>): boolean {
  // Facebook's Graph API has no email-verification field; Facebook only ever grants the
  // `email` permission for addresses it has itself verified, so it is treated as verified
  // by policy rather than read from an attribute that doesn't exist.
  if (providerName === "Facebook") {
    return true;
  }
  return userAttributes.email_verified === "true";
}

interface ExistingUserMatch {
  username: string;
  emailVerified: boolean;
}

async function findMatchingUsers(userPoolId: string, email: string): Promise<ExistingUserMatch[]> {
  const result = await client.send(
    new ListUsersCommand({
      UserPoolId: userPoolId,
      Filter: `email = "${email}"`,
    }),
  );
  return (result.Users ?? [])
    .filter((user) => user.UserStatus && MATCHABLE_STATUSES.has(user.UserStatus))
    .map((user) => ({
      username: user.Username!,
      emailVerified: user.Attributes?.find((a) => a.Name === "email_verified")?.Value === "true",
    }));
}

export async function handler(event: PreSignUpEvent): Promise<PreSignUpEvent> {
  if (event.triggerSource === "PreSignUp_SignUp") {
    const email = event.request.userAttributes.email;
    let matches: ExistingUserMatch[];
    try {
      matches = await findMatchingUsers(event.userPoolId, email);
    } catch (err) {
      console.warn("cognito-pre-signup: ListUsers failed", { path: "PreSignUp_SignUp" });
      throw new Error("lookup-error");
    }

    const decision = decideNativeSignup(matches);
    if (decision.outcome === "reject") {
      console.warn("cognito-pre-signup: native sign-up rejected", { path: "PreSignUp_SignUp", reason: decision.reason });
      throw new Error(decision.reason);
    }
    return event;
  }

  if (event.triggerSource !== "PreSignUp_ExternalProvider") {
    return event;
  }

  const { providerName, subject } = parseFederatedUsername(event.userName);
  const email = event.request.userAttributes.email;
  const emailVerified = isEmailVerified(providerName, event.request.userAttributes);

  let matches: ExistingUserMatch[];
  try {
    matches = await findMatchingUsers(event.userPoolId, email);
  } catch (err) {
    console.warn("cognito-pre-signup: ListUsers failed", { path: "PreSignUp_ExternalProvider", provider: providerName });
    const decision = decide({ emailVerified, matches: [], lookupError: true });
    throw new Error(decision.reason);
  }

  const decision = decide({ emailVerified, matches, lookupError: false });

  if (decision.outcome === "fail") {
    console.warn("cognito-pre-signup: sign-up rejected", { path: "PreSignUp_ExternalProvider", provider: providerName, reason: decision.reason });
    throw new Error(decision.reason);
  }

  if (decision.outcome === "link" && decision.targetUsername) {
    try {
      await client.send(
        new AdminLinkProviderForUserCommand({
          UserPoolId: event.userPoolId,
          DestinationUser: {
            ProviderName: "Cognito",
            ProviderAttributeValue: decision.targetUsername,
          },
          SourceUser: {
            ProviderName: providerName,
            ProviderAttributeName: "Cognito_Subject",
            ProviderAttributeValue: subject,
          },
        }),
      );
    } catch (err) {
      // A retried sign-up (e.g. client retry after a network blip) re-invokes this trigger
      // for an identity already linked in a prior attempt — that must be a no-op, not a
      // second failure, so the retry is idempotent from the user's perspective.
      const alreadyLinked =
        err instanceof InvalidParameterException &&
        err.message.includes("already linked");
      if (!alreadyLinked) {
        console.warn("cognito-pre-signup: AdminLinkProviderForUser failed", { path: "PreSignUp_ExternalProvider", provider: providerName });
        throw new Error("link-error");
      }
    }
    event.response.autoConfirmUser = true;
    event.response.autoVerifyEmail = true;
  }

  return event;
}
