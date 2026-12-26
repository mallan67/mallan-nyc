/**
 * Market report from the same Cotality contract used by CRM Search.
 * Deterministic statistics and text; no external model, provider data remains
 * in the brokerage workflow. The agent reviews and uses the report.
 */
import { createHash } from "node:crypto";
import { fetchFromTrestle } from "@/lib/idx/fetch";
import { getLiveGeography, type GeoInventory } from "@/lib/idx/geography";
import { buildCrmIdxQuery, crmDisplayBathrooms, CRM_BATH_COMPONENT_FIELDS, daysOnMarket } from "@/lib/search/crm-idx-filter";

const REPORT_MODEL = "deterministic-report-v1";
const DRAFT_DISCLAIMER = "Current Cotality market snapshot — review the figures before distribution.";

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Preserve the existing response keys for saved clients; no model prompt is sent. */
export interface AiNarrativeMeta {
  prompt_hash: string;
  response_hash: string;
  prompt_chars: number;
  response_chars: number;
  model: string;
  ai_failed: boolean;
  data_failed: boolean;
  /** Legacy field: the deterministic report is the primary implementation, not a fallback. */
  fallback_used: boolean;
}

export interface MarketReportInput {
  report_type: "sale" | "rent" | "both";
  property_types: string[];
  borough?: string;
  neighborhoods?: string[];
  period?: string;
}

export interface MarketReportSection {
  property_type: string;
  listing_type: string;
  sample_size: number;
  stats: {
    active_count: number;
    median_price: number;
    avg_price: number;
    avg_price_per_sqft: number;
    avg_dom: number;
    new_listings_30d: number;
    price_range: { min: number; max: number };
    avg_maintenance: number;
  };
  sample_listings: {
    address: string;
    price: number;
    beds: number;
    baths: number | null;
    sqft: number | null;
    dom: number | null;
    type: string;
    company: string;
  }[];
}

interface MarketReportFetchResult {
  section: MarketReportSection | null;
  data_failed: boolean;
}

export interface MarketReport {
  title: string;
  period: string;
  generated_at: string;
  sections: MarketReportSection[];
  narrative: string;
  total_listings: number;
  disclaimer: string;
  /** Compatibility response keys, with accurate deterministic provenance. */
  ai_draft_disclaimer: string;
  generation_method: "deterministic";
  ai_meta: AiNarrativeMeta;
}

function getCurrentQuarter(): string {
  const now = new Date();
  const q = Math.ceil((now.getMonth() + 1) / 3);
  return `Q${q} ${now.getFullYear()}`;
}

// Ownership and property subtype are different Cotality fields.
const TYPE_FILTERS: Record<string, Record<string, string>> = {
  "Condo": { ownership: "Condominium" },
  "Co-op": { ownership: "StockCooperative" },
  "Condop": { ownership: "Condop" },
  "Townhouse": { propertySubType: "Townhouse" },
  "Rental Building": { ownership: "RentalBuilding" },
};

export const MARKET_REPORT_PROPERTY_TYPES = Object.freeze(Object.keys(TYPE_FILTERS));

const REPORT_FIELDS = [
  "ListingId", "ListingKey", "ListPrice", "PropertyType", "PropertySubType",
  "CommonInterest", "StandardStatus", "BedroomsTotal", "BathroomsTotalInteger",
  ...CRM_BATH_COMPONENT_FIELDS, "LivingArea", "OnMarketDate",
  "StreetNumber", "StreetDirPrefix", "StreetName", "StreetSuffix", "StreetDirSuffix",
  "UnitNumber", "AssociationFee", "ListOfficeName", "ModificationTimestamp",
];
const mean = (values: number[]) => values.length ? Math.round(values.reduce((s, p) => s + p, 0) / values.length) : 0;
const positive = (value: unknown) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
const known = (values: (number | null)[]): number[] => values.filter((v): v is number => v != null);

