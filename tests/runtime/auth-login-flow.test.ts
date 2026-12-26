/// <reference types="jest" />
/**
 * Full auth login flow runtime test.
 *
 * Covers four branches:
 *   1. Valid agent + valid password → MFA challenge issued (broker)
 *   2. Valid agent + invalid password → 401 "Invalid email or password"
 *   3. Inactive agent → 403 "Account is inactive or suspended"
 *   4. Valid lead + valid password → session cookie set with userType:lead
 *
 * Ethics training is tracked in the DB and admin panel but does NOT
 * block session creation. Compliance is enforced at listing submission.
 */

import { buildPrismaMock, makeRequest, readJson } from './helpers';
import { NextRequest, NextResponse } from 'next/server';

const { prisma: prismaMock } = buildPrismaMock();
jest.mock('@/lib/prisma', () => ({
  __esModule: true,
  default: prismaMock,
}));

const verifyPasswordMock = jest.fn(async (plain: string, hash: string) => plain === 'right');
const hashPasswordMock = jest.fn(async (s: string) => `hashed:${s}`);
const createSessionMock = jest.fn(async () => 'session-token-abc');

jest.mock('@/lib/auth', () => ({
  __esModule: true,
  verifyPassword: verifyPasswordMock,
  hashPassword: hashPasswordMock,
  createSession: createSessionMock,
  SESSION_COOKIE: 'session_token',
}));

jest.mock('@/lib/auth/session', () => ({
  __esModule: true,
  validateSession: jest.fn(),
}));

jest.mock('@/lib/auth/mfa', () => ({
  __esModule: true,
  MFA_SESSION_TTL_MS: 5 * 60 * 1000,
  MFA_MAX_ATTEMPTS: 5,
  generateOtpCode: jest.fn(() => '123456'),
  sendOtpEmail: jest.fn(async () => true),
  sendOtpSms: jest.fn(async () => true),
}));

jest.mock('@/lib/auth/cookie-config', () => ({
  __esModule: true,
  getSessionCookieConfig: () => ({ httpOnly: true, secure: true, sameSite: 'lax' as const, path: '/' }),
}));

import { sendOtpEmail, sendOtpSms } from '@/lib/auth/mfa';
import { validateSession } from '@/lib/auth/session';
import { requireAgentOrBroker, requireBroker } from '@/lib/auth/middleware';

beforeEach(() => {
  jest.clearAllMocks();
  (sendOtpEmail as jest.Mock).mockResolvedValue(true);
  (sendOtpSms as jest.Mock).mockResolvedValue(true);
});

const ACTIVE_BROKER = {
  id: 1n,
  email: 'broker@mallan.nyc',
  password_hash: 'bcrypted',
  status: 'active',
  role: 'BROKER',
  first_name: 'Maya',
  last_name: 'Allan',
  full_name: 'Maya Allan',
  phone: '+15555550100',
};

async function callLogin(body: object) {
  const route = await import('@/app/api/auth/login/route');
  const req = makeRequest({ url: 'http://localhost/api/auth/login', body });
  return route.POST(req);
}

