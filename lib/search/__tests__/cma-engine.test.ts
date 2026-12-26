/**
 * CMA engine on live Cotality — pure parts: the comparable built from a mapped listing, the
 * automatic search parameters (which go through the Agent Search mapping layer) and the valuation.
 */
import { compFromListing, compSearchParams, estimateValue, cmaSearchSide, findComps, type CmaInput } from "@/lib/cma/engine";
import { buildCrmIdxQuery } from "@/lib/search/crm-idx-filter";
import { mapTrestleToCrmListing } from "@/lib/search/crm-idx-mapper";
import { inventoryFromPairs, getLiveGeography } from "@/lib/idx/geography";
import { fetchFromTrestle } from "@/lib/idx/fetch";

jest.mock("@/lib/idx/fetch", () => ({ fetchFromTrestle: jest.fn() }));
jest.mock("@/lib/idx/geography", () => ({
  ...jest.requireActual("@/lib/idx/geography"),
  getLiveGeography: jest.fn(),
}));
const fetchMock = fetchFromTrestle as jest.Mock;
const geographyMock = getLiveGeography as jest.Mock;

const subject: CmaInput = { property_address: "333 E 46TH STREET", unit: "2G", listing_type: "sale", property_type: "StockCooperative",
  neighborhood: "Turtle Bay", bedrooms: 1, bathrooms: 1, living_area: 700, floor: 2, months: 6 };

describe("compFromListing", () => {
  it("adjusts for actual fractional baths and never adjusts for an unknown historical fractional count", () => {
    const raw = { StandardStatus: "Closed", ListPrice: 700000, ClosePrice: 700000, BedroomsTotal: 1, BathroomsFull: 1, BathroomsHalf: 1, BathroomsTotalInteger: 2 };
    const exact = compFromListing(subject, mapTrestleToCrmListing(raw, 0), null, null, 1);
    expect(exact.bathrooms).toBe(1.5);
    expect(exact.adjustments.find((a) => a.field === "bathrooms")?.comp_value).toBe(1.5);
    const unknown = compFromListing(subject, mapTrestleToCrmListing({ ...raw, BathroomsFull: null, BathroomsHalf: null }, 0), null, null, 1);
    expect(unknown.bathrooms).toBeNull();
    expect(unknown.adjustments.some((a) => a.field === "bathrooms")).toBe(false);
  });
  it("uses the close price of a closed listing and adjusts to the subject", () => {
    const comp = compFromListing(subject, { wid: "123", lid: "RLS1", address: "333 E 46TH STREET", unit: "5C", neighborhood: "Turtle Bay", borough: "Manhattan",
      status: "CLOSED", price: 800000, closePrice: 750000, closedDate: "2026-08-01T00:00:00Z", beds: 2, baths: 1, bathroomsFractional: 1, intSqft: 900, floor: 5, dom: 40 }, null, null, 1);
    expect(comp.list_price).toBe(800000);
    expect(comp.close_price).toBe(750000);
    expect(comp.close_date).toBe("2026-08-01");
    expect(comp.price_per_sqft).toBe(833);
    // one bedroom more than the subject (−5%), 200 sqft more (−4%), three floors higher (−3%)
    expect(comp.adjustments.map((a) => a.field)).toEqual(["bedrooms", "living_area", "floor"]);
    expect(comp.adjusted_price).toBe(Math.round(750000 - 37500 - 30000 - 22500));
    expect(comp.similarity_score).toBe(50 + 10 + 10); // same baths, closed; beds differ; size 28% off
    expect(comp.days_on_market).toBe(40);
  });
  it("uses the list price for an on-market listing and nulls what Cotality did not give", () => {
    const comp = compFromListing(subject, { wid: "9", lid: "RLS9", status: "ACTIVE", price: 700000, closePrice: null, beds: 1, baths: 1, bathroomsFractional: 1, intSqft: null, floor: "" }, null, null, 1);
    expect(comp.list_price).toBe(700000);
    expect(comp.close_price).toBeNull();
    expect(comp.living_area).toBeNull();
    expect(comp.price_per_sqft).toBeNull();
    expect(comp.floor).toBeNull();
    expect(comp.adjustments).toEqual([]);
    expect(comp.similarity_score).toBe(75);
  });
});

