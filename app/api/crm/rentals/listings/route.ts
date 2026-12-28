// /api/crm/rentals/listings — GET: all rental listings with performance
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireAgentOrBroker, isAuthError } from "@/lib/auth";

export async function GET(req: NextRequest) {
  const auth = await requireAgentOrBroker(req);
  if (isAuthError(auth)) return auth;

  const where: Record<string, unknown> = {
    listing_type: "rent",
    listing_id: { startsWith: "RL-" },
    mls_id: null,
  };

  if (auth.role !== "BROKER") {
    where.agent_id = auth.userId;
  }

  const listings = await prisma.listing.findMany({
    where,
    orderBy: { updated_at: "desc" },
    take: 200,
    include: {
      owner_client: { select: { id: true, agent_id: true, first_name: true, last_name: true } },
      _count: {
        select: {
          showings: true,
        },
      },
    },
  });

  const enriched = listings.map(({ owner_client, ...l }) => {
    const owner = owner_client && (auth.role === "BROKER" || owner_client.agent_id === auth.userId) ? owner_client : null;
    const addr = typeof l.address === "object" && l.address !== null
      ? (l.address as Record<string, string>).UnparsedAddress || (l.address as Record<string, string>).full || ""
      : String(l.address || "");

    return {
      ...l,
      id: String(l.id),
      listing_id: l.listing_id,
      agent_id: l.agent_id ? String(l.agent_id) : null,
      address: addr,
      showings_count: l._count?.showings || 0,
      applications_count: null, // No application record source; never present a fabricated zero.
      landlord_name: owner ? `${owner.first_name} ${owner.last_name}`.trim() : "",
      owner_client_id: l.owner_client_id?.toString() ?? null,
    };
  });

  return NextResponse.json({ listings: enriched });
}
