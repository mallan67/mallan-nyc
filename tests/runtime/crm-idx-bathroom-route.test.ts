/// <reference types="jest" />
/**
 * Behavioral proof of the existing professional search route: use the real
 * CRM criteria, mapper and NextRequest/Response. The provider/DB are test
 * doubles only. No public search, live Cotality calls or production writes.
 */
import { NextRequest } from "next/server";
import { GET, SEARCH_SELECT_FIELDS } from "@/app/api/idx/search/route";
import { fetchFromTrestle } from "@/lib/idx/fetch";
import { POST as saveCma } from "@/app/api/crm/cma/route";
import { upsertBuildingFromSearchResult } from "@/lib/buildings/upsert";
import prisma from "@/lib/prisma";

jest.mock("@/lib/auth", () => ({
  requireAgentOrBroker: jest.fn(async () => ({ userId: 1n, userType: "agent", role: "AGENT", sessionId: "test-only" })),
  isAuthError: jest.fn(() => false),
  logAuditEvent: jest.fn(async () => undefined),
}));
jest.mock("@/lib/idx/auth", () => ({ hasCredentials: jest.fn(() => true) }));
jest.mock("@/lib/auth/readonly-guard", () => ({ assertWriteAllowed: jest.fn(() => null) }));
jest.mock("@/lib/idx/fetch", () => ({ fetchFromTrestle: jest.fn() }));
jest.mock("@/lib/idx/geography", () => ({
  ...jest.requireActual("@/lib/idx/geography"),
  getLiveGeography: jest.fn(async () => null),
}));
jest.mock("@/lib/idx/logger", () => ({ logFetchAttempt: () => ({ complete: jest.fn() }) }));
jest.mock("@/lib/buildings/upsert", () => ({ upsertBuildingFromSearchResult: jest.fn(async () => null) }));
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    agent: { findMany: jest.fn(async () => []) },
    cmaReport: { create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 1n, ...data })) },
  },
}));

const inputs = [
  { ListingKey: "a", BathroomsFull: 1, BathroomsHalf: 1, BathroomsTotalInteger: 2 },
  { ListingKey: "b", BathroomsFull: 1, BathroomsHalf: 0, BathroomsOneQuarter: 1, BathroomsTotalInteger: 2 },
  { ListingKey: "c", BathroomsFull: 1, BathroomsHalf: 0, BathroomsThreeQuarter: 1, BathroomsTotalInteger: 2 },
  { ListingKey: "d", BathroomsFull: 2, BathroomsHalf: 0, BathroomsTotalInteger: 2 },
  { ListingKey: "e", BathroomsFull: null, BathroomsHalf: null, BathroomsTotalInteger: 2 },
  { ListingKey: "f", BathroomsFull: 3, BathroomsHalf: 0, BathroomsTotalInteger: 3 },
];

let prevEnabled: string | undefined;
beforeEach(() => {
  prevEnabled = process.env.IDX_ENABLED;
  process.env.IDX_ENABLED = "true";
  jest.clearAllMocks();
});
afterEach(() => {
  if (prevEnabled === undefined) delete process.env.IDX_ENABLED;
  else process.env.IDX_ENABLED = prevEnabled;
});

function provider(type: "Residential" | "ResidentialLease", count = inputs.length) {
  // Intentionally return candidates in raw integer-room order; the real route
  // must evaluate fractional criteria and order the requested page itself.
  const rows: Record<string, unknown>[] = [...inputs].reverse().map((row) => ({
    ...row, ListingId: "T" + row.ListingKey, ListPrice: 1000, PropertyType: type, StandardStatus: "Active",
  }));
  (fetchFromTrestle as jest.Mock).mockImplementation(async (opts: { filter: string; select?: string[]; orderby?: string; top?: number; skip?: number }) => {
    const keys = opts.filter.match(/^ListingKey in \((.*)\)$/)?.[1];
    const chosen = keys ? rows.filter((row) => keys.includes("'" + row.ListingKey + "'")) : [...rows];
    if (opts.orderby?.startsWith("BathroomsTotalInteger")) {
      const dir = /desc/i.test(opts.orderby) ? -1 : 1;
      chosen.sort((a, b) => dir * (Number(a.BathroomsTotalInteger) - Number(b.BathroomsTotalInteger)));
    }
    // Honor select and provider page size, but intentionally return a superset
    // of the fractional range so the real local criterion must narrow it.
    const page = chosen.slice(opts.skip ?? 0, (opts.skip ?? 0) + (opts.top ?? chosen.length));
    const records = page.map((row) => opts.select
      ? Object.fromEntries(opts.select.filter((f) => Object.prototype.hasOwnProperty.call(row, f)).map((f) => [f, row[f]]))
      : row);
    return { records, odataCount: keys ? chosen.length : count };
  });
}

