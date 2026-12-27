import prisma from "@/lib/prisma";
import { serializeBigInts } from "@/lib/api/serialize";

const DEAL_INCLUDE = {
  agent: {
    select: { id: true, full_name: true, email: true },
  },
  // Only the factual payment fields already visible to this deal's authorized reader.
  commission_payments: {
    select: { id: true, payment_type: true, amount: true, status: true, date: true },
    orderBy: { id: "asc" },
  },
} as const;

/**
 * Find deals with ownership enforcement and pagination.
 * Broker sees all; agents see only their own.
 */
export async function findDeals(opts: {
  userId: bigint;
  role: string;
  status?: string | null;
  // A broker may narrow the same canonical list to a producer. An agent never widens it.
  agentId?: bigint;
  limit?: number;
  offset?: number;
}) {
  const { userId, role, status, agentId, limit = 50, offset = 0 } = opts;
  const where: Record<string, unknown> = {};

  if (role !== "BROKER") {
    where.agent_id = userId;
  } else if (agentId !== undefined) {
    where.agent_id = agentId;
  }
  if (status) where.status = status;

  const [deals, total] = await Promise.all([
    prisma.deal.findMany({
      where,
      orderBy: [{ updated_at: "desc" }, { id: "desc" }],
      take: Math.min(limit, 200),
      skip: offset,
      include: DEAL_INCLUDE,
    }),
    prisma.deal.count({ where }),
  ]);

  return {
    deals: deals.map(serializeBigInts),
    total,
    limit,
    offset,
  };
}

/**
 * Find a single deal by ID. Returns serialized deal or null.
 */
export async function findDealById(id: string) {
  if (!/^[1-9]\d{0,18}$/.test(id)) return null;
  const numericId = BigInt(id);
  if (numericId > 9223372036854775807n) return null;

  const deal = await prisma.deal.findUnique({
    where: { id: numericId },
    include: DEAL_INCLUDE,
  });

  return deal ? serializeBigInts(deal) : null;
}

/**
 * Create a deal. Returns serialized result.
 */
export async function createDeal(data: {
  agent_id: bigint;
  representation_code?: string | null;
  property_address?: string | null;
  price_usd?: number | null;
  commission_rate_percent?: number | null;
  split_percent?: number | null;
  agent_fee_usd?: number | null;
  company_fee_usd?: number | null;
  gross_commission_usd?: number | null;
  contract_signed?: Date | null;
  contract_closed?: Date | null;
  status?: "draft" | "submitted";
}) {
  const deal = await prisma.deal.create({
    data: {
      ...data,
      status: data.status ?? "submitted",
    },
  });
  return serializeBigInts(deal);
}

/**
 * Update a deal. Returns serialized result.
 */
export async function updateDeal(
  id: bigint,
  data: Record<string, unknown>,
  expectedStatus?: string
) {
  const updated = await prisma.deal.update({
    // Do not overwrite a request a broker approved after the caller loaded it.
    where: { id, ...(expectedStatus !== undefined ? { status: expectedStatus } : {}) },
    data,
  });
  return serializeBigInts(updated);
}