describe("live subject evidence — no room-count inference", () => {
  const base = { ListingKey: "comp-1", PropertyType: "Residential", StandardStatus: "Closed", ClosePrice: 700000,
    ListPrice: 700000, BedroomsTotal: 1, BathroomsFull: 1, BathroomsHalf: 0, BathroomsTotalInteger: 1 };
  const listedSubject = { ...base, ListingKey: "subject-1", BathroomsFull: 1, BathroomsHalf: 1, BathroomsTotalInteger: 2 };
  const picked = { ...subject, bathrooms: 1.5, subject_listing_key: "subject-1", comp_listing_keys: ["comp-1"] };
  beforeEach(() => {
    fetchMock.mockReset();
    geographyMock.mockReset().mockResolvedValue(inventoryFromPairs([{ borough: "Manhattan", name: "Turtle Bay", sale: 10 }]));
  });
  it("verifies the exact subject in the same selected-key call and excludes it from comp pricing", async () => {
    fetchMock.mockResolvedValue({ records: [base, listedSubject] });
    const out = await findComps(picked);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0].filter).toContain("PropertyType eq 'Residential'");
    expect(fetchMock.mock.calls[0][0].filter).toContain("ListingKey in ('comp-1','subject-1')");
    expect(out.subject_bathrooms).toEqual({ fractional: 1.5, provider_value: 1.5, source: "cotality_live", reason: "verified" });
    expect(out.comps.map(c => c.listing_key)).toEqual(["comp-1"]);
    expect(out.comps[0].adjustments).toContainEqual(expect.objectContaining({ field: "bathrooms", subject_value: 1.5, comp_value: 1, adjustment_usd: 10500 }));
  });
  it.each([
    { record: listedSubject, entered: 2, reason: "input_differs" },
    { record: { ...listedSubject, BathroomsFull: null, BathroomsHalf: null }, entered: 2, reason: "components_unknown" },
    { record: null, entered: 1.5, reason: "not_returned" },
  ])("does not automatically price $reason and retains independently entered manual adjustments", async ({ record, entered, reason }) => {
    fetchMock.mockResolvedValue({ records: record ? [base, record] : [base] });
    const out = await findComps({ ...picked, bathrooms: entered, manual: { "comp-1": [{ label: "Verified renovation", amount: 2500 }] } });
    expect(out.subject_bathrooms).toMatchObject({ fractional: null, reason });
    expect(out.comps[0].adjustments.some(a => a.field === "bathrooms")).toBe(false);
    expect(out.comps[0].adjustments).toContainEqual(expect.objectContaining({ field: "manual:Verified renovation", adjustment_usd: 2500 }));
  });
  it("does not reward a same-looking integer when the subject is unverified", () => {
    const mapped = mapTrestleToCrmListing(base, 0);
    const unverified = compFromListing(subject, mapped);
    expect(unverified.adjustments.some(a => a.field === "bathrooms")).toBe(false);
    expect(compFromListing(subject, mapped, null, null, 1).similarity_score - unverified.similarity_score).toBe(10);
  });
  it("uses a separate exact-key read for automatic search with the same lease type, not sale pricing", async () => {
    const rentalComp = { ...base, PropertyType: "ResidentialLease", ClosePrice: 4000, ListPrice: 4000 };
    const rentalSubject = { ...listedSubject, PropertyType: "ResidentialLease" };
    fetchMock.mockResolvedValueOnce({ records: [rentalComp] }).mockResolvedValueOnce({ records: [rentalSubject] });
    const out = await findComps({ ...picked, listing_type: "rental", property_type: undefined, neighborhood: undefined, comp_listing_keys: undefined });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([args]) => args.filter.includes("PropertyType eq 'ResidentialLease'"))).toBe(true);
    expect(fetchMock.mock.calls[1][0].filter).toContain("ListingKey in ('subject-1')");
    expect(out.comps[0].adjustments).toContainEqual(expect.objectContaining({ field: "bathrooms", adjustment_usd: 60 }));
  });
  it("rejects cross-side and unrelated identities instead of pricing them", async () => {
    fetchMock.mockResolvedValueOnce({ records: [base, { ...listedSubject, PropertyType: "ResidentialLease" }] });
    await expect(findComps(picked)).rejects.toThrow(/sale\/rental type/);
    fetchMock.mockResolvedValueOnce({ records: [base, { ...listedSubject, ListingKey: "other" }] });
    await expect(findComps(picked)).rejects.toThrow(/outside the selected listing identities/);
  });
  it("does not make a subject query or infer an adjustment for a manually entered subject with no key", async () => {
    fetchMock.mockResolvedValue({ records: [base] });
    const out = await findComps({ ...picked, subject_listing_key: undefined });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(out.subject_bathrooms).toMatchObject({ fractional: null, reason: "no_subject_key" });
    expect(out.comps[0].adjustments.some(a => a.field === "bathrooms")).toBe(false);
  });
});

