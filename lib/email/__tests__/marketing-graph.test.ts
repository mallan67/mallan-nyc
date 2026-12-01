const mockSuppression = jest.fn();
jest.mock("../suppression", () => ({ findEmailSuppression: (...args: unknown[]) => mockSuppression(...args) }));
import { marketingTestReady, sendMarketingTest } from "../marketing-graph";
const input = {
  authenticatedBrokerEmail: "broker@example.test", subject: "[TEST] Listing",
  requestId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  render: (url: string) => '<p>Listing test</p><a href="' + url + '">Unsubscribe</a>',
};
const priorEnv = { ...process.env };
const priorFetch = global.fetch;
let request: jest.Mock;
beforeEach(() => {
  process.env.MALLAN_MARKETING_TEST_ENABLED = "true";
  process.env.MALLAN_MARKETING_TENANT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  process.env.MALLAN_MARKETING_CLIENT_ID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
  process.env.MALLAN_MARKETING_CLIENT_SECRET = "fixture-only";
  process.env.MALLAN_MARKETING_TEST_RECIPIENT = input.authenticatedBrokerEmail;
  process.env.UNSUBSCRIBE_SECRET = "fixture-only-unsubscribe";
  delete process.env.MALLAN_MARKETING_UNSUBSCRIBE_ENDPOINT;
  mockSuppression.mockReset().mockResolvedValue({suppressed:false});
  request = jest.fn()
    .mockResolvedValueOnce({ok:true,json:async()=>({access_token:"fixture-token"})})
    .mockResolvedValueOnce({status:202});
  global.fetch = request as typeof fetch;
});
afterEach(()=>{ process.env = {...priorEnv}; global.fetch = priorFetch; });
it("submits one MIME message with signed opt-out headers to the dedicated mailbox", async () => {
  expect(marketingTestReady()).toBe(true);
  expect(await sendMarketingTest(input)).toEqual({status:"accepted"});
  expect(request).toHaveBeenCalledTimes(2);
  const [url, options] = request.mock.calls[1];
  expect(url).toBe("https://graph.microsoft.com/v1.0/users/mallan%40mallanu.com/sendMail");
  expect(options.headers["Content-Type"]).toBe("text/plain");
  const raw = Buffer.from(options.body, "base64").toString("utf8");
  expect(raw).toContain("mallan@mallanu.com");
  expect(raw).toContain("broker@example.test");
  expect(raw).toContain("List-Unsubscribe:");
  expect(raw).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
  expect(raw).toContain("token=");
  expect(mockSuppression).toHaveBeenCalledTimes(2);
});
it.each(["disabled", "missing-secret", "other-broker", "suppressed", "lookup-failed"])("fails closed: %s", async reason => {
  if(reason==="disabled") delete process.env.MALLAN_MARKETING_TEST_ENABLED;
  if(reason==="missing-secret") delete process.env.UNSUBSCRIBE_SECRET;
  if(reason==="suppressed") mockSuppression.mockResolvedValue({suppressed:true});
  if(reason==="lookup-failed") mockSuppression.mockRejectedValue(new Error("db"));
  const result = await sendMarketingTest({...input, ...(reason==="other-broker" ? {authenticatedBrokerEmail:"other@example.test"} : {})});
  expect(result.status).not.toBe("accepted");
  expect(request).not.toHaveBeenCalled();
});
it("does not submit when suppression changes after authentication", async () => {
  mockSuppression.mockResolvedValueOnce({suppressed:false}).mockResolvedValueOnce({suppressed:true});
  expect(await sendMarketingTest(input)).toEqual({status:"suppressed"});
  expect(request).toHaveBeenCalledTimes(1);
});
it("does not retry uncertain submission", async () => {
  request.mockReset().mockResolvedValueOnce({ok:true,json:async()=>({access_token:"fixture-token"})}).mockRejectedValueOnce(new Error("timeout"));
  expect(await sendMarketingTest(input)).toEqual({status:"unknown"});
  expect(request).toHaveBeenCalledTimes(2);
});
