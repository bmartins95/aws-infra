// Aurora settings per stage. Kept free of SST/Pulumi globals so they can be
// unit-tested with `node --test stacks/aurora-spec.test.ts`.

export interface AuroraSpec {
  storageEncrypted: boolean;
  snapshotIdentifier?: string;
}

// Stages still on their original unencrypted cluster. A stage leaves this list in the
// same change that names its encrypted snapshot below, or it gets a new empty cluster.
const UNENCRYPTED_STAGES = new Set(["prod"]);

// Changing or removing a stage's snapshot replaces its cluster, so entries are permanent.
const RESTORED_FROM: Record<string, string> = {
  dev: "datum-dev-encrypted-2026-11-23",
};

export function auroraSpec(stage: string): AuroraSpec {
  return {
    storageEncrypted: !UNENCRYPTED_STAGES.has(stage),
    snapshotIdentifier: RESTORED_FROM[stage],
  };
}
