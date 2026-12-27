// /api/crm/listing-campaigns — POST
//
// Create an investor / 1031-exchange email campaign FROM a listing record inside
// the CRM. The listing is hydrated through the SAME public DTO the website uses
// (`dbListingToPublicDTO`), so the media is floor-plan-safe by construction
// (photo-first via the shared `listing-media-resolver`) and the address / price /
// canonical URL match what a recipient sees on the public page.
//
// Compliance posture (grounded in canonical code, not memory):
//   • Distribution gate — a Mallan CRM exclusive (listing_id `SL-`/`RL-`) is NOT
//     gated by `idx_display_yn` / `internet_entire_listing_display_yn`. Those are
//     RLS/IDX *redistribution* gates for third-party inventory; `dbListingToPublicDTO`
//     renders CRM exclusives without them (see db-to-public-dto.ts:311-315 +
//     `classifyDbListing`). The gates that DO apply to a Mallan exclusive are
//     Owner Opt-Out, Participant-Only, and Terminal-Status (§2.05). A third-party
//     IDX row gets the full fail-closed 6-gate check.
//   • Fair Housing — every agent-composed free-text field (subject, headline,
//     intro, bullets, location blurb) is scanned before render/send. HTTP 422 on
//     any violation, before any delivery or audit write.
//   • CAN-SPAM (commercial email) — the investor blast is commercial, so each
//     recipient goes through `sendEmail`'s fail-closed suppression + signed
//     one-click List-Unsubscribe header. TCPA/consent is NOT required for email.
//   • No live delivery ships enabled: `live` mode is refused unless the
//     CAMPAIGN_LIVE_SEND_ENABLED env flag is explicitly set (fail-closed staging,
//     same pattern as LISTING_EVENTS_ENABLED). `preview`/`dry_run` never deliver.
//
// This route never imports contacts and — with the env flag unset — never sends.

import { NextRequest, NextResponse } from "next/server";
import { createHash, randomUUID } from "crypto";
import { CAPABILITY_LISTING_SELECT, listingCapabilities, CAPABILITY_DENIED } from "@/lib/auth/listing-capabilities";
import { filterSuppressedEmails } from "@/lib/email/suppression";
import prisma from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import { requireAgentOrBroker, isAuthError } from "@/lib/auth";
import { assertWriteAllowed } from "@/lib/auth/readonly-guard";
import { scanRecordForFairHousing } from "@/lib/compliance/rls-enforcement";
// `affirmPermission`, `TERMINAL_STATUSES` and `normalizeStandardStatus` are no
// longer imported here: the distribution decision now lives entirely inside
// `evaluateCampaignDistributionGate`, so this route holds no gate logic of its own.
import { evaluateCampaignDistributionGate } from "@/lib/compliance/campaign-distribution-gate";
import { checkFeeDisclosure, isDisplayReadyStatus } from "@/lib/crm/fee-disclosure";
import { dbListingToPublicDTO, type DbListing } from "@/lib/idx/db-to-public-dto";
import { listingAttribution } from "@/lib/idx/public-attribution";
import { investorListingEmail, type InvestorListingEmailData } from "@/lib/email/templates";
import { computeInvestmentMetrics, parseMoney } from "@/lib/email/investment-metrics";
import { sendEmail } from "@/lib/email/sendgrid";
import { escapeHtml } from "@/lib/sanitize";
import {
  filterSuppressedRecipients,
  type CampaignRecipient,
} from "@/lib/email/recipient-list";
import type { SessionUser } from "@/lib/auth/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BASE_URL = process.env.NEXT_PUBLIC_BASE_URL || "https://mallan.nyc";
const MAX_CAMPAIGN_RECIPIENTS = Number(process.env.CAMPAIGN_MAX_RECIPIENTS || "250");
const THROTTLE_MS = Number(process.env.CAMPAIGN_THROTTLE_MS || "250");
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Vercel's existing API limit is 30s. Process at most ten SMTP attempts and
// stop between recipients after this budget, leaving time for outcome writes.
// One reviewed campaign remains one campaign; no new queue, schema or service.
const LIVE_BATCH_SIZE = 10;
const LIVE_SEND_WINDOW_MS = 18_000;
const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type CampaignMode = "preview" | "dry_run" | "test" | "live";
const MODES: CampaignMode[] = ["preview", "dry_run", "test", "live"];