describe('auth login full flow', () => {
  it('case 1: valid agent + valid password → MFA challenge issued', async () => {
    (prismaMock as { agent: { findUnique: jest.Mock } }).agent.findUnique = jest.fn(async () => ACTIVE_BROKER);
    (prismaMock as { mfaSession: { create: jest.Mock } }).mfaSession.create = jest.fn(async (args: object) => args);

    const res = await callLogin({ email: 'broker@mallan.nyc', password: 'right', portalType: 'broker' });
    expect(res.status).toBe(200);
    const body = await readJson<{ mfa_required: boolean; mfa_session: string }>(res);
    expect(body.mfa_required).toBe(true);
    expect(body.mfa_session).toBeTruthy();

    // Session cookie should NOT be set yet — MFA is required first
    expect(createSessionMock).not.toHaveBeenCalled();
  });

  it('an active salesperson signs in with their own agent session and no broker-only challenge', async () => {
    (prismaMock as { agent: { findUnique: jest.Mock; update: jest.Mock } }).agent.findUnique = jest.fn(async () => ({ ...ACTIVE_BROKER, id: 2n, email: 'agent@mallan.nyc', role: 'AGENT' }));
    (prismaMock as { agent: { update: jest.Mock } }).agent.update = jest.fn(async () => ({}));
    const res = await callLogin({ email: 'agent@mallan.nyc', password: 'right', portalType: 'agent' });
    expect(res.status).toBe(200);
    const body = await readJson<{ user: { userType: string; role: string }; success: boolean }>(res);
    expect(body.success).toBe(true);
    expect(body.user).toMatchObject({ userType: 'agent', role: 'AGENT' });
    expect((createSessionMock.mock.calls[0] as unknown[]).slice(0, 3)).toEqual(['agent', 2n, 'AGENT']);
    expect(res.headers.get('set-cookie')).toMatch(/session_token=session-token-abc/);
    expect(sendOtpEmail).not.toHaveBeenCalled();
  });

  it('does not promise an MFA challenge if both delivery channels fail', async () => {
    (prismaMock as { agent: { findUnique: jest.Mock } }).agent.findUnique = jest.fn(async () => ACTIVE_BROKER);
    const mfa = (prismaMock as { mfaSession: { create: jest.Mock; delete: jest.Mock } }).mfaSession;
    mfa.create = jest.fn(async (args: object) => args);
    mfa.delete = jest.fn(async () => ({}));
    (sendOtpEmail as jest.Mock).mockResolvedValueOnce(false);
    (sendOtpSms as jest.Mock).mockResolvedValueOnce(false);
    const res = await callLogin({ email: 'broker@mallan.nyc', password: 'right', portalType: 'broker' });
    expect(res.status).toBe(503);
    const body = await readJson<{ error: string; mfa_required?: boolean }>(res);
    expect(body.error).toMatch(/unable to deliver/i);
    expect(body.mfa_required).toBeUndefined();
    expect(mfa.delete).toHaveBeenCalledWith({ where: { token: expect.any(String) } });
    expect(createSessionMock).not.toHaveBeenCalled();
  });

  it('retains a valid challenge when SMS accepts delivery after e-mail fails', async () => {
    (prismaMock as { agent: { findUnique: jest.Mock } }).agent.findUnique = jest.fn(async () => ACTIVE_BROKER);
    (prismaMock as { mfaSession: { create: jest.Mock } }).mfaSession.create = jest.fn(async (args: object) => args);
    (sendOtpEmail as jest.Mock).mockRejectedValueOnce(new Error('mail delivery failed'));
    (sendOtpSms as jest.Mock).mockResolvedValueOnce(true);
    const res = await callLogin({ email: 'broker@mallan.nyc', password: 'right', portalType: 'broker' });
    expect(res.status).toBe(200);
    const body = await readJson<{ mfa_required: boolean }>(res);
    expect(body.mfa_required).toBe(true);
    expect(createSessionMock).not.toHaveBeenCalled();
  });

  it('case 2: valid agent + invalid password → 401', async () => {
    (prismaMock as { agent: { findUnique: jest.Mock } }).agent.findUnique = jest.fn(async () => ACTIVE_BROKER);
    const res = await callLogin({ email: 'broker@mallan.nyc', password: 'wrong', portalType: 'broker' });
    expect(res.status).toBe(401);
    const body = await readJson<{ error: string }>(res);
    expect(body.error).toMatch(/Invalid email or password/i);
  });

  it('case 3: inactive agent → 403', async () => {
    (prismaMock as { agent: { findUnique: jest.Mock } }).agent.findUnique = jest.fn(async () => ({
      ...ACTIVE_BROKER, status: 'suspended',
    }));
    const res = await callLogin({ email: 'broker@mallan.nyc', password: 'right', portalType: 'broker' });
    expect(res.status).toBe(403);
    const body = await readJson<{ error: string }>(res);
    expect(body.error).toMatch(/inactive|suspended/i);
  });

  it('does not verify an outstanding broker challenge after their account is suspended', async () => {
    const mfa = (prismaMock as { mfaSession: { findUnique: jest.Mock; delete: jest.Mock } }).mfaSession;
    mfa.findUnique = jest.fn(async () => ({ id: 123n, agent_id: ACTIVE_BROKER.id, attempts: 0, expires_at: new Date(Date.now() + 60_000), code_hash: 'hash' }));
    mfa.delete = jest.fn(async () => ({}));
    (prismaMock as { agent: { findUnique: jest.Mock } }).agent.findUnique = jest.fn(async () => ({ ...ACTIVE_BROKER, status: 'suspended' }));
    const verify = await import('@/app/api/auth/mfa/verify/route');
    const res = await verify.POST(makeRequest({ url: 'http://localhost/api/auth/mfa/verify', body: { mfa_session: 'test-challenge', code: 'right' } }));
    expect(res.status).toBe(403);
    expect(mfa.delete).toHaveBeenCalledWith({ where: { id: 123n } });
    expect(createSessionMock).not.toHaveBeenCalled();
  });

  it('a valid broker challenge creates the broker session only after the code verifies', async () => {
    const mfa = (prismaMock as { mfaSession: { findUnique: jest.Mock; delete: jest.Mock } }).mfaSession;
    mfa.findUnique = jest.fn(async () => ({ id: 124n, agent_id: ACTIVE_BROKER.id, attempts: 0, expires_at: new Date(Date.now() + 60_000), code_hash: 'hash' }));
    mfa.delete = jest.fn(async () => ({}));
    (prismaMock as { agent: { findUnique: jest.Mock } }).agent.findUnique = jest.fn(async () => ACTIVE_BROKER);
    const verify = await import('@/app/api/auth/mfa/verify/route');
    const res = await verify.POST(makeRequest({ url: 'http://localhost/api/auth/mfa/verify', body: { mfa_session: 'test-challenge', code: 'right' } }));
    expect(res.status).toBe(200);
    expect((createSessionMock.mock.calls[0] as unknown[]).slice(0, 3)).toEqual(['agent', 1n, 'BROKER']);
    expect(res.headers.get('set-cookie')).toMatch(/session_token=session-token-abc/);
  });

  it('requires an actual professional principal, not merely a professional-looking client role', async () => {
    const req = new NextRequest('http://localhost/api/idx/search', { headers: { cookie: 'session_token=synthetic-test' } });
    (validateSession as jest.Mock).mockResolvedValueOnce({ userId: 99n, userType: 'lead', role: 'AGENT', sessionId: 'client-test' });
    const agentGate = await requireAgentOrBroker(req);
    expect(agentGate).toBeInstanceOf(NextResponse);
    expect((agentGate as NextResponse).status).toBe(403);
    (validateSession as jest.Mock).mockResolvedValueOnce({ userId: 99n, userType: 'lead', role: 'BROKER', sessionId: 'client-test' });
    const brokerGate = await requireBroker(req);
    expect(brokerGate).toBeInstanceOf(NextResponse);
    expect((brokerGate as NextResponse).status).toBe(403);
    for (const role of ['AGENT', 'BROKER']) {
      const professional = { userId: 2n, userType: 'agent', role, sessionId: 'licensee-test' };
      (validateSession as jest.Mock).mockResolvedValueOnce(professional);
      expect(await requireAgentOrBroker(req)).toEqual(professional);
    }
  });

  it('case 4: valid lead + valid password → session cookie set with userType:lead', async () => {
    // No matching agent
    (prismaMock as { agent: { findUnique: jest.Mock } }).agent.findUnique = jest.fn(async () => null);
    (prismaMock as { lead: { findUnique: jest.Mock } }).lead.findUnique = jest.fn(async () => ({
      id: 99n,
      email: 'client@gmail.com',
      password_hash: 'bcrypted',
      first_name: 'Client',
      last_name: 'User',
      portal_role: 'buyer',
    }));

    const res = await callLogin({ email: 'client@gmail.com', password: 'right' });
    expect(res.status).toBe(200);
    const body = await readJson<{ user: { userType: string; role: string } }>(res);
    expect(body.user.userType).toBe('lead');
    expect(body.user.role).toBe('buyer');
    // ip + ua may be undefined in the test environment — assert positional args 1-3
    expect(createSessionMock).toHaveBeenCalledTimes(1);
    const callArgs = createSessionMock.mock.calls[0] as unknown as [string, bigint, string, ...unknown[]];
    expect(callArgs[0]).toBe('lead');
    expect(callArgs[1]).toBe(99n);
    expect(callArgs[2]).toBe('buyer');

    const setCookie = res.headers.get('set-cookie');
    expect(setCookie).toMatch(/session_token=session-token-abc/);
  });
});

