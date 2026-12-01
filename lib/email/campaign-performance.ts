/** Historical "sent" means transport submission, NOT delivery. Each row is a recorded run, not a unique campaign or deduplicated recipient. */
type Completion = { id: bigint; entity_id: string; created_at: Date; changes: unknown };
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function campaignSubmissionReport(rows: readonly Completion[]) {
  return rows.flatMap(row => {
    if (!row.changes || typeof row.changes !== "object" || Array.isArray(row.changes)) return [];
    const c = row.changes as Record<string, unknown>;
    const { campaign_id, mode, sent, failed, skipped, deliverable } = c;
    const unknown = c.unknown === undefined ? 0 : c.unknown;
    if (typeof campaign_id !== "string" || !campaign_id || typeof mode !== "string" || !["live", "test", "dry_run"].includes(mode)) return [];
    if (!count(sent) || !count(failed) || !count(skipped) || !count(deliverable) || !count(unknown) || sent + failed + skipped + unknown !== deliverable) return [];
    if (mode === "dry_run" && sent !== 0) return [];
    return [{
      run_id: String(row.id),
      campaign_id,
      listing_id: row.entity_id,
      completed_at: row.created_at.toISOString(),
      mode,
      reviewed_recipients: deliverable,
      submitted: sent,
      failed,
      skipped,
      unknown,
      delivered: null,
      bounced: null,
      clicked: null,
      replied: null,
      inquiries: null,
    }];
  });
}
