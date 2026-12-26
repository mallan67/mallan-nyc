import { generateMarketReport } from "@/lib/market-report/generator";
import { fetchFromTrestle } from "@/lib/idx/fetch";
import { getLiveGeography, inventoryFromPairs } from "@/lib/idx/geography";
import { createHash } from "node:crypto";

jest.mock("@/lib/idx/fetch", () => ({ fetchFromTrestle: jest.fn() }));
jest.mock("@/lib/idx/geography", () => ({
  ...jest.requireActual("@/lib/idx/geography"),
  getLiveGeography: jest.fn(),
}));
const fetchMock = fetchFromTrestle as jest.Mock;
const geoMock = getLiveGeography as jest.Mock;

describe("deterministic brokerage market report", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    geoMock.mockReset().mockResolvedValue(inventoryFromPairs([{ borough: "Manhattan", name: "Test District", sale: 2, rental: 2 }]));
  });

  it("uses the canonical ownership, geography and transaction side; averages even medians separately", async () => {
    fetchMock.mockImplementation(async ({ filter }: { filter: string }) => {
      const rent = filter.includes("ResidentialLease");
      const prices = rent ? [3000, 5000] : [600000, 1000000];
      return {
        records: prices.map((ListPrice, i) => ({
          ListingKey: "TEST-" + i, PropertyType: rent ? "ResidentialLease" : "Residential", StandardStatus: "Active",
          ListPrice, CommonInterest: "Condominium", BathroomsFull: 1, BathroomsHalf: 1, LivingArea: 1000,
          OnMarketDate: "2020-01-01", StreetName: "Test Avenue",
        })),
        odataCount: 20,
      };
    });
    const report = await generateMarketReport({ report_type: "both", property_types: ["Condo"], borough: "Manhattan", neighborhoods: ["Test District"] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [query] of fetchMock.mock.calls) {
      expect(query.filter).toContain("CommonInterest eq 'Condominium'");
      expect(query.filter).toContain("SubdivisionName eq 'Test District'");
      expect(query.filter).toContain("CityRegion eq 'Manhattan'");
      expect(query.select).not.toContain("DaysOnMarket");
      expect(query.select).not.toContain("CumulativeDaysOnMarket");
      expect(query.select).not.toContain("MLSAreaMajor");
    }
    expect(report.sections.map(s => [s.listing_type, s.stats.median_price, s.stats.active_count, s.sample_size])).toEqual([
      ["sale", 800000, 20, 2], ["rent", 4000, 20, 2],
    ]);
    expect(report.generation_method).toBe("deterministic");
    expect(report.narrative).toContain("$4,000/month");
    expect(report.ai_meta).toMatchObject({ prompt_chars: 0, model: "deterministic-report-v1",
      response_hash: createHash("sha256").update(report.narrative).digest("hex") });
  });

  it("does not turn a failed provider query into a fabricated market report", async () => {
    fetchMock.mockRejectedValue(new Error("provider unavailable"));
    await expect(generateMarketReport({ report_type: "sale", property_types: ["Condo"], borough: "Manhattan" })).rejects.toMatchObject({ code: "MARKET_REPORT_DATA_UNAVAILABLE" });
  });
});