describe('established professional sessions follow current account authorization', () => {
  const actual = jest.requireActual<typeof import('@/lib/auth/session')>('@/lib/auth/session');
  const sessions = (prismaMock as { session: { findUnique: jest.Mock; delete: jest.Mock; update: jest.Mock } }).session;
  const agents = (prismaMock as { agent: { findUnique: jest.Mock } }).agent;
  const token = 'existing-session-test';
  const record = () => ({ id: 'session-id', user_type: 'agent', user_id: 1n, role: 'BROKER', expires_at: new Date(Date.now() + 600_000) });
  beforeEach(() => {
    sessions.findUnique = jest.fn(async () => record());
    sessions.delete = jest.fn(async () => ({}));
    sessions.update = jest.fn(async () => ({}));
    agents.findUnique = jest.fn(async () => ACTIVE_BROKER);
  });

  it.each([
    { name: 'suspended', row: { ...ACTIVE_BROKER, status: 'suspended' } },
    { name: 'inactive', row: { ...ACTIVE_BROKER, status: 'inactive' } },
    { name: 'deleted', row: null },
    { name: 'downgraded', row: { ...ACTIVE_BROKER, role: 'AGENT' } },
  ])('denies and retires a $name professional token before extending it', async ({ row }) => {
    agents.findUnique.mockResolvedValueOnce(row);
    expect(await actual.validateSession(token)).toBeNull();
    expect(agents.findUnique).toHaveBeenCalledWith({ where: { id: 1n }, select: { status: true, role: true } });
    expect(sessions.delete).toHaveBeenCalledWith({ where: { token } });
    expect(sessions.update).not.toHaveBeenCalled();
  });

  it('allows current active role and refreshes normally', async () => {
    expect(await actual.validateSession(token)).toEqual({ userId: 1n, userType: 'agent', role: 'BROKER', sessionId: 'session-id' });
    expect(sessions.update).toHaveBeenCalledWith({ where: { token }, data: { expires_at: expect.any(Date) } });
    expect(sessions.delete).not.toHaveBeenCalled();
  });

  it('denies the old suspended token at the real CRM search boundary', async () => {
    agents.findUnique.mockResolvedValueOnce({ ...ACTIVE_BROKER, status: 'suspended' });
    (validateSession as jest.Mock).mockImplementationOnce(actual.validateSession);
    const result = await requireAgentOrBroker(new NextRequest('http://localhost/api/idx/search', { headers: { cookie: 'session_token=' + token } }));
    expect(result).toBeInstanceOf(NextResponse);
    expect((result as NextResponse).status).toBe(401);
    expect(sessions.update).not.toHaveBeenCalled();
  });

  it('preserves lead authorization without an agent lookup', async () => {
    sessions.findUnique.mockResolvedValueOnce({ ...record(), user_type: 'lead', user_id: 99n, role: 'buyer' });
    expect(await actual.validateSession(token)).toMatchObject({ userType: 'lead', userId: 99n, role: 'buyer' });
    expect(agents.findUnique).not.toHaveBeenCalled();
  });
});
