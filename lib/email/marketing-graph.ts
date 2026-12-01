/**
 * Dedicated mallanu.com transport: controlled broker-mailbox tests ONLY.
 * Never use brokerage SMTP, caller-provided recipients, or automatic retries.
 * Graph 202 is submission acceptance, never delivery proof.
 */
import nodemailer from "nodemailer";
import { findEmailSuppression } from "./suppression";
import { makeUnsubscribeToken } from "./unsubscribe-token";

const FROM = "mallan@mallanu.com";
const MAILBOX_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_UNSUBSCRIBE_ENDPOINTS = new Set(["https://mallan.nyc/api/unsubscribe", "https://unsubscribe.mallanu.com/api/unsubscribe"]);

function config() {
  const tenant = process.env.MALLAN_MARKETING_TENANT_ID || "";
  const client = process.env.MALLAN_MARKETING_CLIENT_ID || "";
  const secret = process.env.MALLAN_MARKETING_CLIENT_SECRET || "";
  const to = process.env.MALLAN_MARKETING_TEST_RECIPIENT?.trim().toLowerCase() || "";
  const unsubscribeEndpoint = process.env.MALLAN_MARKETING_UNSUBSCRIBE_ENDPOINT || "https://mallan.nyc/api/unsubscribe";
  if (process.env.MALLAN_MARKETING_TEST_ENABLED !== "true" || !GUID_RE.test(tenant) || !GUID_RE.test(client) ||
      !secret || !MAILBOX_RE.test(to) || !process.env.UNSUBSCRIBE_SECRET || !VALID_UNSUBSCRIBE_ENDPOINTS.has(unsubscribeEndpoint)) return null;
  return { tenant, client, secret, to, unsubscribeEndpoint };
}

export function marketingTestReady(): boolean {
  return config() !== null;
}

export type MarketingTestOutcome = { status: "accepted" | "rejected" | "unknown" | "suppressed" | "blocked" };

export async function sendMarketingTest(input: {
  authenticatedBrokerEmail: string;
  subject: string;
  render: (unsubscribeUrl: string) => string;
  requestId: string;
}): Promise<MarketingTestOutcome> {
  const c = config();
  if (!c || c.to !== input.authenticatedBrokerEmail.trim().toLowerCase() ||
      !GUID_RE.test(input.requestId) || /[\r\n]/.test(input.subject) || input.subject.length > 300) return { status: "blocked" };
  try {
    if ((await findEmailSuppression(c.to)).suppressed) return { status: "suppressed" };
  } catch { return { status: "blocked" }; }

  let token: string;
  let mime: Buffer;
  try {
    const unsubToken = makeUnsubscribeToken(c.to);
    if (!unsubToken) return { status: "blocked" };
    const unsubscribeUrl = c.unsubscribeEndpoint + "?" + new URLSearchParams({ email: c.to, token: unsubToken }).toString();
    // Stream transport is a local MIME composer; it does not open SMTP.
    const composer = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "windows" });
    const message = await composer.sendMail({
      from: { name: "Mallan Real Estate Inc.", address: FROM },
      to: c.to, replyTo: FROM, subject: input.subject,
      html: input.render(unsubscribeUrl),
      headers: {
        "List-Unsubscribe": "<" + unsubscribeUrl + ">",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        "X-Mallan-Campaign-Run": input.requestId,
      },
    });
    if (!Buffer.isBuffer(message.message)) return { status: "blocked" };
    mime = message.message;
    const auth = await fetch("https://login.microsoftonline.com/" + c.tenant + "/oauth2/v2.0/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: c.client, client_secret: c.secret, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }),
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (!auth.ok) return { status: "blocked" };
    const response = await auth.json() as { access_token?: unknown };
    if (typeof response.access_token !== "string" || !response.access_token) return { status: "blocked" };
    token = response.access_token;
    // Recheck suppression after MIME generation/token retrieval, immediately before submission.
    if ((await findEmailSuppression(c.to)).suppressed) return { status: "suppressed" };
  } catch { return { status: "blocked" }; }

  try {
    const response = await fetch("https://graph.microsoft.com/v1.0/users/" + encodeURIComponent(FROM) + "/sendMail", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "text/plain", "client-request-id": input.requestId, "return-client-request-id": "true" },
      body: mime.toString("base64"), redirect: "error", signal: AbortSignal.timeout(15000),
    });
    if (response.status === 202) return { status: "accepted" };
    // 5xx/timeouts may be ambiguous. Never automatically retry.
    return { status: response.status >= 500 ? "unknown" : "rejected" };
  } catch { return { status: "unknown" }; }
}
