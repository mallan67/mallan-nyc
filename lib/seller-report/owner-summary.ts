// Owner-safe projection of the EXISTING SellerReport. This is a formatting
// boundary, not another aggregation, contact, reporting or campaign system.
import { createHash } from "crypto";
import type { SellerReport } from "./build-report";

export type ReportRecipient = { id: string; name: string; email: string };
const date = (s: string) => new Date(s).toLocaleDateString("en-US", { timeZone: "America/New_York", year: "numeric", month: "short", day: "numeric" });
const money = (n: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n);

export function ownerReportPreview(report: SellerReport, owner: ReportRecipient | null, actorId: string) {
  const l = report.listing;
  const subject = `Listing progress report — ${l.address_display}`.replace(/[\r\n]+/g, " ");
  const lines = [
    "MALLAN REAL ESTATE INC. — LISTING PROGRESS REPORT",
    l.address_display,
    `Prepared ${date(report.generated_at)} · ${l.listing_type === "rent" ? "Rental" : "Sale"} · ${l.listing_id}`,
    `Status: ${l.status} | Asking price: ${money(l.list_price)}${l.listing_type === "rent" ? "/month" : ""}`,
    `Recorded days on market: ${l.days_on_market}`,
    "",
    "Marketing work",
  ];
  const work = report.marketing_work || [];
  if (!work.length) lines.push("No marketing work has been recorded for this listing.");
  for (const a of work) {
    // Existing portal-visible activity title (not internal notes or buyer data).
    // For a campaign, use only the safe aggregate submission evidence.
    const detail = a.campaign_state === "outcome_unverified"
      ? (a.submitted !== undefined && a.failed !== undefined && a.skipped !== undefined ? a.description || "Submission outcome not verified." : "Submission outcome not verified.")
      : a.campaign_state === "completed" ? a.description || "" : "";
    lines.push(`• ${date(a.completed_at)} — ${a.title}${detail ? ": " + detail : ""}`);
  }
  if (report.marketing_work_limited) lines.push("Recent activity only; older activity may exist.");
  lines.push("", "Recorded buyer / tenant activity",
    `Inquiries recorded: ${report.inquiries.total} (${report.inquiries.last_30_days} in the past 30 days).`,
    `Showings completed: ${report.engagement.showings.completed}; requested or confirmed: ${report.engagement.showings.upcoming_or_requested}.`);
  if (report.presented_offer_count !== undefined) lines.push(`Offers recorded as presented to the owner: ${report.presented_offer_count}.`);
  lines.push(`Tracked Mallan listing views: ${report.exposure.total_views} (not all public or third-party views).`,
    "",
    "Email submissions are not proof of delivery, opens, clicks, or inquiries. External portal exposure and campaign-attributed engagement are not verified by this report.",
    "Please contact your Mallan representative to discuss feedback, pricing or next steps.");
  const body = lines.join("\n");
  const as_of = report.generated_at;
  const review_key = owner ? createHash("sha256").update(JSON.stringify([
    actorId, l.listing_id, owner.id, owner.email.toLowerCase(), as_of, subject, body,
  ])).digest("hex") : null;
  return { recipient: owner, listing_id: l.listing_id, as_of, subject, body, review_key };
}