async function search(query: string) {
  const response = await GET(new NextRequest("http://localhost/api/idx/search?" + query));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("private");
  return response.json() as Promise<{ listings: Array<{ listingKey: string; baths: number }>; total: number; localScan: { complete: boolean }; localCriteria: string[] }>;
}

describe("CRM fractional bathroom range and ordering through the actual route", () => {
  it("resolves and paginates a sale range by the mapped fractional count, not integer rooms", async () => {
    provider("Residential");
    const result = await search("type=sale&minBaths=1.5&maxBaths=2&sort=BathroomsTotalInteger%20asc&limit=2");
    expect(result.total).toBe(3);
    expect(result.listings.map((l) => [l.listingKey, l.baths])).toEqual([["a", 1.5], ["c", 1.75]]);
    expect(result.localScan.complete).toBe(true);
    expect(result.localCriteria).toContain("bathrooms");
    expect(result.localCriteria).toContain("bathrooms sort");
    expect(SEARCH_SELECT_FIELDS).toContain("BathroomsPartial");
    expect((fetchFromTrestle as jest.Mock).mock.calls.some(([opts]) => opts.select?.includes("BathroomsPartial"))).toBe(true);
    const next = await search("type=sale&minBaths=1.5&maxBaths=2&sort=BathroomsTotalInteger%20asc&limit=2&skip=2");
    expect(next.listings.map((l) => l.listingKey)).toEqual(["d"]);
  });

  it("uses the same sorting and exact criteria for rental search", async () => {
    provider("ResidentialLease");
    const result = await search("type=rental&minBaths=1.25&maxBaths=1.75&sort=BathroomsTotalInteger%20desc&limit=5");
    expect(result.total).toBe(3);
    expect(result.listings.map((l) => [l.listingKey, l.baths])).toEqual([["c", 1.75], ["a", 1.5], ["b", 1.25]]);
  });

  it("does not present a bounded sort scan as complete when the provider has more matches", async () => {
    provider("Residential", 25_000);
    const result = await search("type=sale&sort=BathroomsTotalInteger%20asc&limit=3");
    expect(result.localScan.complete).toBe(false);
    expect(result.listings.map((l) => l.listingKey)).toEqual(["b", "a", "c"]);
  });
});

