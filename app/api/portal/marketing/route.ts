// /api/portal/marketing — Marketing activity log for seller's listing
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireWorkspace, isAuthError } from "@/lib/auth";
import { canAccessOwnerListing } from "@/lib/portal/listing-ownership";
import { loadListingMarketingWork } from "@/lib/seller-report/load-report";

export async function GET(req: NextRequest) {
  // requireWorkspace (not requirePortalRole) so a workspace-only owner — enabled_workspaces:['seller']
  // while legacy portal_role is still 'buyer' (promotion flow) — is admitted; ownership is then
  // enforced by canAccessOwnerListing below. requirePortalRole reads only portal_role and would 403
  // these owners before the ownership check, leaving their dashboard details empty (Codex #458).
  const auth = await requireWorkspace(req, "seller", "landlord");
  if (isAuthError(auth)) return auth;

  const listingId = req.nextUrl.searchParams.get("listingId");
  if (!listingId) {
    return NextResponse.json({ error: "listingId required" }, { status: 400 });
  }

  const listing = await prisma.listing.findFirst({
    where: { listing_id: listingId },
    select: { id: true, listing_id: true, owner_client_id: true },
  });
  // Ownership enforcement (REBNY Art. III §2): the caller must OWN this listing to see its
  // marketing log. Deny non-owners with 404 (not 403) so existence is not leaked.
  if (!listing || !canAccessOwnerListing(auth, listing.owner_client_id)) {
    return NextResponse.json({ error: "Listing not found" }, { status: 404 });
  }

  const { activities, limited } = await loadListingMarketingWork(listing);
  // Preserve portal's activity shape. Do not return campaign identifiers,
  // raw audit metadata, recipient details, or staff-only retry instructions.
  return NextResponse.json({
    count: activities.length, limited,
    activities: activities.map(a => ({
      id: a.id, type: a.type, title: a.title,
      description: a.campaign_state === "outcome_unverified" && a.submitted === undefined ? "Submission outcome is not yet verified." : a.description,
      completed_at: a.completed_at, agent: a.agent,
    })),
  });
}