// Public DTO fields plus the canonical capability and distribution gates.
const LISTING_SELECT = {
  id: true,
  ...CAPABILITY_LISTING_SELECT,
  mls_id: true,
  status: true,
  listing_type: true,
  property_type: true,
  property_sub_type: true,
  list_price: true,
  bedrooms_total: true,
  bathrooms_full: true,
  bathrooms_half: true,
  living_area: true,
  borough: true,
  neighborhood: true,
  address: true,
  features: true,
  media: true,
  list_agent_full_name: true,
  list_office_name: true,
  idx_display_yn: true,
  internet_entire_listing_display_yn: true,
  internet_address_display_yn: true,
  owner_opt_out: true,
  participant_only: true,
  listing_contract_date: true,
  modification_timestamp: true,
  created_at: true,
  updated_at: true,
  raw_data: true,
  listing_media: {
    where: { status: "active" },
    orderBy: [{ order: "asc" as const }, { id: "asc" as const }],
    select: {
      // MIXED-GALLERY COMPOSITION: resolveDbListingMedia treats an all-`crm:`
      // relational set as a SUPPLEMENT to the legacy Cotality feed JSON rather
      // than as the whole gallery. Without this column that case is
      // undetectable and one CRM upload hides the entire feed gallery.
      media_key: true,
      media_url_original: true,
      media_url_cached: true,
      media_type: true,
      media_category: true,
      media_classification: true,
      order: true,
      preferred_photo_yn: true,
      status: true,
    },
  },
  // All-status existence signal for the DTO's media authority (this select is
  // ACTIVE-only). Keeps "never imported" distinct from "all deleted" so a Mallan
  // exclusive's deleted photos are never resurrected from the legacy JSON — no
  // extra query / no N+1 (Codex review, 2026-07-16).
  _count: { select: { listing_media: true } },
} satisfies Prisma.ListingSelect;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Normalize + de-duplicate a recipient list server-side (never trust the client). */
function normalizeRecipients(raw: unknown): {
  clean: CampaignRecipient[];
  received: number;
  duplicate: number;
  invalid: number;
} {
  const arr = Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const clean: CampaignRecipient[] = [];
  let duplicate = 0;
  let invalid = 0;
  for (const r of arr) {
    const email = String((r as { email?: unknown })?.email ?? "").trim().toLowerCase();
    const name = String((r as { name?: unknown })?.name ?? "").trim();
    if (!EMAIL_RE.test(email)) { invalid++; continue; }
    if (seen.has(email)) { duplicate++; continue; }
    seen.add(email);
    const clientId = String((r as { clientId?: unknown })?.clientId ?? "");
    clean.push({ email, name: name || email.split("@")[0], ...(clientId ? { clientId } : {}) });
  }
  return { clean, received: arr.length, duplicate, invalid };
}

type CampaignDb = Pick<Prisma.TransactionClient, "auditEvent">;
type BatchProgress = { offset: number; sent: number; failed: number; skipped: number };
const EMPTY_PROGRESS: BatchProgress = { offset: 0, sent: 0, failed: 0, skipped: 0 };
const obj = (x: unknown): Record<string, unknown> => x && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : {};
const nonnegativeInt = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

function auditRow(db: CampaignDb, listingId: string, action: string, key: string, value: string) {
  return db.auditEvent.findFirst({
    where: { entity_type: "listing", entity_id: listingId, action, changes: { path: [key], equals: value } },
    select: { id: true, changes: true, user_id: true }, orderBy: { id: "desc" },
  });
}

/** Only a verified completed batch can advance the exact same reviewed run.
 * A started-but-unconfirmed chunk is never replayed (unknown SMTP outcomes).
 */
async function batchProgress(db: CampaignDb, listingId: string, runId: string, total: number): Promise<BatchProgress | null> {
  const [start, done] = await Promise.all([
    auditRow(db, listingId, "email:campaign_batch_started", "campaign_id", runId),
    auditRow(db, listingId, "email:campaign_batch_completed", "campaign_id", runId),
  ]);
  const a = obj(start?.changes), b = obj(done?.changes);
  if (!start || !done || typeof a.batch_id !== "string" || a.batch_id !== b.batch_id ||
      !nonnegativeInt(a.offset) || !nonnegativeInt(b.offset) || a.offset !== b.offset ||
      !nonnegativeInt(b.next_offset) || b.next_offset <= a.offset || b.next_offset > total ||
      !nonnegativeInt(b.sent) || !nonnegativeInt(b.failed) || !nonnegativeInt(b.skipped) ||
      b.sent + b.failed + b.skipped !== b.next_offset) return null;
  return { offset: b.next_offset, sent: b.sent, failed: b.failed, skipped: b.skipped };
}

type PendingLiveRun = { id: string | null; actor: string; changes: Record<string, unknown> };

// One unfinished run per listing. Historical completed hash-based runs remain
// closed; unknown starts fail closed, never create a second delivery authority.
async function pendingLiveRun(db: CampaignDb, listingId: string): Promise<PendingLiveRun | null> {
  const start = await auditRow(db, listingId, "email:campaign_started", "mode", "live");
  if (!start) return null;
  const c = obj(start.changes);
  const historicalId = typeof c.campaign_id === "string" ? c.campaign_id : null;
  if (historicalId && await auditRow(db, listingId, "email:campaign_completed", "campaign_id", historicalId)) return null;
  return { id: historicalId && RUN_ID_RE.test(historicalId) ? historicalId : null,
    actor: String(start.user_id ?? ""), changes: c };
}

async function progressForPending(db: CampaignDb, listingId: string, pending: PendingLiveRun, fingerprint: string, total: number) {
  if (!pending.id || pending.changes.content_fingerprint !== fingerprint || pending.changes.reviewed_count !== total) return null;
  return batchProgress(db, listingId, pending.id, total);
}

async function incompleteSameReview(db: CampaignDb, listingId: string, fingerprint: string, total: number) {
  const pending = await pendingLiveRun(db, listingId);
  if (!pending) return null;
  return { id: pending.id, progress: await progressForPending(db, listingId, pending, fingerprint, total) };
}

