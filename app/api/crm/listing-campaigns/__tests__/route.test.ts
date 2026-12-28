// Tests for POST /api/crm/listing-campaigns.
// Prisma, auth, sendEmail, the DTO, and the compliance helpers are mocked; the
// real investor template + real recipient-list helpers run so we prove the end-
// to-end shape (gate → FH → render → recipients → per-recipient audit).

const mockFindUnique = jest.fn<Promise<unknown>, [unknown]>();
const mockLeadFindMany = jest.fn<Promise<Array<{ email: string; last_unsubscribe_at?: Date }>>, [unknown]>().mockResolvedValue([]);
const mockAuditFindMany = jest.fn().mockResolvedValue([]);
const mockAuditFindFirst = jest.fn().mockResolvedValue(null);
const mockRole = jest.fn(() => 'BROKER');
const mockActorId = jest.fn(() => 1n);
const mockExecuteRaw = jest.fn().mockResolvedValue(0);
const mockAuditCreate = jest.fn<Promise<unknown>, [unknown]>().mockResolvedValue(undefined);
const mockSendEmail = jest.fn();
const mockFhScan = jest.fn<{ field: string; severity: string }[], [unknown]>(() => []);

jest.mock('@/lib/prisma', () => ({
  __esModule: true,
  default: {
    listing: { findUnique: (a: unknown) => mockFindUnique(a) },
    lead: { findMany: (a: unknown) => mockLeadFindMany(a) },
    auditEvent: { create: (a: unknown) => mockAuditCreate(a), findMany: (a: unknown) => mockAuditFindMany(a), findFirst: mockAuditFindFirst },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
      $executeRaw: mockExecuteRaw, auditEvent: { findFirst: mockAuditFindFirst, create: mockAuditCreate },
    }),
    agent: { findUnique: async () => ({ first_name: 'Maya', last_name: 'Allan', email: 'maya@mallan.nyc', phone: '646-258-4460', title: 'Licensed Real Estate Broker', role: 'BROKER' }) },
  },
}));
jest.mock('@/lib/auth', () => ({
  __esModule: true,
  requireAgentOrBroker: async () => ({ userId: mockActorId(), userType: 'agent', role: mockRole() }),
  isAuthError: () => false,
}));
jest.mock('@/lib/auth/readonly-guard', () => ({ __esModule: true, assertWriteAllowed: () => null }));
jest.mock('@/lib/email/sendgrid', () => ({ __esModule: true, sendEmail: (...a: unknown[]) => mockSendEmail(...a) }));
jest.mock('@/lib/compliance/rls-enforcement', () => ({
  __esModule: true,
  scanRecordForFairHousing: (a: unknown) => mockFhScan(a),
}));
jest.mock('@/lib/compliance/gates', () => ({ __esModule: true, affirmPermission: (v: unknown) => v === true }));
jest.mock('@/lib/idx/trestle-mapper', () => ({
  __esModule: true,
  TERMINAL_STATUSES: new Set(['Closed', 'Cancelled', 'Expired', 'Withdrawn']),
  normalizeStandardStatus: (s: unknown) => String(s),
}));
jest.mock('@/lib/idx/db-to-public-dto', () => ({
  __esModule: true,
  dbListingToPublicDTO: (row: { features?: Record<string, unknown>; list_price?: number }) => ({
    moveInCosts: row.features?.MoveInCosts,
    moveInCostsAmount: row.features?.MoveInCostsAmount,
    moveInCostsComments: row.features?.MoveInCostsComments,
    tenantPaysDescription: row.features?.TenantPaysDescription,
    ongoingFees: row.features?.OngoingFees,
    additionalFeeYN: row.features?.AdditionalFeeYN,
    additionalFee: row.features?.AdditionalFee,
    additionalFeeDescription: row.features?.AdditionalFeeDescription,
    feeFrequency: row.features?.FeeFrequency,
    mlsId: 'SL-0004',
    url: '/listing/333-east-46th-street',
    listPrice: row.list_price ?? 765000,
    bedroomsTotal: 1,
    bathroomsFull: 1,
    livingArea: 860,
    propertyType: 'Condop',
    address: {
      streetNumber: '333',
      streetName: 'East 46th Street',
      unitNumber: '2G',
      neighborhood: 'Turtle Bay',
      city: 'New York',
    },
    // Photo-first from the shared resolver; a FloorPlan is present but must NEVER
    // become the hero or an additional photo.
    media: [
      { url: 'https://cdn/photo1.jpg', mediaType: 'Photo' },
      { url: 'https://cdn/floor.jpg', mediaType: 'FloorPlan' },
      { url: 'https://cdn/photo2.jpg', mediaType: 'Photo' },
    ],
  }),
}));

