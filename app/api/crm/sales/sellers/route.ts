// /api/crm/sales/sellers — GET: all sellers, POST: create, PATCH: update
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
  const ownedWhere = { listing_type: "sale", listing_id: { startsWith: "SL-" }, mls_id: null,
    ...(auth.role !== "BROKER" ? { agent_id: auth.userId } : {}) };
  const where = {
    OR: [{ roles: { has: "seller" } }, { enabled_workspaces: { has: "seller" } },
      { owned_listings: { some: ownedWhere } }],
    ...(auth.role !== "BROKER" ? { agent_id: auth.userId } : {}),
  };
  const sellers = await prisma.lead.findMany({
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
      activity_logs: { orderBy: { created_at: "desc" }, take: 1, select: { title: true, created_at: true } },
    },
  });
  const enriched = sellers.map(({ owned_listings, ...s }) => {
    const listing = owned_listings.find(x => ["Active", "ComingSoon", "ActiveUnderContract", "Pending"].includes(x.status)) ?? owned_listings[0];
    return {
      ...s,
      id: String(s.id),
      agent_id: s.agent_id ? String(s.agent_id) : null,
      listing_id: listing?.listing_id ?? null,
      listing_status: listing?.status ?? "No Listing",
      property_address: listing ? composeAddressDisplay(listing.address, listing.listing_id) : s.property_address,
      unit_number: listing ? null : s.unit_number,
      
      list_price: listing ? Number(listing.list_price) : null,
      dom: listing?.days_on_market ?? null,
      showings_count: owned_listings.reduce((n, x) => n + x._count.showings, 0),
      owned_listings: owned_listings.map(x => ({ listing_id: x.listing_id, status: x.status, list_price: Number(x.list_price) })),
      name: `${s.first_name} ${s.last_name}`.trim(),
    };
  });
  return NextResponse.json({ sellers: enriched });
}

export async function POST(req: NextRequest) {
  const auth = await requireAgentOrBroker(req);
  if (isAuthError(auth)) return auth;
  const writeCheck = assertWriteAllowed();
  if (writeCheck) return writeCheck;

  const [body, _parseErr] = await safeJson(req);
  if (_parseErr) return _parseErr;
  const { first_name, last_name, email, phone, property_address, unit_number, entity_name, entity_type, attorney_name, attorney_email, attorney_phone, attorney_firm, notes } = body;

  if (!first_name || !last_name || !email) {
    return NextResponse.json({ error: "first_name, last_name, email required" }, { status: 400 });
  }

  const seller = await prisma.lead.create({
    data: {
      first_name,
      last_name,
      email,
      phone: phone || "",
      roles: ["seller"],
      status: "new",
      pipeline_stage: "new",
      agent_id: auth.userId,
      source: "manual",
      property_address,
      unit_number,
      entity_name,
      entity_type,
      attorney_name,
      attorney_email,
      attorney_phone,
      attorney_firm,
      notes,
    },
  });

  await logAuditEvent("create_seller", "lead", String(seller.id), auth, { first_name, last_name });

  return NextResponse.json({
    seller: { ...seller, id: String(seller.id), name: `${seller.first_name} ${seller.last_name}`.trim() },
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

  // Verify ownership
  const existing = await prisma.lead.findFirst({
    where: { id: BigInt(id), ...(auth.role !== "BROKER" ? { agent_id: auth.userId } : {}) },
  });

  if (!existing) {
    return NextResponse.json({ error: "Seller not found" }, { status: 404 });
  }

  // Sanitize updates — only allow known fields
  const allowed = [
    "first_name", "last_name", "email", "phone", "status", "pipeline_stage",
    "property_address", "unit_number", "home_address", "entity_name", "entity_type",
    "attorney_name", "attorney_email", "attorney_phone", "attorney_firm",
    "notes", "next_follow_up", "last_contacted_at",
    "secondary_first_name", "secondary_last_name", "secondary_email", "secondary_phone", "secondary_relationship",
    "legal_ownership_name", "authorized_signatories",
    "home_prep_checklist", "building_mgmt_requirements", "disclosures", "documents_collected", "marketing_strategy",
  ];

  const data: Record<string, unknown> = {};
  for (const key of allowed) {
    if (key in updates) data[key] = updates[key];
  }

  const updated = await prisma.lead.update({
    where: { id: BigInt(id) },
    data,
  });

  await logAuditEvent("update_seller", "lead", String(updated.id), auth, { fields: Object.keys(data) });

  return NextResponse.json({
    seller: { ...updated, id: String(updated.id), name: `${updated.first_name} ${updated.last_name}`.trim() },
  });
}