describe("CRM sale/rental query and saved CMA isolation", () => {
  // A calculated sale comparable requires an achieved price AND verified close date.
  // Manual selection still preserves undated evidence and the agent's own opinion (below).
  const closeDate = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
  const sale = { ListingKey: "sale-comp", ListingId: "S", StandardStatus: "Closed", PropertyType: "Residential", ListPrice: 800000, ClosePrice: 790000, CloseDate: closeDate, BuildingKeyNumeric: 7 };
  const rent = { ListingKey: "rent-comp", ListingId: "R", StandardStatus: "Closed", PropertyType: "ResidentialLease", ListPrice: 4100, ClosePrice: 4000, BuildingKeyNumeric: 8 };

  const cma = (listing_type: string, keys?: string[], opinion?: { list_price: number; sale_price_90: number; comments: string }) => saveCma(new NextRequest("http://localhost/api/crm/cma", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ property_address: "Test subject", listing_type, comp_listing_keys: keys, opinion }),
  }));

  it("rejects a provider response from the other side before a search result can be cached or written", async () => {
    (fetchFromTrestle as jest.Mock).mockResolvedValue({ records: [rent], odataCount: 1 });
    const response = await GET(new NextRequest("http://localhost/api/idx/search?type=sale&status=Closed&listingId=side-isolation-test&limit=1"));
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ code: "PROPERTY_TYPE_MISMATCH" });
    const filter = (fetchFromTrestle as jest.Mock).mock.calls[0][0].filter;
    expect(filter).toContain("PropertyType eq 'Residential'");
    expect(filter).not.toContain("ResidentialLease");
    expect(upsertBuildingFromSearchResult).not.toHaveBeenCalled();
  });

  it("persists the same canonical side as manual comparable selection and never mixes price units", async () => {
    for (const [side, record, canonical, price] of [
      ["sale", sale, "sale", 790000],
      ["rent", rent, "rental", 4000],
    ] as const) {
      (fetchFromTrestle as jest.Mock).mockResolvedValue({ records: [record], odataCount: 1 });
      const response = await cma(side, [record.ListingKey]);
      expect(response.status).toBe(201);
      const body = await response.json();
      expect(body.valuation.estimated).toBe(price);
      expect(body.comps[0].listing_key).toBe(record.ListingKey);
      if (side === "sale") expect(body.comps[0].close_date).toBe(closeDate);
      const filter = (fetchFromTrestle as jest.Mock).mock.calls.at(-1)![0].filter;
      expect(filter).toContain(`PropertyType eq '${record.PropertyType}'`);
      expect(filter).not.toContain(canonical === "sale" ? "ResidentialLease" : "PropertyType eq 'Residential'");
      expect(filter).toContain(`ListingKey in ('${record.ListingKey}')`);
      expect(prisma.cmaReport.create).toHaveBeenLastCalledWith(expect.objectContaining({
        data: expect.objectContaining({ subject_details: expect.objectContaining({ listing_type: canonical }) }),
      }));
    }
  });

  it("retains an undated sale comparable and the agent's reviewed opinion without inventing a calculated value", async () => {
    const opinion = { list_price: 810000, sale_price_90: 800000, comments: "Agent's reviewed opinion; Cotality close date is unreported." };
    (fetchFromTrestle as jest.Mock).mockResolvedValue({ records: [{ ...sale, CloseDate: null }], odataCount: 1 });
    const response = await cma("sale", [sale.ListingKey], opinion);
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.valuation).toBeNull();
    expect(body.comps).toHaveLength(1);
    expect(body.comps[0]).toMatchObject({
      listing_key: sale.ListingKey, status: "CLOSED", close_price: sale.ClosePrice, close_date: null,
      data_note: expect.stringContaining("Close date not reported by Cotality"),
    });
    expect(prisma.cmaReport.create).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        estimated_value: null, price_range_low: null, price_range_high: null,
        subject_details: expect.objectContaining({ listing_type: "sale", opinion }),
        comps: expect.arrayContaining([expect.objectContaining({ listing_key: sale.ListingKey, close_price: sale.ClosePrice })]),
      }),
    }));
  });

  it("refuses a mixed-side selection visibly rather than saving a different set of comparable keys", async () => {
    // A provider honoring the side filter can only return the sale key.
    (fetchFromTrestle as jest.Mock).mockResolvedValue({ records: [sale], odataCount: 1 });
    const response = await cma("sale", [sale.ListingKey, rent.ListingKey]);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "CRITERIA_UNAVAILABLE", error: expect.stringContaining("unavailable on the sale side") });
    expect(prisma.cmaReport.create).not.toHaveBeenCalled();
  });

  it("refuses a provider's wrong-side comparable and does not create a report", async () => {
    (fetchFromTrestle as jest.Mock).mockResolvedValue({ records: [sale], odataCount: 1 });
    const response = await cma("rental", [sale.ListingKey]);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "CRITERIA_UNAVAILABLE", error: expect.stringContaining("outside the requested sale/rental type") });
    expect(prisma.cmaReport.create).not.toHaveBeenCalled();
  });

  it("automatic rental comparables are searched and stored only as rentals", async () => {
    (fetchFromTrestle as jest.Mock).mockResolvedValue({ records: [rent], odataCount: 1 });
    const response = await cma("rental");
    expect(response.status).toBe(201);
    const filter = (fetchFromTrestle as jest.Mock).mock.calls[0][0].filter;
    expect(filter).toContain("PropertyType eq 'ResidentialLease'");
    expect(filter).toContain("StandardStatus eq 'Closed'");
    expect(filter).not.toContain("PropertyType eq 'Residential'");
    expect(prisma.cmaReport.create).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ subject_details: expect.objectContaining({ listing_type: "rental" }) }),
    }));
  });

  it("rejects an explicit ambiguous CMA side without looking up or saving a comparable", async () => {
    const response = await cma("all", [sale.ListingKey]);
    expect(response.status).toBe(422);
    expect(fetchFromTrestle).not.toHaveBeenCalled();
    expect(prisma.cmaReport.create).not.toHaveBeenCalled();
  });
});