async function fetchCotalityStats(
  listingType: "sale" | "rent",
  propertyType: string,
  geo: GeoInventory | null,
  borough?: string,
  neighborhoods?: string[]
): Promise<MarketReportFetchResult> {
  const types = TYPE_FILTERS[propertyType];
  if (!types) return { section: null, data_failed: false };
  try {
    const common = new URLSearchParams({ type: listingType === "rent" ? "rental" : "sale", status: "Active", ...types });
    // A borough AND an explicitly picked neighborhood is an intersection in this report;
    // the search form's general place chooser intentionally uses a union.
    const primary = new URLSearchParams(common);
    if (borough) primary.set("borough", borough);
    else if (neighborhoods?.length) primary.set("neighborhood", neighborhoods.join(","));
    else primary.set("borough", "Manhattan");
    const queries = [buildCrmIdxQuery(primary, geo)];
    if (borough && neighborhoods?.length) {
      const within = new URLSearchParams(common);
      within.set("neighborhood", neighborhoods.join(","));
      queries.push(buildCrmIdxQuery(within, geo));
    }
    if (queries.some(q => q.refused.length || q.local.length)) {
      throw new Error("Market report criteria not available through the verified search filter");
    }
    const filter = queries.map(q => "(" + q.filter + ")").join(" and ");
    const result = await fetchFromTrestle({
      filter, top: 200, maxTotal: 200, count: true, expandMedia: false,
      select: REPORT_FIELDS, orderby: "ListingKey asc",
    });
    const listings = result.records || [];
    const expectedType = listingType === "rent" ? "ResidentialLease" : "Residential";
    if (listings.some(l => l.PropertyType !== expectedType || l.StandardStatus !== "Active")) {
      throw new Error("Unexpected Cotality transaction type or status");
    }
    const totalCount = result.odataCount ?? listings.length;
    const prices = known(listings.map(l => positive(l.ListPrice))).sort((a, b) => a - b);
    const medianPrice = prices.length ? Math.round((prices[Math.floor((prices.length - 1) / 2)] + prices[Math.floor(prices.length / 2)]) / 2) : 0;
    const sqftPrices = known(listings.map(l => {
      const price = positive(l.ListPrice), sqft = positive(l.LivingArea);
      return price != null && sqft != null ? price / sqft : null;
    }));
    const now = Date.now(), thirtyDaysAgo = now - 30 * 86_400_000;
    const newListings = listings.filter(l => {
      if (!l.OnMarketDate) return false;
      const date = Date.parse(String(l.OnMarketDate));
      return date >= thirtyDaysAgo && date <= now;
    }).length;
    const samples = listings.slice(0, 5).map(l => ({
      address: [l.StreetNumber, l.StreetDirPrefix, l.StreetName, l.StreetSuffix, l.StreetDirSuffix].filter(Boolean).join(" ") + (l.UnitNumber ? " #" + String(l.UnitNumber) : ""),
      price: positive(l.ListPrice) ?? 0,
      beds: Number(l.BedroomsTotal) || 0,
      baths: crmDisplayBathrooms(l),
      sqft: positive(l.LivingArea),
      dom: daysOnMarket(l, now),
      type: String(l.CommonInterest || l.PropertySubType || propertyType),
      company: String(l.ListOfficeName || ""),
    }));
    return {
      section: {
        property_type: propertyType, listing_type: listingType, sample_size: listings.length,
        stats: {
          active_count: totalCount,
          median_price: medianPrice,
          avg_price: mean(prices),
          avg_price_per_sqft: mean(sqftPrices),
          avg_dom: mean(known(listings.map(l => daysOnMarket(l, now)))),
          new_listings_30d: newListings,
          price_range: { min: prices[0] ?? 0, max: prices[prices.length - 1] ?? 0 },
          avg_maintenance: listingType === "sale" ? mean(known(listings.map(l => positive(l.AssociationFee)))) : 0,
        },
        sample_listings: samples,
      },
      data_failed: false,
    };
  } catch {
    console.error(`[market-report] Cotality fetch failed | listing_type=${listingType} | property_type=${propertyType}`);
    return { section: null, data_failed: true };
  }
}

