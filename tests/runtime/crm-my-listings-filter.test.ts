/// <reference types="jest" />
/**
 * CRM My Listings filter — Mallan's OWN listings only.
 *
 * 2026-05-27: CRM-created rows + every closed Trestle-synced row.
 * 2026-10-27: the closed-Trestle clause admitted 6,010 rows from every brokerage (Compass, Corcoran,
 * Elliman …) and none of Mallan's — "My Listings" showed other firms' closed deals. The set is now
 *   (1) CRM-created listings (mls_id null, SL-/RL- prefix), and
 *   (2) Mallan's RLS return copies: list-side office = Mallan (lib/listings/mallan-source-identity.ts).
 * Identity is the source field — never `agent_id`, never a free-text office name.
 */

import { readFileSync } from 'fs';
import * as path from 'path';

const ROUTE_PATH = path.resolve(__dirname, '../../app/api/crm/listings/route.ts');
const routeSource = readFileSync(ROUTE_PATH, 'utf-8');

describe('CRM My Listings filter', () => {
  test('GET query admits Mallan-created rows and Mallan RLS return copies only', () => {
    expect(routeSource).toMatch(/const mallanOwn[^=]*=\s*\[crmCreated,\s*crmCreatedRental,\s*mallanRlsCopy\]/);
    expect(routeSource).toMatch(/const where: Record<string, unknown> = \{ OR: mallanOwn \}/);
    expect(routeSource).toContain("import { MALLAN_LIST_OFFICE_MLS_IDS } from \"@/lib/listings/mallan-source-identity\"");
  });

  test('CRM-created filter checks mls_id: null + SL-/RL- prefix + excludes Withdrawn', () => {
    expect(routeSource).toMatch(/crmCreated\s*=.*mls_id:\s*null.*listing_id.*startsWith.*SL-.*status.*notIn.*CRM_HIDDEN/s);
    expect(routeSource).toMatch(/crmCreatedRental\s*=.*mls_id:\s*null.*listing_id.*startsWith.*RL-.*status.*notIn.*CRM_HIDDEN/s);
  });

  test('RLS-copy filter requires mls_id not null + list-side office = Mallan (source field, not agent_id, not an office name)', () => {
    expect(routeSource).toMatch(/mallanRlsCopy\s*=\s*\{[^}]*mls_id:\s*\{\s*not:\s*null\s*\}[^}]*list_office_mls_id:\s*\{\s*in:\s*\[\.\.\.MALLAN_LIST_OFFICE_MLS_IDS\]\s*\}/s);
    expect(routeSource).not.toMatch(/TRESTLE_CLOSED/);
    expect(routeSource).not.toMatch(/trestleClosed/);
    expect(routeSource).not.toMatch(/list_office_name:\s*\{\s*contains/);
  });

  test('an agent is scoped by assignment or REBNY member id, inside the Mallan-own set', () => {
    expect(routeSource).toMatch(/where\.AND = \[\{ OR: mallanOwn \}, \{ OR: mine \}\]/);
    expect(routeSource).toMatch(/list_agent_mls_id: me\.trestle_mls_id/);
    expect(routeSource).toMatch(/co_list_agent_mls_id: me\.trestle_mls_id/);
  });
});

/** Runtime identity and authorization proof: the predicate is built before count/pagination. */
const mockListingsFind = jest.fn();
const mockListingsCount = jest.fn();
const mockIdentityAgent = jest.fn();
const mockListingAuth = jest.fn();
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    listing: { findMany: (...args: unknown[]) => mockListingsFind(...args), count: (...args: unknown[]) => mockListingsCount(...args) },
    agent: { findUnique: (...args: unknown[]) => mockIdentityAgent(...args) },
  },
}));
jest.mock("@/lib/auth", () => ({
  requireAgentOrBroker: (...args: unknown[]) => mockListingAuth(...args),
  isAuthError: (value: unknown) => value instanceof Response,
}));
jest.mock("@/lib/media/db-media-composition", () => ({ composeDbPublicMedia: () => ({ media: [] }) }));
import { NextRequest } from "next/server";