import { NextRequest } from 'next/server';
import { escapeHtml } from '@/lib/sanitize';
import { POST } from '../route';

/**
 * FIXTURE REALISM CORRECTION (2026-08-07).
 *
 * `rls_eligible` was `true` for SL-0004. That does not match the listing this
 * fixture represents, and it made these tests pass for the WRONG REASON: the
 * route used to exempt any `SL-`/`RL-` prefix from the IDX redistribution gates,
 * so an RLS-eligible row with `idx_display_yn: false` was sent anyway.
 *
 * SL-0004 is a WEBSITE-ONLY Mallan exclusive — non-RLS inventory. It is never
 * in the Cotality feed; the RLS copy of the same physical unit is RLS20093870.
 * app/listing/[...slug]/page.tsx treats SL-0004 the same way (Mallan's own
 * website-only exclusives show their address).
 *
 * With `rls_eligible: false` these tests now pass for the RIGHT reason —
 * SL-0004 is distributable because it is NOT RLS redistribution inventory, not
 * because its id happens to start with "SL-". The prefix carries no permission.
 *
 * The third-party case below overrides `listing_id` to `RLS20093870` (the
 * Cotality feed copy of the SAME unit) and sets `rls_eligible: true`, so it is
 * correctly gated.
 */
const baseRow = {
  id: 10, listing_id: 'SL-0004', status: 'Active',
  owner_opt_out: false, participant_only: false,
  idx_display_yn: false, internet_entire_listing_display_yn: null,
  agent_id: 5, owner_client_id: null, rls_eligible: false,
};

function post(body: Record<string, unknown>): NextRequest {
  return new NextRequest('https://mallan.nyc/api/crm/listing-campaigns', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  mockFindUnique.mockReset().mockResolvedValue({ ...baseRow });
  mockLeadFindMany.mockReset().mockResolvedValue([]);
  mockAuditFindMany.mockReset().mockResolvedValue([]);
  mockAuditFindFirst.mockReset().mockResolvedValue(null);
  mockRole.mockReturnValue('BROKER');
  mockActorId.mockReturnValue(1n);
  mockAuditCreate.mockReset().mockResolvedValue(undefined);
  mockFhScan.mockReset().mockReturnValue([]);
  mockSendEmail.mockReset().mockImplementation(async (_to, _s, _h, _u, opts) =>
    opts?.dryRun ? { success: true, _dryRun: true } : { success: true },
  );
  delete process.env.CAMPAIGN_LIVE_SEND_ENABLED;
});

