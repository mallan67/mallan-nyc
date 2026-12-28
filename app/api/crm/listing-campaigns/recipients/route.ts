// One recipient-review endpoint for the listing campaign: canonical CRM clients,
// existing saved-search matches, or vetted imported audience. Read only.
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import { requireAgentOrBroker, isAuthError } from "@/lib/auth";
import { CAPABILITY_LISTING_SELECT, listingCapabilities } from "@/lib/auth/listing-capabilities";
import { parseRecipientFile, filterSuppressedRecipients, type CampaignRecipient } from "@/lib/email/recipient-list";
import { filterSuppressedEmails } from "@/lib/email/suppression";
import { criteriaToProjectionWhere, isPlainSearchCriteria, getUnsupportedProjectionCriteria } from "@/lib/search/criteria-to-prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const PAGE_SIZE = 100;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(req: NextRequest) {
  const auth = await requireAgentOrBroker(req);
  if (isAuthError(auth)) return auth;
  let body: Record<string, unknown> = {};
  let form: FormData | undefined;
  try {
    if (req.headers.get("content-type")?.includes("application/json")) body = await req.json();
    else form = await req.formData();
  } catch { return NextResponse.json({ error: "Invalid recipient request" }, { status: 400 }); }

  const listingId = String(form?.get("listing_id") || body.listing_id || "");
  if (!listingId) return NextResponse.json({ error: "Open the listing before reviewing recipients" }, { status: 400 });
  const listing = await prisma.listing.findUnique({
    where: { listing_id: listingId },
    select: { ...CAPABILITY_LISTING_SELECT, listing_type: true },
  });
  if (!listing || !listingCapabilities(auth, listing).mayManageMallanLocalListing) {
    return NextResponse.json({ error: "Recipient review requires an authorized Mallan listing" }, { status: 403 });
  }
  if (form) {
    const file = form.get("file");
    if (!(file instanceof File)) return NextResponse.json({ error: "No file provided" }, { status: 400 });
    if (file.size > MAX_UPLOAD_BYTES) return NextResponse.json({ error: "File too large (max 2MB)" }, { status: 413 });
    let parsed;
    try { parsed = await parseRecipientFile(Buffer.from(await file.arrayBuffer()), file.name || "list.csv"); }
    catch { return NextResponse.json({ error: "Could not parse CSV or XLSX" }, { status: 400 }); }
    const { kept, suppressed } = await filterSuppressedRecipients(parsed.recipients, filterSuppressedEmails);
    return NextResponse.json({ recipients: kept, source: "upload", counts: { ...parsed.counts,
      received: parsed.counts.total, suppressed: suppressed.length, deliverable: kept.length },
      invalidSamples: parsed.invalidSamples });
  }

  const source = body.source;
  if (source !== "crm" && source !== "saved_search") {
    return NextResponse.json({ error: "Choose CRM clients or saved-search matches" }, { status: 400 });
  }
  const offset = Math.max(0, Math.min(10000, Math.floor(Number(body.offset) || 0)));
  const audienceRoles = listing.listing_type === "rent" ? ["renter", "tenant"] : ["buyer"];
  const eligible: Prisma.LeadWhereInput = {
    consent_captured_at: { not: null }, last_unsubscribe_at: null,
    OR: [{ roles: { hasSome: audienceRoles } }, { enabled_workspaces: { hasSome: audienceRoles } }],
    ...(auth.role !== "BROKER" ? { agent_id: auth.userId } : {}),
  };
  const fields = { id: true, email: true, first_name: true, last_name: true } as const;
  type Client = Prisma.LeadGetPayload<{ select: typeof fields }>;
  let clients: Client[] = [], hasMore = false, unsupported = 0;
  if (source === "crm") {
    const found = await prisma.lead.findMany({ where: eligible, select: fields,
      orderBy: { id: "asc" }, skip: offset, take: PAGE_SIZE + 1 });
    hasMore = found.length > PAGE_SIZE;
    clients = found.slice(0, PAGE_SIZE);
  } else {
    // Same projection criteria used by Saved Search execution/alerts. Intersect
    // with the precise listing identity; never reimplement beds/price/location.
    const searches = await prisma.savedSearch.findMany({
      where: { alert_enabled: true, lead: { is: eligible }, ...(auth.role !== "BROKER" ? { agent_id: auth.userId } : {}) },
      select: { criteria: true, lead: { select: fields } },
      orderBy: { id: "asc" }, skip: offset, take: PAGE_SIZE + 1,
    });
    hasMore = searches.length > PAGE_SIZE;
    for (const search of searches.slice(0, PAGE_SIZE)) {
      if (!isPlainSearchCriteria(search.criteria) || getUnsupportedProjectionCriteria(search.criteria).length) { unsupported++; continue; }
      const matched = await prisma.listingSearchProjection.findFirst({
        where: { AND: [criteriaToProjectionWhere(search.criteria), { listing_id: listingId }] },
        select: { listing_id: true },
      });
      if (matched && search.lead) clients.push(search.lead);
    }
  }
  const byEmail = new Map<string, CampaignRecipient>();
  for (const c of clients) {
    const email = c.email.trim().toLowerCase();
    if (EMAIL_RE.test(email)) byEmail.set(email, { email,
      name: [c.first_name, c.last_name].filter(Boolean).join(" ") || email, clientId: String(c.id) });
  }
  const { kept, suppressed } = await filterSuppressedRecipients([...byEmail.values()], filterSuppressedEmails);
  return NextResponse.json({ recipients: kept, source, hasMore, offset, unsupported,
    counts: { received: clients.length, valid: byEmail.size, duplicate: clients.length - byEmail.size,
      invalid: 0, missing: 0, suppressed: suppressed.length, deliverable: kept.length },
  });
}