// Immutable evidence of the precise approved composition, not a separate
// contact/creative database. Only accepted compose keys are preserved. On
// recovery the current canonical listing + rule gates render it again and
// must match the original fingerprint before the next batch is allowed.
function composeSnapshot(body: Record<string, unknown>, subject: string, variant: string) {
  const snapshot: Record<string, string | number | string[]> = { subject, campaign_style: variant };
  for (const key of ["headline","intro","locationBlurb","purchaseStructure","maintenance","currentRent","leaseExpiration"]) {
    if (typeof body[key] === "string") snapshot[key] = body[key] as string;
  }
  if (Array.isArray(body.benefitBullets)) snapshot.benefitBullets = body.benefitBullets.map(String);
  const sqft = parseMoney(body.sqft);
  if (sqft !== null && sqft !== undefined) snapshot.sqft = sqft;
  return snapshot;
}

type RecoveryOffer = { id: string; source: "upload" | "crm" | "saved_search"; audience: CampaignRecipient[];
  compose: Record<string, unknown>; progress: BatchProgress };
async function recoveryOffer(db: CampaignDb, listingId: string, pending: PendingLiveRun | null, actor: string): Promise<RecoveryOffer | null> {
  if (!pending?.id || pending.actor !== actor) return null;
  const c = pending.changes, source = c.audience_source;
  if (source !== "upload" && source !== "crm" && source !== "saved_search") return null;
  const {clean, received, invalid, duplicate} = normalizeRecipients(c.reviewed_audience);
  const total = c.reviewed_count, compose = obj(c.reviewed_compose);
  if (!nonnegativeInt(total) || !total || total !== received || total !== clean.length ||
      invalid || duplicate || typeof compose.subject !== "string" || typeof compose.campaign_style !== "string") return null;
  const progress = await batchProgress(db, listingId, pending.id, total);
  if (!progress || progress.offset >= total) return null;
  return {id:pending.id,source,audience:clean,compose:composeSnapshot(compose,compose.subject,compose.campaign_style),progress};
}

