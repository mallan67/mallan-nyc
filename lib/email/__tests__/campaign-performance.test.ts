import { campaignSubmissionReport } from "../campaign-performance";
const record = (changes: unknown, id = BigInt(1)) => ({ id, entity_id: "SL-example", created_at: new Date("2026-11-30T12:00:00Z"), changes });
const complete = { campaign_id: "run-example", mode: "live", sent: 2, failed: 1, skipped: 1, deliverable: 4 };
describe("campaign completion evidence", () => {
  it("labels transport acceptance as submission and leaves unavailable measurements null", () => {
    expect(campaignSubmissionReport([record({...complete, private_email: "hidden@example.test"})])).toEqual([{
      run_id: "1", campaign_id: "run-example", listing_id: "SL-example", completed_at: "2026-11-30T12:00:00.000Z",
      mode: "live", reviewed_recipients: 4, submitted: 2, failed: 1, skipped: 1, unknown: 0,
      delivered: null, bounced: null, clicked: null, replied: null, inquiries: null
    }]);
  });
  it("does not collapse different runs sharing a campaign id or mix test with live", () => {
    expect(campaignSubmissionReport([record(complete), record({...complete, mode: "test"}, BigInt(2))]).map(r=>[r.run_id,r.mode])).toEqual([["1","live"],["2","test"]]);
  });
  it.each([null, {}, {...complete, sent:-1}, {...complete, deliverable:99}, {...complete, mode:"dry_run"}, {...complete, mode:"unknown"}])("rejects malformed completion evidence %j", changes => {
    expect(campaignSubmissionReport([record(changes)])).toEqual([]);
  });
});