describe('gate — Mallan CRM exclusive is NOT blocked by idx_display_yn', () => {
  it('preview succeeds for SL-0004 despite idx_display_yn=false, and heroes a PHOTO not the floor plan', async () => {
    const res = await POST(post({ listing_id: 'SL-0004', mode: 'preview' }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.html).toContain('333 East 46th Street');
    expect(json.html).toContain('765,000');
    expect(json.html).toContain('cdn/photo1.jpg'); // hero photo present
    // The FloorPlan may appear in its OWN section but never as the hero: the hero
    // photo must come before the floor plan in the document.
    expect(json.html.indexOf('cdn/photo1.jpg')).toBeLessThan(json.html.indexOf('cdn/floor.jpg'));
    expect(json.html).toContain('Floor Plan');
    expect(mockSendEmail).not.toHaveBeenCalled();  // preview never delivers
    expect(mockAuditCreate).not.toHaveBeenCalled();
  });

  it('renders computed investment metrics (cap rate, NOI, price/SF) from rent + maintenance', async () => {
    const res = await POST(post({ listing_id: 'SL-0004', mode: 'preview', currentRent: '$4,305/mo', maintenance: '$1,748.65/mo' }));
    const json = await res.json();
    // price 765000, rent 4,305/mo, maint 1,748.65/mo, 860 SF → light figures row shows:
    expect(json.html).toContain('4.0%');    // est. cap rate (NOI/price)
    expect(json.html).toContain('860 SF');  // interior square footage (SL-0004 actual)
  });
});

describe('output escaping — no HTML injection via agent-composed fields', () => {
  it('escapes a <script> payload in the intro instead of rendering it raw', async () => {
    const res = await POST(post({ listing_id: 'SL-0004', mode: 'preview', intro: '<script>alert(1)</script>' }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.html).not.toContain('<script>alert(1)</script>');
    expect(json.html).toContain(escapeHtml('<script>alert(1)</script>'));
  });
});

describe('gate — hard blockers still fail closed', () => {
  it('blocks when owner_opt_out is true', async () => {
    mockFindUnique.mockResolvedValue({ ...baseRow, owner_opt_out: true });
    const res = await POST(post({ listing_id: 'SL-0004', mode: 'preview' }));
    expect(res.status).toBe(422);
    expect((await res.json()).gate_blocks).toContain('owner_opt_out');
  });

  it('blocks a terminal status', async () => {
    mockFindUnique.mockResolvedValue({ ...baseRow, status: 'Closed' });
    const res = await POST(post({ listing_id: 'SL-0004', mode: 'preview' }));
    expect(res.status).toBe(422);
    expect((await res.json()).gate_blocks.join(',')).toContain('terminal_status');
  });

  it('blocks a THIRD-PARTY IDX listing when idx_display_yn is not affirmed', async () => {
    // RLS20093870 is the Cotality feed copy of the SAME physical unit as SL-0004, and
    // it IS RLS inventory — so it must carry rls_eligible: true here.
    mockFindUnique.mockResolvedValue({
      ...baseRow,
      listing_id: 'RLS20093870',
      rls_eligible: true,
    });
    const res = await POST(post({ listing_id: 'RLS20093870', mode: 'preview' }));
    expect(res.status).toBe(422);
    expect((await res.json()).gate_blocks).toContain('idx_display_yn');
  });

  /**
   * THE DEFECT THIS ROUTE USED TO HAVE.
   *
   * An `SL-`/`RL-` prefix previously exempted a listing from BOTH IDX
   * redistribution gates. An RLS-ELIGIBLE Mallan exclusive with
   * `idx_display_yn: false` was therefore distributable. A prefix is
   * provenance, not permission — the RLS gates must bind whenever the row is
   * RLS-backed, whatever its id looks like.
   */
  it('blocks an RLS-ELIGIBLE SL- exclusive when idx_display_yn is not affirmed', async () => {
    mockFindUnique.mockResolvedValue({
      ...baseRow,
      listing_id: 'SL-0007',
      rls_eligible: true,        // RLS-backed despite the SL- prefix
      idx_display_yn: false,
    });
    const res = await POST(post({ listing_id: 'SL-0007', mode: 'preview' }));
    expect(res.status).toBe(422);
    expect((await res.json()).gate_blocks).toContain('idx_display_yn');
  });

  it('blocks an RLS-ELIGIBLE RL- exclusive when internet_entire_listing_display_yn is not affirmed', async () => {
    mockFindUnique.mockResolvedValue({
      ...baseRow,
      listing_id: 'RL-0007',
      rls_eligible: true,
      idx_display_yn: true,
      internet_entire_listing_display_yn: null,   // fail-closed
    });
    const res = await POST(post({ listing_id: 'RL-0007', mode: 'preview' }));
    expect(res.status).toBe(422);
    expect((await res.json()).gate_blocks).toContain(
      'internet_entire_listing_display_yn',
    );
  });
});

describe('Fair Housing scan', () => {
  it('returns 422 when a violation is found, before any send', async () => {
    mockFhScan.mockReturnValue([{ field: 'intro', severity: 'hard' }]);
    const res = await POST(post({ listing_id: 'SL-0004', mode: 'preview', intro: 'perfect for families' }));
    expect(res.status).toBe(422);
    expect((await res.json()).fair_housing_violations[0].field).toBe('intro');
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});

describe('recipient counts + dry-run send', () => {
  const recips = [
    { email: 'a@x.com', name: 'A' },
    { email: 'b@x.com', name: 'B' },
    { email: 'A@X.com', name: 'dup' }, // duplicate (case-insensitive)
    { email: 'not-an-email', name: 'bad' },
  ];

  it('dry-run delivers nothing, counts correctly, and writes grouped audit rows', async () => {
    const res = await POST(post({ listing_id: 'SL-0004', mode: 'dry_run', recipients: recips }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.counts).toMatchObject({ received: 4, valid: 2, duplicate: 1, invalid: 1, suppressed: 0, deliverable: 2 });
    expect(json.result).toEqual({ sent: 0, failed: 0, skipped: 2 }); // dry-run → skipped
    expect(json.campaign_id).toBeTruthy();
    // sendEmail called per deliverable, always with dryRun:true (no real delivery)
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
    expect(mockSendEmail.mock.calls[0][4]).toMatchObject({ dryRun: true });
    // audit: campaign_started + 2 per-recipient + campaign_completed = 4, all tagged campaign_id
    expect(mockAuditCreate).toHaveBeenCalledTimes(4);
    const actions = mockAuditCreate.mock.calls.map((c) => (c[0] as { data: { action: string } }).data.action);
    expect(actions).toEqual(['email:campaign_started', 'email:skipped', 'email:skipped', 'email:campaign_completed']);
  });

  it('excludes suppressed (unsubscribed) recipients from the deliverable count', async () => {
    mockLeadFindMany.mockResolvedValue([{ email: 'b@x.com', last_unsubscribe_at: new Date() }]);
    const res = await POST(post({ listing_id: 'SL-0004', mode: 'dry_run', recipients: recips }));
    const json = await res.json();
    expect(json.counts).toMatchObject({ suppressed: 1, deliverable: 1 });
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });
});

describe('live send is fail-closed', () => {
  it('refuses live mode unless CAMPAIGN_LIVE_SEND_ENABLED is set', async () => {
    const res = await POST(post({
      listing_id: 'SL-0004', mode: 'live', confirmedCount: 2,
      recipients: [{ email: 'a@x.com', name: 'A' }, { email: 'b@x.com', name: 'B' }],
    }));
    expect(res.status).toBe(403);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('rejects a confirmedCount mismatch even when enabled', async () => {
    process.env.CAMPAIGN_LIVE_SEND_ENABLED = 'true';
    const res = await POST(post({
      listing_id: 'SL-0004', mode: 'live', confirmedCount: 99,
      recipients: [{ email: 'a@x.com', name: 'A' }, { email: 'b@x.com', name: 'B' }],
    }));
    expect(res.status).toBe(409);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});

describe('Codex #505 fixes — authenticated sender + no hard-coded defaults', () => {
  it('derives sender identity from the authenticated agent, ignoring spoofable body fields', async () => {
    const res = await POST(post({
      listing_id: 'SL-0004', mode: 'preview',
      agentName: 'Spoofed Person', agentEmail: 'spoof@evil.com', agentPhone: '000-000-0000',
    }));
    const json = await res.json();
    expect(json.html).toContain('Maya Allan');       // from the mocked authenticated agent
    expect(json.html).toContain('maya@mallan.nyc');
    expect(json.html).not.toContain('Spoofed Person');
    expect(json.html).not.toContain('spoof@evil.com');
  });

  it('a blank compose injects NO hard-coded 333 E 46th facts (no false facts on other listings)', async () => {
    const res = await POST(post({ listing_id: 'SL-0004', mode: 'preview' })); // no copy fields supplied
    const json = await res.json();
    expect(json.html).not.toContain('August 14, 2027');   // was a baked-in default lease date
    expect(json.html).not.toContain('roof deck');          // was a baked-in default amenity
    expect(json.html).not.toContain('Low closing costs');  // was a baked-in default bullet
    expect(json.html).not.toContain('no board interview'); // was a baked-in default hook
  });
});

describe('SL-0004 listing profile — approved #2G copy renders end-to-end', () => {
  const profile = {
    intro: 'Condo rules with co-op economics — lease from day one, no board interview.',
    benefitBullets: [
      'Leased — tenant in place paying $4,305/month through August 14, 2027 (4% cap), and open to renewing',
      'Low closing costs — all-cash closing runs about $7,000 for this condop vs about $12,000 for a comparable condo (roughly $5,000 less)',
    ],
    purchaseStructure: 'Condop ownership with no board interview. The sale is subject to the building’s Right of First Refusal and issuance of the applicable waiver.',
    locationBlurb: 'Full-service building — 24-hour doorman, live-in superintendent, laundry, and a roof deck\nHeart of Midtown East — steps to the United Nations, transportation, and shopping',
    maintenance: '$1,748.65/mo', currentRent: '$4,305/mo', leaseExpiration: 'August 14, 2027',
  };
  const facts = ['August 14, 2027', 'Right of First Refusal', 'no board interview', 'roof deck',
    'Low closing costs', '$1,748.65', '$4,305', 'United Nations'];

  it('preview contains every approved fact', async () => {
    const json = await (await POST(post({ listing_id: 'SL-0004', mode: 'preview', ...profile }))).json();
    facts.forEach((f) => expect(json.html).toContain(f));
  });

  it('dry-run renders the same approved content (and delivers nothing)', async () => {
    const res = await POST(post({ listing_id: 'SL-0004', mode: 'dry_run', ...profile, recipients: [{ email: 'a@x.com', name: 'A' }] }));
    const json = await res.json();
    expect(json.result).toEqual({ sent: 0, failed: 0, skipped: 1 });
    // the html passed to sendEmail carries the approved facts
    const htmlSent = mockSendEmail.mock.calls[0][2] as string;
    facts.forEach((f) => expect(htmlSent).toContain(f));
  });
});

describe('sale and rental listing email variants', () => {
  it('uses the stored rental side even when the caller requests investor copy', async () => {
    mockFindUnique.mockResolvedValue({ ...baseRow, listing_id: 'RL-TEST', listing_type: 'rent' });
    const res = await POST(post({ listing_id: 'RL-TEST', mode: 'preview', campaign_style: 'investor',
      headline: 'Rental showing information', currentRent: '$4,300', leaseExpiration: 'Do not print this', maintenance: '$1,000' }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.listing).toMatchObject({ listing_type: 'rent', campaign_style: 'rental' });
    expect(json.html).toContain('Monthly Rent');
    expect(json.html).toContain('Rental showing information');
    expect(json.html).toContain('/mo');
    expect(json.html).not.toMatch(/1031|Cap Rate|investor-calculator|Do not print this|Purchase Structure/);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it('renders recorded rental disclosures, ignoring user-supplied campaign fee values', async () => {
    const fees={AdditionalFeeYN:true,MoveInCostsAmount:200,MoveInCostsComments:'Recorded move-in charges',TenantPaysDescription:'Tenant-paid fees as disclosed',OngoingFees:'Recorded ongoing charge'};
    mockFindUnique.mockResolvedValue({...baseRow,listing_id:'RL-TEST',listing_type:'rent',features:fees,raw_data:fees});
    const res=await POST(post({listing_id:'RL-TEST',mode:'preview',rentalFeeDetails:[{label:'fake',value:'Invented charge'}]}));
    expect(res.status).toBe(200);
    const html=(await res.json()).html;
    expect(html).toContain('Rental Fees &amp; Disclosures');
    expect(html).toContain('$200.00');
    expect(html).toContain('Recorded move-in charges');
    expect(html).toContain('Recorded ongoing charge');
    expect(html).not.toContain('Invented charge');
  });
  it('blocks flagged rental fees with no disclosure, including when a saved fee fails to reach the public DTO', async () => {
    mockFindUnique.mockResolvedValue({...baseRow,listing_id:'RL-TEST',listing_type:'rent',features:{AdditionalFeeYN:true},raw_data:{AdditionalFeeYN:true}});
    const missing=await POST(post({listing_id:'RL-TEST',mode:'preview'}));
    expect(missing.status).toBe(422);
    expect((await missing.json()).code).toBe('FARE_FEE_DISCLOSURE');
    mockFindUnique.mockResolvedValue({...baseRow,listing_id:'RL-TEST',listing_type:'rent',features:{},raw_data:{AdditionalFeeYN:true,MoveInCostsAmount:200}});
    expect((await POST(post({listing_id:'RL-TEST',mode:'preview'}))).status).toBe(422);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it('does not distribute an unpublished listing', async () => {
    process.env.CAMPAIGN_LIVE_SEND_ENABLED='true';
    mockFindUnique.mockResolvedValue({...baseRow,status:'Incomplete'});
    const body={listing_id:'SL-0004',recipients:[{email:'a@x.com'}]};
    const preview=await (await POST(post({...body,mode:'preview'}))).json();
    const live=await POST(post({...body,mode:'live',review_id:preview.review_id,review_key:preview.review_key,confirmedCount:1}));
    expect(live.status).toBe(422);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it('supports ordinary sale copy without implying a 1031 or investment opportunity', async () => {
    const res = await POST(post({ listing_id: 'SL-0004', mode: 'preview', campaign_style: 'sale' }));
    const json = await res.json();
    expect(json.listing).toMatchObject({ listing_type: 'sale', campaign_style: 'sale' });
    expect(json.html).toContain('Property for Sale');
    expect(json.html).not.toMatch(/1031|Cap Rate|investor-calculator/);
  });
});

describe('reviewed listing campaign boundary', () => {
  it('enforces opt-outs of imported non-Lead addresses in preview and dry run', async () => {
    mockAuditFindMany.mockResolvedValue([{ entity_id: 'b@x.com', created_at: new Date() }]);
    const res = await POST(post({ listing_id: 'SL-0004', mode: 'preview', recipients: [{email:'a@x.com'}, {email:'b@x.com'}] }));
    expect(res.status).toBe(200);
    expect((await res.json()).review_recipients.map((r: { email: string }) => r.email)).toEqual(['a@x.com']);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it('rejects other agents and source-owned live marketing', async () => {
    mockRole.mockReturnValue('AGENT');
    const denied = await POST(post({ listing_id: 'SL-0004', mode: 'preview' }));
    expect(denied.status).toBe(403);
    mockRole.mockReturnValue('BROKER');
    mockFindUnique.mockResolvedValue({ ...baseRow, listing_id: 'RLS1234', rls_eligible:true, idx_display_yn:true, internet_entire_listing_display_yn:true });
    expect((await POST(post({ listing_id:'RLS1234', mode:'dry_run', recipients:[{email:'a@x.com'}] }))).status).toBe(403);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it('rejects a recipient substitution with the same count and a replay of a registered live run', async () => {
    process.env.CAMPAIGN_LIVE_SEND_ENABLED = 'true';
    const body = { listing_id:'SL-0004', recipients:[{email:'a@x.com'}] };
    const preview = await (await POST(post({ ...body, mode:'preview' }))).json();
    const changed = await POST(post({ ...body, mode:'live', recipients:[{email:'b@x.com'}], confirmedCount:1, review_id:preview.review_id, review_key:preview.review_key }));
    expect(changed.status).toBe(409);
    mockAuditFindFirst.mockResolvedValue({ id: 3n });
    const replay = await POST(post({ ...body, mode:'live', confirmedCount:1, review_id:preview.review_id, review_key:preview.review_key }));
    expect(replay.status).toBe(409);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});

describe('bounded live campaign identity and continuation', () => {
  function journal() {
    const events: Array<{ id: bigint; action: string; entity_id: string; changes: Record<string, unknown> }> = [];
    mockAuditCreate.mockImplementation(async (arg: unknown) => {
      const data = (arg as {data: Omit<(typeof events)[number], "id">}).data;
      const row = {...data, id: BigInt(events.length + 1)};
      events.push(row);
      return row;
    });
    mockAuditFindFirst.mockImplementation(async ({where}: {where:{action:string; entity_id:string; changes:{path:string[];equals:unknown}}}) =>
      events.slice().reverse().find(e => e.action === where.action && e.entity_id === where.entity_id && e.changes[where.changes.path[0]] === where.changes.equals) || null);
    return events;
  }
  it('resumes only a confirmed next chunk, records a single completed campaign, and permits a fresh identical review', async () => {
    process.env.CAMPAIGN_LIVE_SEND_ENABLED = 'true';
    const events = journal();
    const body = { listing_id:'SL-0004', recipients:Array.from({length:11},(_,i)=>({email:`r${String(i).padStart(2,'0')}@x.com`})) };
    const preview = await (await POST(post({...body,mode:'preview'}))).json();
    const live = {...body,mode:'live',review_id:preview.review_id,review_key:preview.review_key,confirmedCount:11};
    const first = await (await POST(post(live))).json();
    expect(first.progress).toEqual({processed:10,total:11,next_offset:10,complete:false});
    expect(mockSendEmail).toHaveBeenCalledTimes(10);
    const resume = await (await POST(post({...body,mode:'preview'}))).json();
    expect(resume).toMatchObject({review_id:preview.review_id,resume_offset:10,prior_result:{sent:10,failed:0,skipped:0}});
    const changed = await (await POST(post({...body,subject:'A changed subject',mode:'preview'}))).json();
    expect(changed.live_blocked_reason).toBeTruthy();
    expect((await POST(post(live))).status).toBe(409);
    const final = await (await POST(post({...live,batch_offset:10}))).json();
    expect(final.progress).toEqual({processed:11,total:11,next_offset:11,complete:true});
    expect(final.result).toEqual({sent:11,failed:0,skipped:0});
    expect(mockSendEmail).toHaveBeenCalledTimes(11);
    expect(events.filter(e=>e.action==='email:campaign_completed')).toHaveLength(1);
    expect(events.filter(e=>e.action==='email:campaign_batch_completed')).toHaveLength(2);
    expect((await POST(post(live))).status).toBe(409);
    const fresh = await (await POST(post({...body,mode:'preview'}))).json();
    expect(fresh.review_id).not.toBe(preview.review_id);
    expect(fresh.live_blocked_reason).toBeNull();
    const again = await POST(post({...live,review_id:fresh.review_id,review_key:fresh.review_key}));
    expect(again.status).toBe(200);
    expect((await again.json()).progress).toMatchObject({processed:10,complete:false});
  },15000);
  it('does not repeat an unconfirmed batch or start changed content over an unfinished run', async () => {
    process.env.CAMPAIGN_LIVE_SEND_ENABLED = 'true';
    const events = journal();
    const body = {listing_id:'SL-0004',recipients:[{email:'a@x.com'}]};
    const preview = await (await POST(post({...body,mode:'preview'}))).json();
    const live = {...body,mode:'live',review_id:preview.review_id,review_key:preview.review_key,confirmedCount:1};
    mockSendEmail.mockRejectedValueOnce(new Error('transport outcome unknown'));
    await expect(POST(post(live))).rejects.toThrow('transport outcome unknown');
    expect(events.some(e=>e.action==='email:campaign_batch_started')).toBe(true);
    expect(events.some(e=>e.action==='email:campaign_batch_completed')).toBe(false);
    const changed = await (await POST(post({...body,mode:'preview',subject:'Changed subject'}))).json();
    expect(changed.live_blocked_reason).toBeTruthy();
    expect((await POST(post({...live,subject:'Changed subject',review_id:changed.review_id,review_key:changed.review_key}))).status).toBe(409);
    expect((await POST(post(live))).status).toBe(409);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });
  it('treats a sanitized SMTP adapter exception as uncertain, not confirmed non-delivery', async () => {
    process.env.CAMPAIGN_LIVE_SEND_ENABLED='true';
    const events=journal();
    const body={listing_id:'SL-0004',recipients:[{email:'a@x.com'},{email:'b@x.com'}]};
    const preview=await (await POST(post({...body,mode:'preview'}))).json();
    const live={...body,mode:'live',review_id:preview.review_id,review_key:preview.review_key,confirmedCount:2};
    mockSendEmail.mockResolvedValueOnce({success:false,error:'SMTP send failed'});
    expect((await POST(post(live))).status).toBe(503);
    expect(events.some(e=>e.action==='email:outcome_unverified')).toBe(true);
    expect(events.some(e=>e.action==='email:campaign_completed')).toBe(false);
    expect((await POST(post(live))).status).toBe(409);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });
  it('recovers the exact recorded review and original content after an already-processed recipient unsubscribes', async () => {
    process.env.CAMPAIGN_LIVE_SEND_ENABLED='true';
    journal();
    const body={listing_id:'SL-0004',subject:'Reviewed custom subject',intro:'Approved custom introduction',recipients:Array.from({length:11},(_,i)=>({email:`r${String(i).padStart(2,'0')}@x.com`}))};
    const preview=await (await POST(post({...body,mode:'preview'}))).json();
    const live={...body,mode:'live',review_id:preview.review_id,review_key:preview.review_key,confirmedCount:11};
    expect((await POST(post(live))).status).toBe(200);
    mockAuditFindMany.mockResolvedValue([{entity_id:'r00@x.com',created_at:new Date()}]);
    const reopened=await (await POST(post({listing_id:body.listing_id,mode:'preview'}))).json();
    expect(reopened.resume_offer).toEqual({review_id:preview.review_id,processed:10,total:11});
    const restored=await (await POST(post({listing_id:body.listing_id,mode:'preview',resume_review_id:preview.review_id}))).json();
    expect(restored).toMatchObject({review_id:preview.review_id,review_key:preview.review_key,resume_offset:10,
      reviewed_compose:{subject:body.subject,intro:body.intro},counts:{suppressed:1}});
    expect(restored.review_recipients).toHaveLength(11);
    const done=await (await POST(post({...restored.reviewed_compose,listing_id:body.listing_id,mode:'live',
      audience_source:restored.audience_source,recipients:restored.review_recipients,review_id:restored.review_id,
      review_key:restored.review_key,confirmedCount:11,batch_offset:restored.resume_offset}))).json();
    expect(done.result).toEqual({sent:11,failed:0,skipped:0});
    expect(done.progress.complete).toBe(true);
    expect(mockSendEmail.mock.calls.map(c=>c[0]).filter(email=>email==='r00@x.com')).toHaveLength(1);
    expect(mockSendEmail).toHaveBeenCalledTimes(11);
  },12000);
  it('does not expose a private pending review to another sender or resume stale listing facts', async () => {
    process.env.CAMPAIGN_LIVE_SEND_ENABLED='true';
    journal();
    const body={listing_id:'SL-0004',recipients:Array.from({length:11},(_,i)=>({email:`r${String(i).padStart(2,'0')}@x.com`}))};
    const preview=await (await POST(post({...body,mode:'preview'}))).json();
    expect((await POST(post({...body,mode:'live',review_id:preview.review_id,review_key:preview.review_key,confirmedCount:11}))).status).toBe(200);
    mockActorId.mockReturnValue(2n);
    const other=await (await POST(post({listing_id:body.listing_id,mode:'preview'}))).json();
    expect(other.resume_offer).toBeNull();
    expect(other.review_recipients).toHaveLength(0);
    expect((await POST(post({listing_id:body.listing_id,mode:'preview',resume_review_id:preview.review_id}))).status).toBe(409);
    mockActorId.mockReturnValue(1n);
    mockFindUnique.mockResolvedValue({...baseRow,list_price:800000});
    expect((await POST(post({listing_id:body.listing_id,mode:'preview',resume_review_id:preview.review_id}))).status).toBe(409);
    expect(mockSendEmail).toHaveBeenCalledTimes(10);
  },12000);
  it('skips an address that unsubscribed between confirmed batches', async () => {
    process.env.CAMPAIGN_LIVE_SEND_ENABLED = 'true';
    journal();
    const body = {listing_id:'SL-0004',recipients:Array.from({length:11},(_,i)=>({email:`r${String(i).padStart(2,'0')}@x.com`}))};
    const preview = await (await POST(post({...body,mode:'preview'}))).json();
    const live = {...body,mode:'live',review_id:preview.review_id,review_key:preview.review_key,confirmedCount:11};
    expect((await POST(post(live))).status).toBe(200);
    mockAuditFindMany.mockResolvedValue([{entity_id:'r10@x.com',created_at:new Date()}]);
    const resumed = await (await POST(post({...live,batch_offset:10}))).json();
    expect(resumed.result).toEqual({sent:10,failed:0,skipped:1});
    expect(resumed.progress.complete).toBe(true);
    expect(mockSendEmail).toHaveBeenCalledTimes(10);
  },12000);
});