describe("CRM My Listings exact return-copy identity", () => {
  beforeEach(() => {
    mockListingAuth.mockReset().mockResolvedValue({ userId: 42n, role: "BROKER", userType: "broker" });
    mockIdentityAgent.mockReset().mockResolvedValue({ trestle_mls_id: "TEST-MEMBER" });
    mockListingsFind.mockReset();
    mockListingsCount.mockReset().mockResolvedValue(2);
  });

  it("suppresses an exact linked RLS copy before count/pagination, retains unlinked history, and serializes the link", async () => {
    const local = { id: 1n, listing_id: "SL-TEST", agent_id: 42n, list_price: 800000, listing_type: "sale", media: [], listing_media: [] };
    const unrelated = { ...local, id: 2n, listing_id: "RLS12345679", mls_id: "RLS12345679" };
    mockListingsFind.mockImplementation(async (args: { select: Record<string, unknown> }) =>
      args.select.raw_data ? [
        { listing_id: "SL-TEST", raw_data: { saleRlsId: "rls12345678" } },
        { listing_id: "SL-OTHER", raw_data: { saleRlsId: "NOT-AN-RLS-ID" } },
      ] : [local, unrelated]);
    const { GET } = await import("@/app/api/crm/listings/route");
    const response = await GET(new NextRequest("https://mallan.nyc/api/crm/listings?type=sale&limit=2&offset=1"));
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(mockListingsFind).toHaveBeenCalledTimes(2);
    const query = mockListingsFind.mock.calls[1][0];
    expect(query).toMatchObject({ where: { listing_type: "sale", NOT: { listing_id: { in: ["RLS12345678"] } } }, take: 2, skip: 1 });
    expect(mockListingsCount).toHaveBeenCalledWith({ where: query.where });
    expect(result.listings.map((l: { listing_id: string; linked_rls_id: string | null }) => [l.listing_id, l.linked_rls_id])).toEqual([
      ["SL-TEST", "RLS12345678"], ["RLS12345679", null],
    ]);
    expect(result.total).toBe(2);
  });

  it("the agent's authorization applies to both the identity lookup and the paginated rows", async () => {
    mockListingAuth.mockResolvedValue({ userId: 42n, role: "AGENT", userType: "agent" });
    mockListingsFind.mockResolvedValue([]);
    mockListingsCount.mockResolvedValue(0);
    const { GET } = await import("@/app/api/crm/listings/route");
    const response = await GET(new NextRequest("https://mallan.nyc/api/crm/listings?type=sale"));
    expect(response.status).toBe(200);
    const scope = { OR: [{ agent_id: 42n }, { list_agent_mls_id: "TEST-MEMBER" }, { co_list_agent_mls_id: "TEST-MEMBER" }] };
    expect(mockListingsFind.mock.calls[0][0].where.AND[0].AND).toContainEqual(scope);
    expect(mockListingsFind.mock.calls[1][0].where.AND).toContainEqual(scope);
    expect(mockListingsCount.mock.calls[0][0].where.AND).toContainEqual(scope);
  });

  it("the rental-only request does not use the sale link namespace", async () => {
    mockListingsFind.mockResolvedValue([]);
    mockListingsCount.mockResolvedValue(0);
    const { GET } = await import("@/app/api/crm/listings/route");
    const response = await GET(new NextRequest("https://mallan.nyc/api/crm/listings?type=rent"));
    expect(response.status).toBe(200);
    expect(mockListingsFind).toHaveBeenCalledTimes(1);
    expect(mockListingsFind.mock.calls[0][0].where).toMatchObject({ listing_type: "rent" });
    expect(mockListingsFind.mock.calls[0][0].where.NOT).toBeUndefined();
  });
});
