// DMARC values for an app's `email:` YAML block. Kept free of SST/Pulumi globals so they can be unit-tested with
// `node --test stacks/email-spec.test.ts`.

export interface DmarcConfig {
  domain: string;
  dmarcReports?: string;
  receiveDmarcReports?: boolean;
}

// Quarantine since Datum's reports showed SES's DKIM and MAIL FROM SPF aligned (Item 40, 2026-11-23).
export function dmarcRecord(config: DmarcConfig): string {
  return config.dmarcReports ? `v=DMARC1; p=quarantine; rua=mailto:${config.dmarcReports}` : "v=DMARC1; p=quarantine";
}

// SES only receives for a verified identity, and the MX this stage creates is on its own domain.
export function dmarcInboxAddress(config: DmarcConfig): string | undefined {
  if (!config.receiveDmarcReports) return undefined;
  if (!config.dmarcReports?.endsWith(`@${config.domain}`)) {
    throw new Error(`email.receiveDmarcReports needs email.dmarcReports on ${config.domain}, got ${config.dmarcReports}`);
  }
  return config.dmarcReports;
}