function generateNarrative(sections: MarketReportSection[], period: string): { narrative: string; meta: AiNarrativeMeta } {
  const money = (n: number) => "$" + n.toLocaleString("en-US");
  const lines = sections.map(s => {
    const stat = s.stats;
    const rental = s.listing_type === "rent";
    const label = s.property_type + (rental ? " rentals" : " sales");
    if (stat.active_count === 0) return label + ": no active listings matched.";
    const unit = rental ? "/month" : "";
    const sample = `Figures calculated from ${s.sample_size.toLocaleString("en-US")} returned active listings`;
    const price = stat.median_price > 0 ? `; median asking ${rental ? "rent" : "price"} ${money(stat.median_price)}${unit}, range ${money(stat.price_range.min)}–${money(stat.price_range.max)}${unit}` : "; asking-price data unavailable";
    return `${label}: ${stat.active_count.toLocaleString("en-US")} active listings matched. ${sample}${price}. These are current asking figures, not closed transactions.`;
  });
  const narrative = [`Current active-listing snapshot prepared for ${period}. Sale prices and monthly rents are reported separately.`, ...lines].join("\n\n");
  return { narrative, meta: {
    prompt_hash: sha256Hex(""), response_hash: sha256Hex(narrative), prompt_chars: 0, response_chars: narrative.length,
    model: REPORT_MODEL, ai_failed: false, data_failed: false, fallback_used: false,
  } };
}

export async function generateMarketReport(
  input: MarketReportInput
): Promise<MarketReport> {
  const period = input.period || getCurrentQuarter();
  const basicTypes = ["Condo", "Co-op", "Condop", "Townhouse"];
  const saleTypes = input.property_types.length > 0 ? [...new Set(input.property_types)].filter(pt => pt !== "Rental Building") : basicTypes;
  const rentalTypes = input.property_types.length > 0 ? [...new Set(input.property_types)] : [...basicTypes, "Rental Building"];

  let sections: MarketReportSection[] = [];
  const geo = await getLiveGeography().catch(() => null);

  // Fetch from Cotality in parallel
  const promises: Promise<MarketReportFetchResult>[] = [];

  if (input.report_type === "sale" || input.report_type === "both") {
    for (const pt of saleTypes) {
      promises.push(fetchCotalityStats("sale", pt, geo, input.borough, input.neighborhoods));
    }
  }

  if (input.report_type === "rent" || input.report_type === "both") {
    for (const pt of rentalTypes) {
      promises.push(fetchCotalityStats("rent", pt, geo, input.borough, input.neighborhoods));
    }
  }

  const results = await Promise.all(promises);
  const failedFetches = results.filter((result) => result.data_failed).length;
  if (failedFetches > 0) {
    const error = new Error("Market report source data unavailable");
    (error as Error & { code?: string; data_failed?: boolean }).code = "MARKET_REPORT_DATA_UNAVAILABLE";
    (error as Error & { code?: string; data_failed?: boolean }).data_failed = true;
    throw error;
  }
  sections = results.map((result) => result.section).filter(Boolean) as MarketReportSection[];

  const { narrative, meta: ai_meta } = generateNarrative(sections, period);
  // A townhouse may also have an ownership category: this legacy total is section matches, not unique listing count.
  const totalListings = sections.reduce((s, sec) => s + sec.stats.active_count, 0);

  const area = input.neighborhoods && input.neighborhoods.length > 0
    ? input.neighborhoods.join(", ")
    : input.borough || "Manhattan";

  return {
    title: `${area} ${input.report_type === "rent" ? "Rental" : input.report_type === "both" ? "Sale & Rental" : "Sale"} Market Report`,
    period,
    generated_at: new Date().toISOString(),
    sections,
    narrative,
    total_listings: totalListings,
    disclaimer:
      "Based on information from the REBNY Listing Service for the period indicated. The REBNY Listing Service makes no representations or warranties with respect to the accuracy or completeness of such information and shall not be held liable for any omission or inaccuracy of such information thereof. Broker commissions are not set by law and are fully negotiable. Equal Housing Opportunity.",
    ai_draft_disclaimer: DRAFT_DISCLAIMER,
    generation_method: "deterministic",
    ai_meta,
  };
}
