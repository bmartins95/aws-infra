import { test } from "node:test";
import assert from "node:assert/strict";
import { auroraSpec } from "./aurora-spec.ts";

test("dev is restored from its snapshot, pauses, and keeps 1 day of backups", () => {
  assert.deepEqual(auroraSpec("dev"), {
    snapshotIdentifier: "datum-dev-pre-encryption-2026-11-23",
    minAcu: 0,
    backupRetentionPeriod: 1,
    deletionProtection: false,
  });
});

test("prod is restored from its snapshot, stays awake, and is protected", () => {
  assert.deepEqual(auroraSpec("prod"), {
    snapshotIdentifier: "datum-prod-pre-encryption-2026-11-23",
    minAcu: 0.5,
    backupRetentionPeriod: 7,
    deletionProtection: true,
  });
});

test("a new stage starts empty and pauses", () => {
  assert.deepEqual(auroraSpec("stg"), {
    snapshotIdentifier: undefined,
    minAcu: 0,
    backupRetentionPeriod: 1,
    deletionProtection: false,
  });
});