export async function POST(req: NextRequest) {
  const requestStarted = Date.now();
  // Read-only guard first (blocks all writes when the site is in read-only mode).
  const writeBlock = assertWriteAllowed();
  if (writeBlock) return writeBlock;

  const auth = await requireAgentOrBroker(req);
  if (isAuthError(auth)) return auth;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const listing_id = typeof body.listing_id === "string" ? body.listing_id : "";
  const mode = (typeof body.mode === "string" ? body.mode : "preview") as CampaignMode;
  if (!listing_id) {
    return NextResponse.json({ error: "listing_id is required" }, { status: 400 });
  }
  if (!MODES.includes(mode)) {
    return NextResponse.json({ error: `mode must be one of ${MODES.join(", ")}` }, { status: 400 });
  }

  // ── Hydrate the listing through the public DTO ──────────────────────────────
  const row = await prisma.listing.findUnique({
    where: { listing_id },
    select: LISTING_SELECT,
  });
  if (!row) {
    return NextResponse.json({ error: "Listing not found" }, { status: 404 });
  }

  const caps = listingCapabilities(auth, row);
  // Public, compliant preview is not authority to perform a seller-side campaign.
  if ((caps.sourceClass === "mallan-local" || mode !== "preview") && !caps.mayManageMallanLocalListing) {
    return NextResponse.json(caps.mayViewHistory ? CAPABILITY_DENIED.SOURCE_OWNED : CAPABILITY_DENIED.ACCESS, { status: 403 });
  }

  // A reopened composer can recover the exact confirmed review even when a
  // recipient is no longer selectable. Never expose another sender\'s snapshot.
  const pendingPreview = mode === "preview" && caps.mayManageMallanLocalListing
    ? await pendingLiveRun(prisma, listing_id) : null;
  const offer = pendingPreview ? await recoveryOffer(prisma, listing_id, pendingPreview, String(auth.userId)) : null;
  const requestedResume = mode === "preview" && typeof body.resume_review_id === "string" ? body.resume_review_id : null;
  const recovering = requestedResume !== null;
  if (recovering) {
    if (!offer || offer.id !== requestedResume) {
      return NextResponse.json({ error: "No confirmed reviewed campaign is available for recovery by this sender." }, { status: 409 });
    }
    body = { ...offer.compose, listing_id, mode, audience_source: offer.source, recipients: offer.audience };
  }

  // Prisma returns BigInt PKs; the DTO wants a string id. The listing's attribution below comes from where the listing comes from (the listing id and rls_eligible), as does the DTO's own
  // provenance. The DTO is used for the address, price, media and URL.
  const dbListing = {
    ...row,
    // Association is authorization-only, never public listing provenance.
    agent_id: undefined,
    owner_client_id: undefined,
    id: String(row.id),
  } as unknown as DbListing;

  const dto = dbListingToPublicDTO(dbListing);
  // The stored listing side decides price units. Never let a compose request turn a rental into a sale.
  const rental = row.listing_type === "rent" || dto.listingType === "rent";
  const variant: NonNullable<InvestorListingEmailData["variant"]> = rental ? "rental" : body.campaign_style === "sale" ? "sale" : "investor";
  const attribution = listingAttribution({ listing_id: row.listing_id, rls_eligible: row.rls_eligible }, dto.listOfficeName);

  // ── Distribution gate ───────────────────────────────────────────────────────
  // Delegates to the canonical pure gate. This previously keyed the IDX
  // redistribution checks off an `SL-`/`RL-` listing-id PREFIX, so an
  // RLS-ELIGIBLE Mallan exclusive skipped BOTH `idx_display_yn` and
  // `internet_entire_listing_display_yn` before distribution. A prefix is
  // provenance, not permission — the same fault corrected for address
  // suppression in lib/idx/db-to-public-dto.ts. The boundary is `rls_eligible`,
  // which this route already selects (LISTING_SELECT).
  const { blocks: gateBlocks } = evaluateCampaignDistributionGate({
    listing_id,
    rls_eligible: row.rls_eligible,
    idx_display_yn: row.idx_display_yn,
    internet_entire_listing_display_yn: row.internet_entire_listing_display_yn,
    owner_opt_out: row.owner_opt_out,
    participant_only: row.participant_only,
    status: row.status,
  });
  if (gateBlocks.length > 0) {
    return NextResponse.json(
      {
        error: "This listing is not eligible for distribution per REBNY RLS rules.",
        gate_blocks: gateBlocks,
      },
      { status: 422 },
    );
  }

  // The existing publish gate, not a marketing-only status rule. A draft may
  // be prepared privately, but cannot become a live property advertisement.
  if ((mode === "live" || recovering) && !isDisplayReadyStatus(row.status)) {
    return NextResponse.json({ error: "Activate/publish this listing through its existing listing workspace before live marketing." }, { status: 422 });
  }

  // The published listing's canonical rental fee fields travel with every
  // rental advertisement, rather than being retyped in the campaign. Apply the
  // SAME fee rule as edit-save/status publication to saved and projected data.
  const rawFees = obj(row.raw_data), storedFees = obj(row.features);
  const displayFees = {
    AdditionalFeeYN: dto.additionalFeeYN === true ||
      [rawFees, storedFees].some(d => d.AdditionalFeeYN === true || d.AdditionalFeeYN === "true" ||
        (Number.isFinite(Number(d.AdditionalFee)) && Number(d.AdditionalFee) > 0)),
    AdditionalFee: dto.additionalFee,
    AdditionalFeeDescription: dto.additionalFeeDescription,
    MoveInCostsAmount: dto.moveInCostsAmount,
    MoveInCostsComments: dto.moveInCostsComments,
  };
  if (rental) {
    const feeCheck = [checkFeeDisclosure(rawFees), checkFeeDisclosure(storedFees), checkFeeDisclosure(displayFees)].find(c => !c.ok);
    if (feeCheck) {
      return NextResponse.json({ error: feeCheck.reason, code: "FARE_FEE_DISCLOSURE", field: "MoveInCostsAmount" }, { status: 422 });
    }
  }

  // ── Fair Housing scan on agent-composed free text ───────────────────────────
  const subject =
    typeof body.subject === "string" && body.subject.trim()
      ? body.subject.trim()
      : `${rental ? "Rental Listing" : variant === "sale" ? "Property for Sale" : "Investment Opportunity"} — ${dtoAddressLine(dto)}`;
  const fhRecord: Record<string, string | null | undefined> = { subject };
  for (const f of ["headline", "intro", "locationBlurb", "purchaseStructure"] as const) {
    if (typeof body[f] === "string") fhRecord[f] = body[f] as string;
  }
  if (Array.isArray(body.benefitBullets)) {
    fhRecord.benefitBullets = (body.benefitBullets as unknown[]).map(String).join(" | ");
  }
  const fhViolations = scanRecordForFairHousing(fhRecord);
  if (fhViolations.length > 0) {
    return NextResponse.json(
      {
        error: "This campaign was blocked by the Fair Housing scanner. Please revise the text.",
        fair_housing_violations: fhViolations.map((v) => ({ field: v.field, severity: v.severity })),
      },
      { status: 422 },
    );
  }

  // ── Compute investment metrics + resolve the floor plan ─────────────────────
  // The DTO media is photo-first via the shared resolver, so the hero is a Photo
  // and the FloorPlan is pulled out separately for its own section (never the hero).
  // Square footage: prefer the listing's value; allow a compose-form override so
  // it always shows even when the listing record is missing it.
  const sqft = parseMoney(body.sqft) ?? dto.livingArea ?? null;
  const metrics = variant === "investor" ? computeInvestmentMetrics({
    price: dto.listPrice || 0,
    monthlyRent: parseMoney(body.currentRent),
    monthlyMaintenance: parseMoney(body.maintenance),
    sqft,
  }) : null;
  const photoUrls = dto.media.filter((m) => m.mediaType === "Photo").map((m) => m.url);
  const floorPlanUrl = dto.media.find((m) => m.mediaType === "FloorPlan")?.url ?? null;

  // Sender identity is derived from the AUTHENTICATED agent — never from spoofable
  // body fields — so recipients always see the agent who actually sent it.
  const agent = await prisma.agent.findUnique({
    where: { id: auth.userId },
    select: { first_name: true, last_name: true, email: true, phone: true, title: true, role: true },
  });
  const agentName = (agent ? `${agent.first_name || ""} ${agent.last_name || ""}`.trim() : "") || "Mallan Real Estate Inc.";
  const agentTitle = agent?.title || (agent?.role === "BROKER" ? "Licensed Real Estate Broker" : "Licensed Real Estate Salesperson");
  const agentEmail = agent?.email || null;
  const agentPhone = agent?.phone || null;

  const emailData: InvestorListingEmailData = {
    variant,
    address: dtoAddressLine(dto),
    neighborhood: dto.address.neighborhood ?? null,
    // The listing's own attribution (UCBA Art. III §2(C)): the actual listing broker for a third-party listing, Mallan only for a listing Mallan authored. The agent below is the sender, not the listing broker.
    attributionText: attribution.attributionText,
    disclaimerRequired: attribution.disclaimerRequired,
    price: dto.listPrice ? `${dto.listPrice.toLocaleString()}${rental ? "/mo" : ""}` : rental ? "Rent upon request" : "Price upon request",
    beds: dto.bedroomsTotal ?? null,
    baths: dto.bathroomsFull ?? null,
    sqft,
    propertyType: dto.propertyType ?? null,
    maintenance: rental ? null : strOrNull(body.maintenance),
    rentalFeeDetails: rental ? rentalFeeDetails(dto) : undefined,
    currentRent: variant === "investor" ? strOrNull(body.currentRent) : null,
    leaseExpiration: variant === "investor" ? strOrNull(body.leaseExpiration) : null,
    // The template inserts the CTA URL RAW into an href, so escape it at the
    // boundary — photo/floor-plan/other fields are escaped inside the template.
    detailUrl: escapeHtml(dto.url.startsWith("http") ? dto.url : `${BASE_URL}${dto.url}`),
    primaryPhotoUrl: photoUrls[0] ?? null,
    floorPlanUrl,
    metrics,
    headline: strOrUndef(body.headline),
    intro: strOrUndef(body.intro),
    // Building-specific — only rendered when the compose step supplies it, so it
    // never carries over to another listing automatically.
    purchaseStructure: rental ? null : strOrNull(body.purchaseStructure),
    benefitBullets: Array.isArray(body.benefitBullets)
      ? (body.benefitBullets as unknown[]).map(String)
      : undefined,
    locationBlurb: strOrUndef(body.locationBlurb),
    logoUrl: `${BASE_URL}/images/mallan-logo.png`,
    equalHousingLogoUrl: `${BASE_URL}/images/equal-housing-logo.svg`,
    // Headshot only when we actually have one for this agent (no per-agent photo
    // system yet), so a different sender never shows the wrong person's face.
    agentPhotoUrl: agentEmail === "maya@mallan.nyc" ? `${BASE_URL}/images/maya-allan.jpg` : null,
    agentName,
    agentTitle,
    agentPhone,
    agentEmail,
    officeAddress: "400 East 90th Street, Suite 17C, New York, NY 10128",
  };
  const html = investorListingEmail(emailData);

  // ── Recipients: normalize + dedup + suppression filter (defense-in-depth) ────
  const { clean, received, duplicate, invalid } = normalizeRecipients(body.recipients);
  const offset = mode === "live" && body.batch_offset !== undefined ? body.batch_offset : 0;
  if (!nonnegativeInt(offset)) return NextResponse.json({ error: "Invalid campaign batch offset" }, { status: 400 });
  const continuing = mode === "live" && offset > 0;
  const unavailable = new Set<string>();
  if (clean.length && !caps.mayManageMallanLocalListing) return NextResponse.json(CAPABILITY_DENIED.SOURCE_OWNED, { status: 403 });
  const source = body.audience_source === "crm" || body.audience_source === "saved_search" ? body.audience_source : "upload";
  if (source !== "upload" && clean.length) {
    if (clean.some(r => !r.clientId || !/^[1-9]\d*$/.test(r.clientId))) {
      return NextResponse.json({ error: "Choose current CRM clients again" }, { status: 409 });
    }
    const roles = rental ? ["tenant", "renter"] : ["buyer"];
    const parties = await prisma.lead.findMany({
      where: { id: { in: clean.map(r => BigInt(r.clientId!)) }, consent_captured_at: { not: null },
        last_unsubscribe_at: null,
        OR: [{ roles: { hasSome: roles } }, { enabled_workspaces: { hasSome: roles } }],
        ...(auth.role !== "BROKER" ? { agent_id: auth.userId } : {}) },
      select: { id: true, email: true },
    });
    const emails = new Map(parties.map(c => [String(c.id), c.email.trim().toLowerCase()]));
    for (const r of clean) if (emails.get(r.clientId!) !== r.email) unavailable.add(r.email);
    if (unavailable.size && !continuing && !recovering) {
      return NextResponse.json({ error: "CRM audience has changed or consent is no longer valid. Select recipients again." }, { status: 409 });
    }
  }
  const { kept, suppressed } = await filterSuppressedRecipients(clean, filterSuppressedEmails);
  // A continuation receives the exact reviewed list, including entries that
  // became ineligible meanwhile; they are skipped, never replaced. A fresh
  // review excludes suppressed addresses before calculating its audience.
  const audience = (continuing || recovering ? clean : kept).slice().sort((a,b) => a.email.localeCompare(b.email));
  const allowed = new Set(kept.map(r => r.email));
  const fingerprint = createHash("sha256").update(JSON.stringify([
    String(auth.userId), listing_id, source, subject, html,
    audience.map(r => [r.email, r.clientId ?? ""]),
  ])).digest("hex");
  // Fresh reviews are legitimate separate runs even when the content is
  // identical. Bind this run identifier to its exact content/audience.
  const keyFor = (id: string) => createHash("sha256").update(JSON.stringify([id, fingerprint])).digest("hex");
  let reviewId = typeof body.review_id === "string" ? body.review_id : "";
  const counts = {
    received,
    valid: clean.length,
    duplicate,
    invalid,
    suppressed: suppressed.length,
    deliverable: kept.length,
  };

  // Preview is read-only. Offer continuation only for a confirmed previous
  // chunk with EXACT matching content and audience. Otherwise require review
  // of the unconfirmed run before repeating the same campaign.
  if (mode === "preview") {
    const priorProgress = pendingPreview && audience.length && pendingPreview.actor === String(auth.userId)
      ? await progressForPending(prisma, listing_id, pendingPreview, fingerprint, audience.length) : null;
    const resume = pendingPreview?.id && priorProgress && priorProgress.offset < audience.length ? priorProgress : null;
    if (recovering && (!resume || pendingPreview?.id !== requestedResume)) {
      return NextResponse.json({ error: "The listing, sender, or approved content changed. The previous run must be reconciled; do not resend it." }, { status: 409 });
    }
    const blocked = pendingPreview && !resume
      ? offer ? "A confirmed unfinished campaign exists. Resume its recorded review rather than starting over."
        : "An unfinished campaign is recorded for this listing. Check its unverified outcome before another send."
      : null;
    reviewId = resume && pendingPreview?.id ? pendingPreview.id : randomUUID();
    return NextResponse.json({
      mode,
      listing_id,
      subject,
      html,
      listing: { address: emailData.address, price: emailData.price, url: emailData.detailUrl, photoCount: photoUrls.length, listing_type: rental ? "rent" : "sale", campaign_style: variant },
      counts,
      review_id: reviewId,
      review_key: keyFor(reviewId),
      resume_offset: resume?.offset || 0,
      prior_result: resume ? { sent: resume.sent, failed: resume.failed, skipped: resume.skipped } : null,
      live_blocked_reason: blocked,
      review_recipients: caps.mayManageMallanLocalListing ? (recovering ? audience : kept) : [],
      audience_source: source,
      ...(recovering && offer ? { reviewed_compose: offer.compose } : {}),
      resume_offer: offer ? { review_id: offer.id, processed: offer.progress.offset, total: offer.audience.length } : null,
      max_recipients: MAX_CAMPAIGN_RECIPIENTS,
      live_enabled: process.env.CAMPAIGN_LIVE_SEND_ENABLED === "true" && caps.mayManageMallanLocalListing,
      test_address: caps.mayManageMallanLocalListing ? agentEmail : null,
    });
  }

  // From here we need recipients.
  if (audience.length === 0) {
    return NextResponse.json({ error: "No deliverable recipients after validation + suppression.", counts }, { status: 400 });
  }
  if (audience.length > MAX_CAMPAIGN_RECIPIENTS) {
    return NextResponse.json(
      { error: `Reviewed count ${audience.length} exceeds the cap of ${MAX_CAMPAIGN_RECIPIENTS}. Split the campaign.`, counts },
      { status: 400 },
    );
  }

  // Mode-specific pre-flight guards.
  let testAllowlist: readonly string[] | undefined;
  let sendRecipients = kept;
  let reservation: { previous: BatchProgress; batchId: string } | null = null;
  const dryRun = mode === "dry_run";
  if (mode === "test") {
    // A dedicated test to the authenticated sender, NOT a slice of the real
    // audience and not an arbitrary external address.
    if (!agentEmail || !EMAIL_RE.test(agentEmail)) {
      return NextResponse.json({ error: "No authenticated agent email for a test send" }, { status: 400 });
    }
    testAllowlist = [agentEmail.trim().toLowerCase()];
    sendRecipients = [{ email: testAllowlist[0], name: agentName }];
  }
  if (mode === "live") {
    // Fail-closed staging: live delivery is OFF unless explicitly enabled.
    if (process.env.CAMPAIGN_LIVE_SEND_ENABLED !== "true") {
      return NextResponse.json(
        { error: "Live campaign sending is disabled (CAMPAIGN_LIVE_SEND_ENABLED not set). Use dry_run/test.", counts },
        { status: 403 },
      );
    }
    // The reviewed count must match what we computed, or the list changed under
    // the operator — refuse rather than blast a different audience than approved.
    const confirmed = Number(body.confirmedCount);
    if (!RUN_ID_RE.test(reviewId) || !Number.isFinite(confirmed) || confirmed !== audience.length ||
        offset >= audience.length || body.review_key !== keyFor(reviewId)) {
      return NextResponse.json(
        { error: "The reviewed content or audience no longer matches — re-review before sending.", counts },
        { status: 409 },
      );
    }
  }

  // ── Orchestrate the send (per-recipient audit, campaign_id, throttle) ────────
  //
  // COMPLIANCE POSTURE — CAN-SPAM cold commercial outreach (Maya-approved 2026-07-14).
  // This investor campaign targets 1031/investor prospects sourced from PUBLIC
  // RECORDS (ACRIS) / the buyer scanner — there is no prior relationship, so prior
  // opt-in consent is NOT required for commercial EMAIL under CAN-SPAM (15 USC 7704;
  // consent_captured_at is a TCPA rule for calls/SMS, and the warm-lead consent gate
  // in /api/crm/email governs opted-in CRM leads — a DIFFERENT path). This path
  // instead enforces the CAN-SPAM requirements: fail-closed opt-out suppression per
  // recipient (via sendEmail), a signed one-click List-Unsubscribe, and the physical
  // postal address in the footer. Recipients that have unsubscribed are never sent.
  const campaign_id = mode === "live" ? reviewId : randomUUID();
  const ipAddress = req.headers.get("x-forwarded-for") ?? undefined;
  const sessionUser = { userId: auth.userId, userType: auth.userType } as SessionUser;

  const startData = {
    action: "email:campaign_started", entity_type: "listing", entity_id: listing_id,
    user_type: auth.userType, user_id: auth.userId,
    changes: { campaign_id, mode, subject, counts, audience_source: source,
      ...(mode === "live" ? { content_fingerprint: fingerprint, review_key: keyFor(reviewId),
        reviewed_count: audience.length, html_snapshot: html,
        // Persist explicit JSON-safe fields; the Party interface itself does not
        // implement Prisma's JSON index signature. Preserve the exact reviewed
        // order, name, email and optional canonical client association.
        reviewed_audience: audience.map(({ email, name, clientId }): Prisma.InputJsonObject => ({
          email, name, ...(clientId !== undefined ? { clientId } : {}),
        })),
        reviewed_compose: composeSnapshot(body, subject, variant) } : {}) } satisfies Prisma.InputJsonObject,
    ip_address: ipAddress ?? null,
  };
  if (mode === "live") {
    if (!Number.isFinite(THROTTLE_MS) || THROTTLE_MS < 0 || THROTTLE_MS >= LIVE_SEND_WINDOW_MS ||
        Date.now() - requestStarted >= LIVE_SEND_WINDOW_MS) {
      return NextResponse.json({ error: "No delivery started: request or configured pacing cannot fit the send window. Refresh and review." }, { status: 503 });
    }
    // Lock the listing briefly while reserving a chunk; no SMTP in a DB
    // transaction. Exact review/run identity is independent from content.
    // Concurrent same-run requests cannot reserve the same recipients twice.
    reservation = await prisma.$transaction(async tx => {
      const lock = "listing-campaign:" + listing_id;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lock}))`;
      const previous = await auditRow(tx, listing_id, "email:campaign_started", "campaign_id", campaign_id);
      let progress = EMPTY_PROGRESS;
      if (offset === 0) {
        if (previous || await incompleteSameReview(tx, listing_id, fingerprint, audience.length)) return null;
        await tx.auditEvent.create({ data: startData });
      } else {
        const c = obj(previous?.changes);
        if (!previous || c.content_fingerprint !== fingerprint || c.review_key !== keyFor(reviewId) ||
            c.reviewed_count !== audience.length ||
            await auditRow(tx, listing_id, "email:campaign_completed", "campaign_id", campaign_id)) return null;
        const saved = await batchProgress(tx, listing_id, campaign_id, audience.length);
        if (!saved || saved.offset !== offset) return null;
        progress = saved;
      }
      const batchId = randomUUID();
      await tx.auditEvent.create({ data: { ...startData, action: "email:campaign_batch_started",
        changes: { campaign_id, mode, batch_id: batchId, offset } as Prisma.InputJsonValue } });
      return { previous: progress, batchId };
    });
    if (!reservation) return NextResponse.json({ error: "This reviewed campaign or batch already started, completed, or has an unverified outcome. Review recorded activity; do not resend it.", campaign_id }, { status: 409 });
    sendRecipients = audience.slice(offset, offset + LIVE_BATCH_SIZE);
  } else await prisma.auditEvent.create({ data: startData });

  let sent = 0;
  let failed = 0;
  let skipped = 0;
  const results: { email: string; status: "sent" | "failed" | "skipped"; reason?: string }[] = [];

  for (const r of sendRecipients) {
    // Finish only recorded attempts. A single slow provider call can still
    // time out; its reserved chunk is then explicitly unverified, not retried.
    if (reservation && results.length > 0 && Date.now() - requestStarted >= LIVE_SEND_WINDOW_MS) break;
    const noLongerEligible = continuing && (unavailable.has(r.email) || !allowed.has(r.email));
    const result: Awaited<ReturnType<typeof sendEmail>> = noLongerEligible ? { success: false, _suppressed: true } :
      await sendEmail(r.email, subject, html, sessionUser, {
        channel: "listings",
        replyTo: agentEmail || undefined,
        dryRun,
        testAllowlist,
      });

    // The shared SMTP adapter deliberately sanitizes provider exceptions to
    // this generic text. It cannot prove non-acceptance (e.g. a lost response
    // after DATA). Leave the reserved batch unconfirmed, never mark it failed
    // and then allow an automatic retry or a new run over unknown recipients.
    if (reservation && !result.success && result.error === "SMTP send failed") {
      await prisma.auditEvent.create({ data: {
        action: "email:outcome_unverified", entity_type: "email", entity_id: r.email,
        user_type: auth.userType, user_id: auth.userId,
        changes: { campaign_id, listing_id, mode, reason: "provider_outcome_unverified" } as Prisma.InputJsonValue,
        ip_address: ipAddress ?? null,
      } });
      return NextResponse.json({ error: "Mail provider submission outcome is unverified. Delivery stopped; review the existing campaign before any further send.", campaign_id }, { status: 503 });
    }

    let status: "sent" | "failed" | "skipped";
    let reason: string | undefined;
    if (result._dryRun) { status = "skipped"; reason = "dry_run"; skipped++; }
    else if (result._skippedTestMode) { status = "skipped"; reason = "not_in_test_allowlist"; skipped++; }
    else if (result._suppressed) { status = "skipped"; reason = noLongerEligible && unavailable.has(r.email) ? "crm_audience_no_longer_eligible" : "unsubscribed"; skipped++; }
    else if (result.success && !result._devMode) { status = "sent"; sent++; }
    else { status = "failed"; reason = result._suppressionError ? "suppression_lookup_error" : (result.error || "send_failed"); failed++; }

    results.push({ email: r.email, status, reason });
    await prisma.auditEvent.create({
      data: {
        action: `email:${status}`,
        entity_type: "email",
        entity_id: r.email,
        user_type: auth.userType,
        user_id: auth.userId,
        changes: { campaign_id, listing_id, mode, reason: reason ?? null } as Prisma.InputJsonValue,
        ip_address: ipAddress ?? null,
      },
    });

    if (THROTTLE_MS > 0 && !dryRun) await sleep(THROTTLE_MS);
  }

  // Each completed chunk records the cumulative evidence, then the final
  // chunk atomically closes that ONE run. A retry after a lost response may
  // resume only the next confirmed offset (not the chunk just sent).
  let progress: { processed: number; total: number; next_offset: number; complete: boolean } | undefined;
  let totalSent = sent, totalFailed = failed, totalSkipped = skipped;
  if (reservation) {
    const next = offset + results.length;
    totalSent += reservation.previous.sent;
    totalFailed += reservation.previous.failed;
    totalSkipped += reservation.previous.skipped;
    const complete = next === audience.length;
    progress = { processed: next, total: audience.length, next_offset: next, complete };
    const changes = { campaign_id, mode, sent: totalSent, failed: totalFailed, skipped: totalSkipped,
      subject, audience_source: source, content_fingerprint: fingerprint };
    await prisma.$transaction(async tx => {
      await tx.auditEvent.create({ data: { ...startData, action: "email:campaign_batch_completed",
        changes: { ...changes, batch_id: reservation!.batchId, offset, next_offset: next,
          deliverable: next, reviewed_count: audience.length } as Prisma.InputJsonValue } });
      if (complete) await tx.auditEvent.create({ data: { ...startData, action: "email:campaign_completed",
        changes: { ...changes, deliverable: audience.length } as Prisma.InputJsonValue } });
    });
  } else {
    await prisma.auditEvent.create({ data: { ...startData, action: "email:campaign_completed",
      changes: { campaign_id, mode, sent, failed, skipped, deliverable: sendRecipients.length, subject, audience_source: source } as Prisma.InputJsonValue } });
  }

  return NextResponse.json({
    campaign_id, mode, listing_id, subject, counts,
    result: { sent: totalSent, failed: totalFailed, skipped: totalSkipped },
    recipients: results,
    ...(progress ? { progress } : {}),
  });
}

// ── helpers ──────────────────────────────────────────────────────────────────

// Format existing public DTO facts only; do not infer who pays or sum amounts.
function rentalFeeDetails(dto: ReturnType<typeof dbListingToPublicDTO>) {
  const details: { label: string; value: string }[] = [];
  const add = (label: string, value: unknown) => {
    if (typeof value === "string" && value.trim() && !details.some(d => d.value === value.trim())) details.push({label, value: value.trim()});
  };
  const dollars = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0
    ? new Intl.NumberFormat("en-US", {style:"currency",currency:"USD",maximumFractionDigits:2}).format(value) : null;
  add("Move-in costs", dto.moveInCosts);
  add("Recorded move-in fee amount", dollars(dto.moveInCostsAmount));
  add("Move-in fee details", dto.moveInCostsComments);
  add("Tenant pays", dto.tenantPays);
  add("Tenant fee details", dto.tenantPaysDescription);
  add("Ongoing fees", dto.ongoingFees);
  if (dto.additionalFee !== dto.moveInCostsAmount) add("Additional fee amount", dollars(dto.additionalFee));
  add("Additional fee details", dto.additionalFeeDescription);
  add("Fee frequency", dto.feeFrequency);
  return details;
}

function dtoAddressLine(dto: ReturnType<typeof dbListingToPublicDTO>): string {
  const a = dto.address;
  const street = [a.streetNumber, a.streetName].filter(Boolean).join(" ").trim();
  const withUnit = a.unitNumber ? `${street}, ${a.unitNumber}` : street;
  return withUnit || dto.mlsId || "Property";
}

function strOrUndef(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}
function strOrNull(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}
