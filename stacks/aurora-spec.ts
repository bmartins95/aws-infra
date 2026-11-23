// Aurora settings per stage. Kept free of SST/Pulumi globals so they can be
// unit-tested with `node --test stacks/aurora-spec.test.ts`.

export interface AuroraSpec {
  snapshotIdentifier?: string;
  minAcu: number;
  backupRetentionPeriod: number;
  deletionProtection: boolean;
}

// Changing or removing a stage's snapshot replaces its cluster, so entries are permanent.
const RESTORED_FROM: Record<string, string> = {
  dev: "datum-dev-pre-encryption-2026-11-23",
  prod: "datum-prod-pre-encryption-2026-11-23",
};

// Prod stays awake: resuming from 0 ACU made the first requests wait up to 25 s.
const PROD = { minAcu: 0.5, backupRetentionPeriod: 7, deletionProtection: true };
const OTHER = { minAcu: 0, backupRetentionPeriod: 1, deletionProtection: false };

export function auroraSpec(stage: string): AuroraSpec {
  return { snapshotIdentifier: RESTORED_FROM[stage], ...(stage === "prod" ? PROD : OTHER) };
}
