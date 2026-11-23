import { test } from "node:test";
import assert from "node:assert/strict";
import { auroraSpec } from "./aurora-spec.ts";

test("dev is encrypted, restored from its encrypted snapshot", () => {
  assert.deepEqual(auroraSpec("dev"), {
    storageEncrypted: true,
    snapshotIdentifier: "datum-dev-encrypted-2026-11-23",
  });
});

test("prod stays on its unencrypted cluster until its own swap", () => {
  assert.deepEqual(auroraSpec("prod"), { storageEncrypted: false, snapshotIdentifier: undefined });
});

test("a new stage is created encrypted and empty", () => {
  assert.deepEqual(auroraSpec("stg"), { storageEncrypted: true, snapshotIdentifier: undefined });
});
