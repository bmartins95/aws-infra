import {
  AdminDeleteUserCommand,
  AdminDisableUserCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
  type UserType,
} from "@aws-sdk/client-cognito-identity-provider";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

const MATCHABLE_STATUSES = new Set(["CONFIRMED", "EXTERNAL_PROVIDER"]);

interface CognitoUserSummary {
  username: string;
  sub: string;
  createDate: Date;
  isNative: boolean;
}

interface DuplicateGroup {
  email: string;
  canonical: CognitoUserSummary;
  nonCanonical: CognitoUserSummary[];
}

function parseArgs(argv: string[]): { stage: string; dryRun: boolean } {
  const stageIndex = argv.indexOf("--stage");
  const stage = stageIndex !== -1 ? argv[stageIndex + 1] : undefined;
  if (!stage) {
    throw new Error("Usage: merge-duplicate-cognito-users.ts --stage <stage> [--dry-run]");
  }
  return { stage, dryRun: argv.includes("--dry-run") };
}

async function getPoolId(stage: string): Promise<string> {
  const ssm = new SSMClient({});
  const result = await ssm.send(
    new GetParameterCommand({ Name: `/crypto-assist/${stage}/CognitoUserPoolId` }),
  );
  if (!result.Parameter?.Value) {
    throw new Error(`SSM parameter /crypto-assist/${stage}/CognitoUserPoolId has no value`);
  }
  return result.Parameter.Value;
}

async function listMatchableUsers(client: CognitoIdentityProviderClient, poolId: string): Promise<UserType[]> {
  const users: UserType[] = [];
  let paginationToken: string | undefined;
  do {
    const result = await client.send(
      new ListUsersCommand({ UserPoolId: poolId, PaginationToken: paginationToken }),
    );
    users.push(...(result.Users ?? []));
    paginationToken = result.PaginationToken;
  } while (paginationToken);
  return users.filter((user) => user.UserStatus && MATCHABLE_STATUSES.has(user.UserStatus));
}

function toSummary(user: UserType): CognitoUserSummary {
  const sub = user.Attributes?.find((a) => a.Name === "sub")?.Value ?? "";
  return {
    username: user.Username!,
    sub,
    createDate: user.UserCreateDate!,
    isNative: !user.Username!.includes("_"),
  };
}

function groupDuplicates(users: UserType[]): DuplicateGroup[] {
  const byEmail = new Map<string, CognitoUserSummary[]>();
  for (const user of users) {
    const email = user.Attributes?.find((a) => a.Name === "email")?.Value?.toLowerCase();
    if (!email) continue;
    const summary = toSummary(user);
    const existing = byEmail.get(email) ?? [];
    existing.push(summary);
    byEmail.set(email, existing);
  }

  const groups: DuplicateGroup[] = [];
  for (const [email, members] of byEmail) {
    if (members.length < 2) continue;
    members.sort((a, b) => a.createDate.getTime() - b.createDate.getTime());
    const [canonical, ...nonCanonical] = members;
    groups.push({ email, canonical, nonCanonical });
  }
  return groups;
}

// AdminLinkProviderForUser only works BEFORE a federated identity's own shadow user is
// created (Cognito rejects it for already-signed-up SourceUsers with "Merging is not
// currently supported"). There is no supported Cognito API to retroactively merge two
// already-existing users. The only real fix: delete the non-canonical federated shadow
// user, then have that person sign in again via the same provider — a genuinely new
// sign-up this time, which the (already-deployed) Pre Sign-up Lambda links correctly.
// A non-canonical NATIVE duplicate (no known provider to re-authenticate through) can
// only be disabled, not resolved this way — flagged separately below.
async function processGroup(
  client: CognitoIdentityProviderClient,
  poolId: string,
  group: DuplicateGroup,
): Promise<void> {
  console.log(`\nGroup: ${group.email}`);
  console.log(`  canonical (oldest): ${group.canonical.username} (sub=${group.canonical.sub}, created=${group.canonical.createDate.toISOString()})`);
  for (const member of group.nonCanonical) {
    console.log(`  non-canonical: ${member.username} (sub=${member.sub}, created=${member.createDate.toISOString()}, native=${member.isNative})`);
  }
}

async function resolveGroup(
  client: CognitoIdentityProviderClient,
  poolId: string,
  group: DuplicateGroup,
): Promise<void> {
  for (const member of group.nonCanonical) {
    if (!member.isNative) {
      await client.send(new AdminDeleteUserCommand({ UserPoolId: poolId, Username: member.username }));
      console.log(`  deleted ${member.username} — sign in again via that provider to link it to ${group.canonical.username}`);
    } else {
      await client.send(new AdminDisableUserCommand({ UserPoolId: poolId, Username: member.username }));
      console.log(`  disabled ${member.username} (native duplicate — cannot be resolved by re-authentication; disabled only)`);
    }
  }
}

async function main(): Promise<void> {
  const { stage, dryRun } = parseArgs(process.argv.slice(2));
  const poolId = await getPoolId(stage);
  const client = new CognitoIdentityProviderClient({});

  const users = await listMatchableUsers(client, poolId);
  const groups = groupDuplicates(users);

  if (groups.length === 0) {
    console.log(`No duplicate accounts found in pool ${poolId}.`);
    return;
  }

  for (const group of groups) {
    await processGroup(client, poolId, group);
    if (!dryRun) {
      await resolveGroup(client, poolId, group);
    }
  }

  if (dryRun) {
    console.log("\nDry run only — no changes made. Manually confirm wallet data emptiness for each non-canonical account above before re-running without --dry-run.");
  } else {
    console.log("\nDone. For each deleted account above, ask that person to sign in again via the same provider to complete the link.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
