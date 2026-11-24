import { test } from "node:test";
import assert from "node:assert/strict";
import { dmarcInboxAddress, dmarcRecord } from "./email-spec.ts";

test("the DMARC record quarantines and names the report address", () => {
  assert.equal(
    dmarcRecord({ domain: "dev.datum.bumalabs.net", dmarcReports: "dmarc@datum.bumalabs.net" }),
    "v=DMARC1; p=quarantine; rua=mailto:dmarc@datum.bumalabs.net",
  );
});

test("the DMARC record has no rua without a report address", () => {
  assert.equal(dmarcRecord({ domain: "datum.bumalabs.net" }), "v=DMARC1; p=quarantine");
});

test("a stage that doesn't receive reports has no inbox", () => {
  assert.equal(dmarcInboxAddress({ domain: "dev.datum.bumalabs.net", dmarcReports: "dmarc@datum.bumalabs.net" }), undefined);
});

test("the inbox receives at the report address on the stage's own domain", () => {
  assert.equal(
    dmarcInboxAddress({ domain: "datum.bumalabs.net", dmarcReports: "dmarc@datum.bumalabs.net", receiveDmarcReports: true }),
    "dmarc@datum.bumalabs.net",
  );
});

test("the inbox refuses a report address on another domain", () => {
  assert.throws(
    () => dmarcInboxAddress({ domain: "datum.bumalabs.net", dmarcReports: "support@bumalabs.net", receiveDmarcReports: true }),
    /needs email.dmarcReports on datum.bumalabs.net/,
  );
});

test("the inbox refuses a missing report address", () => {
  assert.throws(() => dmarcInboxAddress({ domain: "datum.bumalabs.net", receiveDmarcReports: true }), /got undefined/);
});
