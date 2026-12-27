import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { requireWorkspace, isAuthError } from '@/lib/auth';

export const dynamic = 'force-dynamic';

// Owner-only listing dashboard. The legacy active-listing pointers describe
// buyer/renter interests and are never proof of ownership.
export async function GET(request: NextRequest) {
  const auth = await requireWorkspace(request, "landlord");
  if (isAuthError(auth)) return auth;
  if (auth.userType !== "lead") return NextResponse.json({ error: "Owner account required" }, { status: 403 });
  const requested = request.nextUrl.searchParams.get("listingId");
  const listing = await prisma.listing.findFirst({
    where: { owner_client_id: auth.userId, listing_type: "rent", ...(requested ? { listing_id: requested } : {}) },
    select: { id: true, listing_id: true, status: true, list_price: true, days_on_market: true, neighborhood: true, address: true },
    orderBy: { updated_at: "desc" },
  });
  if (!listing) return requested
    ? NextResponse.json({ error: "Listing not found" }, { status: 404 })
    : NextResponse.json({ listing: null, stats: null, activity: [] });

  const [showingsCount, offersCount, inquiriesCount, activity] = await Promise.all([
    prisma.showing.count({ where: { listing_id: listing.id, status: { not: "cancelled" } } }),
    // Same submitted-offer action source as the existing owner portal.
    prisma.clientListingAction.count({ where: { listing_id: listing.id, action: "offer" } }),
    prisma.inquiry.count({ where: { listing_id: listing.listing_id } }),
    prisma.portalEvent.findMany({
      where: { lead_id: auth.userId, listing_id: listing.listing_id, workspace: "landlord" },
      orderBy: { created_at: "desc" }, take: 10,
    }),
  ]);
  const { id, ...display } = listing;
  return NextResponse.json({
    listing: { ...display, list_price: Number(listing.list_price) },
    stats: { showingsCount, offersCount, inquiriesCount, daysOnMarket: listing.days_on_market },
    activity: activity.map(a => ({ ...a, id: String(a.id), lead_id: String(a.lead_id) })),
  });
}
