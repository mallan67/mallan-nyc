import { investorListingEmail, listingCampaignEmail, type InvestorListingEmailData } from "../templates";
const office: InvestorListingEmailData = { address: "Office fixture", price: "$100", sqft: 100, beds: 8, detailUrl: "https://mallan.nyc/listing/office", primaryPhotoUrl: "https://example.test/medical.jpg", floorPlanUrl: "https://example.test/office-plan.jpg", agentName: "Broker fixture", attributionText: "Office attribution", intro: "Office introduction" };
const residence: InvestorListingEmailData = { address: "Residence fixture", price: "$200", sqft: 200, detailUrl: "https://mallan.nyc/listing/residence", primaryPhotoUrl: "https://example.test/residence.jpg", floorPlanUrl: "https://example.test/residence-plan.jpg", agentName: "Broker fixture", attributionText: "Residence attribution", currentRent: "$100/mo", leaseExpiration: "Verified date fixture", headline: "<script>unsafe</script>" };
describe("canonical campaign layouts", () => {
  it("renders one UN document with two independent listing sections and no office medical hero", () => {
    const html = listingCampaignEmail([office,residence],"un");
    expect(html).toContain("Two Midtown Property Opportunities");
    expect(html).toContain("Office attribution"); expect(html).toContain("Residence attribution");
    expect(html).toContain("office-plan.jpg"); expect(html).toContain("residence.jpg");
    expect(html).not.toContain("medical.jpg"); expect(html).not.toContain("1031 Replacement Property"); expect(html).not.toContain("8 Bed");
    expect(html).toContain("Current rent: $100/mo"); expect(html).toContain("Lease through: Verified date fixture");
    expect(html).not.toContain("<script>unsafe</script>");
    expect(html.match(/<!DOCTYPE html>/g)).toHaveLength(1);
    expect(html.match(/>Unsubscribe<\/a>/g)).toHaveLength(1);
  });
  it("medical format shows the original medical photo without residential or 1031 language", () => {
    const html=listingCampaignEmail([office],"medical");
    expect(html).toContain("Medical Office Opportunity"); expect(html).toContain("medical.jpg"); expect(html).not.toContain("8 Bed"); expect(html).not.toContain("1031 Replacement Property");
  });
  it("REBNY format has both listing links and no investor-only heading", () => {
    const html=listingCampaignEmail([office,residence],"rebny");
    expect(html).toContain("Two Listing Opportunities"); expect(html).toContain(office.detailUrl); expect(html).toContain(residence.detailUrl); expect(html).not.toContain("1031 Replacement Property");
  });
  it("retains the legacy investment layout via the same renderer", () => {
    expect(investorListingEmail(residence)).toEqual(listingCampaignEmail([residence],"investor"));
    expect(investorListingEmail(residence)).toContain("1031 Replacement Property");
  });
  it("rejects the wrong number of listings", () => {
    expect(()=>listingCampaignEmail([office],"un")).toThrow();
    expect(()=>listingCampaignEmail([office,residence],"medical")).toThrow();
  });
});
