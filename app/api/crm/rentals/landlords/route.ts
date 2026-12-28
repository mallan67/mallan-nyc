// /api/crm/rentals/landlords — GET: all landlords, POST: create, PATCH: update
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireAgentOrBroker, isAuthError, logAuditEvent } from "@/lib/auth";
import { assertWriteAllowed } from "@/lib/auth/readonly-guard";
import { safeJson } from "@/lib/api/safe-json";
import { composeAddressDisplay } from "@/lib/seller-report/load-report";

export async function GET(req: NextRequest) {
  const auth = await requireAgentOrBroker(req);
  if (isAuthError(auth)) return auth;

  // Ownership is a Listing relationship, not a Lead's buyer/renter-interest pointer.
  // Include an existing Party linked as an owner even if their legacy role has
  // not been promoted. This does NOT grant portal access.
  const ownedWhere = { listing_type: "rent", listing_id: { startsWith: "RL-" }, mls_id: null,
    ...(auth.role !== "BROKER" ? { agent_id: auth.userId } : {}) };
  const where = {
    OR: [{ roles: { has: "landlord" } }, { enabled_workspaces: { has: "landlord" } },
      { owned_listings: { some: ownedWhere } }],
    ...(auth.role !== "BROKER" ? { agent_id: auth.userId } : {}),
  };
  const landlords = await prisma.lead.findMany({
    where,
    orderBy: { updated_at: "desc" },
    take: 200,
    // The worklist needs contact and property summary fields, never auth credentials.
    select: {
      id: true, agent_id: true, first_name: true, last_name: true, email: true, phone: true,
      roles: true, pipeline_stage: true, status: true, property_address: true, unit_number: true,
      entity_name: true, entity_type: true, last_login_at: true,
      owned_listings: {
        where: ownedWhere,
        orderBy: { updated_at: "desc" },
        select: { listing_id: true, status: true, list_price: true, days_on_market: true, address: true,
          _count: { select: { showings: true } } },
      },
      
    },
  });
  const enriched = landlords.map(({ owned_listings, ...l }) => {
    const listing = owned_listings.find(x => ["Active", "ComingSoon", "ActiveUnderContract", "Pending"].includes(x.status)) ?? owned_listings[0];
    return {
      ...l,
      id: String(l.id),
      agent_id: l.agent_id ? String(l.agent_id) : null,
      listing_id: listing?.listing_id ?? null,
      listing_status: listing?.status ?? "No Listing",
      property_address: listing ? composeAddressDisplay(listing.address, listing.listing_id) : l.property_address,
      unit_number: listing ? null : l.unit_number,
      rent_per_month: listing ? Number(listing.list_price) : null,
      list_price: listing ? Number(listing.list_price) : null,
      dom: listing?.days_on_market ?? null,
      showings_count: owned_listings.reduce((n, x) => n + x._count.showings, 0),
      owned_listings: owned_listings.map(x => ({ listing_id: x.listing_id, status: x.status, list_price: Number(x.list_price) })),
      name: `${l.first_name} ${l.last_name}`.trim(),
    };
  });
  return NextResponse.json({ landlords: enriched });
}

export async function POST(req: NextRequest) {
  const auth = await requireAgentOrBroker(req);
  if (isAuthError(auth)) return auth;
  const writeCheck = assertWriteAllowed();
  if (writeCheck) return writeCheck;

  const [body, _parseErr] = await safeJson(req);
  if (_parseErr) return _parseErr;
  const { first_name, last_name, email, phone, property_address, unit_number, entity_name, entity_type, fee_structure, notes } = body;

  if (!first_name || !last_name || !email) {
    return NextResponse.json({ error: "first_name, last_name, email required" }, { status: 400 });
  }

  const landlord = await prisma.lead.create({
    data: {
      first_name,
      last_name,
      email,
      phone: phone || "",
      roles: ["landlord"],
      status: "new",
      pipeline_stage: "new",
      agent_id: auth.userId,
      source: "manual",
      property_address,
      unit_number,
      entity_name,
      entity_type,
      fee_structure,
      notes,
    },
  });

  await logAuditEvent("create_landlord", "lead", String(landlord.id), auth, { first_name, last_name });

  return NextResponse.json({
    landlord: { ...landlord, id: String(landlord.id), name: `${landlord.first_name} ${landlord.last_name}`.trim() },
  }, { status: 201 });
}

export async function PATCH(req: NextRequest) {
  const auth = await requireAgentOrBroker(req);
  if (isAuthError(auth)) return auth;
  const writeCheck = assertWriteAllowed();
  if (writeCheck) return writeCheck;

  const [body, _parseErr] = await safeJson(req);
  if (_parseErr) return _parseErr;
  const { id, ...updates } = body;

  if (!id) {
    return NextResponse.json({ error: "id required" }, { status: 400 });
  }

  const existing = await prisma.lead.findFirst({
    where: { id: BigInt(id), ...(auth.role !== "BROKER" ? { agent_id: auth.userId } : {}) },
  });

  if (!existing) {
    return NextResponse.json({ error: "Landlord not found" }, { status: 404 });
  }

  const allowed = [
    "first_name", "last_name", "email", "phone", "status", "pipeline_stage",
    "property_address", "unit_number", "home_address", "entity_name", "entity_type",
    "fee_structure", "vacancy_risk", "seller_potential", "seller_potential_reason",
    "property_disclosures", "lease_terms",
    "notes", "next_follow_up", "last_contacted_at", "relist_reminder_date",
    "secondary_first_name", "secondary_last_name", "secondary_email", "secondary_phone", "secondary_relationship",
    "legal_ownership_name", "authorized_signatories",
  ];

  const data: Record<string, unknown> = {};
  for (const key of allowed) {
    if (key in updates) data[key] = updates[key];
  }

  const updated = await prisma.lead.update({
    where: { id: BigInt(id) },
    data,
  });

  await logAuditEvent("update_landlord", "lead", String(updated.id), auth, { fields: Object.keys(data) });

  return NextResponse.json({
    landlord: { ...updated, id: String(updated.id), name: `${updated.first_name} ${updated.last_name}`.trim() },
  });
}