describe("compSearchParams through the Agent Search mapping layer", () => {
  const geo = inventoryFromPairs([{ borough: "Manhattan", name: "Turtle Bay", sale: 10 }, { borough: "Manhattan", name: "TURTLE BAY", sale: 1 }]);
  it("searches closed listings of the subject's side, neighborhood (every live spelling), ownership and bedrooms ±1 within the window", () => {
    const q = buildCrmIdxQuery(compSearchParams(subject, true), geo);
    expect(q.refused).toEqual([]);
    expect(q.filter).toContain("PropertyType eq 'Residential'");
    expect(q.filter).toContain("StandardStatus eq 'Closed'");
    expect(q.filter).toContain("(SubdivisionName eq 'Turtle Bay' or SubdivisionName eq 'TURTLE BAY')");
    expect(q.filter).toContain("CommonInterest eq 'StockCooperative'");
    expect(q.filter).toContain("BedroomsTotal ge 0");
    expect(q.filter).toContain("BedroomsTotal le 2");
    expect(q.filter).toMatch(/CloseDate ge \d{4}-\d{2}-\d{2}/);
  });
  it("refuses an ownership value Cotality does not carry instead of inventing a match", () => {
    const q = buildCrmIdxQuery(compSearchParams({ ...subject, property_type: "Condo" }, true), geo);
    expect(q.refused.map((r) => r.field)).toEqual(["CommonInterest"]);
    expect(buildCrmIdxQuery(compSearchParams({ ...subject, property_type: "Condo" }, false), geo).refused).toEqual([]);
  });
  it("includes on-market listings only when asked, and rentals search the lease side", () => {
    const p = compSearchParams({ ...subject, listing_type: "rental", include_active: true }, false);
    expect(p.get("type")).toBe("rental");
    expect(p.get("status")).toBe("Closed,Active,Pending");
    expect(compSearchParams({ ...subject, listing_type: "rent" }, false).get("type")).toBe("rental");
    expect(cmaSearchSide(undefined)).toBe("sale");
    expect(() => cmaSearchSide("building")).toThrow("CMA requires a sale or rental");
    expect(() => cmaSearchSide("typo")).toThrow("CMA requires a sale or rental");
  });
});

describe("estimateValue", () => {
  it("uses valid dated achieved sales for the calculated sale estimate while retaining other evidence", () => {
    const dated = compFromListing(subject, { wid: "SYNTH-VALID", status: "CLOSED", price: 900000, closePrice: 800000, closedDate: "2025-01-01" });
    const missing = compFromListing(subject, { wid: "SYNTH-MISSING", status: "CLOSED", price: 1400000, closePrice: 1300000 });
    const impossible = compFromListing(subject, { wid: "SYNTH-INVALID", status: "CLOSED", price: 1700000, closePrice: 1600000, closedDate: "2025-02-30" });
    const future = compFromListing(subject, { wid: "SYNTH-FUTURE", status: "CLOSED", price: 2100000, closePrice: 2000000, closedDate: "9999-01-01" });
    expect(estimateValue([dated, missing, impossible, future], "sale").estimated).toBe(800000);
    expect(estimateValue([missing, impossible, future], "sale")).toEqual({ estimated: 0, low: 0, high: 0 });
    expect(missing.close_price).toBe(1300000);
    expect(missing.data_note).toMatch(/close date not reported/i);
    expect(impossible.data_note).toMatch(/invalid close date/i);
    expect(future.data_note).toMatch(/future/i);
  });
  it("weights adjusted prices by similarity with a ±5% range", () => {
    const comps = [
      { status: "CLOSED", close_date: "2025-01-01", close_price: 1_000_000, adjusted_price: 1_000_000, similarity_score: 100 },
      { status: "CLOSED", close_date: "2025-02-01", close_price: 500_000, adjusted_price: 500_000, similarity_score: 50 },
      { status: "ACTIVE", close_price: null, adjusted_price: 20_000_000, similarity_score: 100 },
    ] as unknown as Parameters<typeof estimateValue>[0];
    const v = estimateValue(comps);
    expect(v.estimated).toBe(833333);
    expect(v.low).toBe(791667);
    expect(v.high).toBe(875000);
    expect(estimateValue([])).toEqual({ estimated: 0, low: 0, high: 0 });
  });
});

describe("sale and rental price evidence", () => {
  it("never capitalizes a rent into sale dollars or treats an unreported close as the asking price", () => {
    const rentalSubject = { ...subject, listing_type: "rental", monthly_cost: 4000 };
    const rates = { monthly_per_100: 24000, floor: 0, bedroom: 0, living_area: 0 };
    const closed = compFromListing(rentalSubject, { wid: "TEST-R1", status: "CLOSED", price: 4500, closePrice: 4200, totalMonthly: 4500 }, rates);
    const active = compFromListing(rentalSubject, { wid: "TEST-R2", status: "ACTIVE", price: 9000, closePrice: 8000, totalMonthly: 9000 }, rates);
    const unknown = compFromListing(rentalSubject, { wid: "TEST-R3", status: "CLOSED", price: 12000 }, rates);
    expect(closed).toMatchObject({ list_price: 4500, close_price: 4200, adjusted_price: 4200, monthly_cost: null, adjustments: [] });
    expect(active).toMatchObject({ list_price: 9000, close_price: null, adjusted_price: 9000, monthly_cost: null });
    expect(unknown).toMatchObject({ close_price: null, adjusted_price: 0 });
    expect(estimateValue([closed, active, unknown], "rental").estimated).toBe(4200);
    expect(closed.data_note).toMatch(/close date not reported/i);
    expect(estimateValue([active, unknown], "rental").estimated).toBe(0);
  });

  it("uses the subject building instead of an unrestricted citywide search when geography is absent", () => {
    const q = buildCrmIdxQuery(compSearchParams({ ...subject, neighborhood: undefined, borough: undefined }, true));
    expect(q.refused).toEqual([]);
    expect(q.filter).toContain("StreetNumber");
    expect(q.filter).toContain("333");
  });
});
