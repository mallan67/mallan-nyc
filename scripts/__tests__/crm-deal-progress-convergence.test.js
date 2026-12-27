// Actual CRM source executed with isolated APIs: no DB, provider, email or deployment.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');
const read = (file) => fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');
const quiet = { log() {}, warn() {}, error() {} };
const clone = (value) => JSON.parse(JSON.stringify(value));

function formHarness(side, priorStorage) {
  const cap = side[0].toUpperCase() + side.slice(1);
  const fields = new Map(), storage = priorStorage || new Map(), records = new Map(), calls = [], toasts = [];
  const field = (key) => {
    if (!fields.has(key)) fields.set(key, {
      value: '', textContent: '', disabled: false, readOnly: false, dataset: {}, style: {},
      classList: { add() {}, remove() {}, toggle() {} }, querySelectorAll: () => [],
    });
    return fields.get(key);
  };
  let next = 100, createFailure;
  const api = {
    user: { id: '1' },
    deals: {
      create: async (payload) => {
        calls.push(['create', clone(payload)]);
        if (createFailure === 422) throw Object.assign(new Error('Refused'), { status: 422 });
        const record = { ...clone(payload), id: String(next++), agent_id: '1' };
        records.set(record.id, record);
        if (createFailure === 500) throw Object.assign(new Error('Response lost after save'), { status: 500 });
        return { id: record.id, status: record.status };
      },
      get: async (id) => records.get(String(id)),
      update: async (id, payload) => {
        calls.push(['update', String(id), clone(payload)]);
        const d = records.get(String(id)); Object.assign(d, clone(payload)); return { id: d.id, status: d.status };
      },
      updateStatus: async (id, status) => {
        calls.push(['transition', String(id), status]);
        records.get(String(id)).status = status;
        return { id: String(id), status };
      },
    },
  };
  const context = vm.createContext({
    console: quiet, showToast() {}, MallanAPI: api, confirm: () => true,
    document: { getElementById: field, querySelectorAll: () => [], querySelector: () => ({ checked: true }), addEventListener() {} },
    sessionStorage: { getItem: (k) => storage.get(k) || null, setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) },
  });
  context.window = context;
  const html = read('public/crm/' + side.toUpperCase() + '-DEAL-FORM.html');
  const inline = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi)].at(-1)[1];
  vm.runInContext(inline, context);
  context.showToast = (message, type) => toasts.push([message, type]);
  context['add' + cap + 'HistoryEntry'] = () => {};
  const values = side === 'buyer' ? {
    buyerStreetAddress: 'Synthetic sale address', buyerUnitNumber: '4A', buyerClientName: 'Synthetic Client',
    buyerListPrice: '800000', buyerContractDate: '2026-12-02', buyerCloseDate: '2026-12-12',
    commBuyerName: 'Synthetic Client', commBuyerFinalPrice: '800000', commBuyerTotalPct: '4',
    commBuyerOurSidePct: '50', commBuyerAgentSplitPct: '60', commBuyerClosingDate: '2026-12-12',
  } : {
    tenantStreetAddress: 'Synthetic rental address', tenantUnitNumber: '8B', tenantClientName: 'Synthetic Client',
    tenantListRent: '4500', tenantContractDate: '2026-12-02', tenantCloseDate: '2026-12-12',
    commTenantName: 'Synthetic Client', commTenantFinalRent: '4500', commTenantBasis: 'months',
    commTenantCommValue: '1', commTenantOurSidePct: '50', commTenantAgentSplitPct: '60',
    commTenantLeaseStart: '2027-01-01',
  };
  const populate = () => { for (const [key, value] of Object.entries(values)) field(key).value = value; };
  populate();
  return { field, storage, records, calls, toasts, context, populate,
    save: (draft) => context['submit' + cap + 'Deal'](draft),
    request: () => context['submit' + cap + 'CommissionRequest'](),
    reload: () => context['check' + cap + 'CommStatus'](),
    pointer: () => JSON.parse(storage.get(side + 'DealRecord') || '{}'),
    fail: (status) => { createFailure = status; },
  };
}

for (const side of ['buyer', 'tenant']) {
  test(side + ': header, commission, and resubmission write one Deal; reload reads server status', async () => {
    const h = formHarness(side);
    await h.save(true);
    const id = h.pointer().dbId;
    assert.ok(id);
    assert.equal(h.pointer().status, 'draft');
    await h.request();
    assert.equal(h.pointer().dbId, id);
    assert.equal(h.records.get(id).status, 'submitted');
    assert.equal(h.calls.filter(c => c[0] === 'create').length, 1);
    assert.equal(h.storage.has(side + 'CommRequest'), false);
    assert.match(h.records.get(id).property_address, /, Unit /);
    assert.equal(h.records.get(id).price_usd, side === 'buyer' ? 800000 : 4500);
    h.records.get(id).status = 'rejected';
    await h.request();
    assert.equal(h.records.get(id).status, 'submitted');
    assert.deepEqual(h.calls.at(-1), ['transition', id, 'submitted']);
    h.field(side + 'StreetAddress').value = '';
    h.field(side + 'UnitNumber').value = '';
    h.field(side + 'ClientName').value = '';
    await h.reload();
    assert.match(h.field(side + 'SavedDealStatus').textContent, /submitted/);
    assert.equal(h.field(side + 'ClientName').value, 'Synthetic Client');
    assert.equal(h.field('sidebarTab7').disabled, false);
    assert.equal(h.field(side + 'DealStatus').value, '');
    h.field(side + 'ClientName').value = 'Different client';
    await h.save(true);
    assert.equal(h.calls.filter(c => c[0] === 'create').length, 1);
    assert.match(h.toasts.at(-1)[0], /already exists/);
    h.field(side + 'ClientName').value = 'Synthetic Client';
    h.records.get(id).status = 'approved';
    const count = h.calls.length;
    await h.request();
    assert.equal(h.calls.length, count);
  });
  test(side + ': a lost create response is not permission to create another Deal', async () => {
    const h = formHarness(side);
    h.fail(500);
    await h.save(true);
    await h.save(true);
    assert.equal(h.calls.filter(c => c[0] === 'create').length, 1);
    assert.equal(h.pointer().pendingCreate, true);
    assert.equal(h.records.size, 1);
  });
  test(side + ': explicit refusal permits retry; legacy orphan cannot create blindly', async () => {
    const h = formHarness(side);
    h.fail(422);
    await h.save(true);
    assert.equal(h.storage.has(side + 'DealRecord'), false);
    h.fail(null);
    await h.save(true);
    assert.equal(h.records.size, 1);
    const legacy = formHarness(side, new Map([[side + 'CommRequest', '{"status":"paid","dbId":"50"}']]));
    await legacy.save(true);
    assert.equal(legacy.calls.length, 0);
  });
}

function panelHarness() {
  let role = 'BROKER', owner = '1', route = '/ops/deals', fail = false, documentFail = false;
  const container = { innerHTML: '' }, calls = [], notices = [];
  const deals = [
    { id: '10', agent_id: '1', agent: { full_name: 'Broker One' }, representation_code: 'buyer', property_address: 'Synthetic sale', status: 'submitted', price_usd: 800000,
      agent_fee_usd: 12000, company_fee_usd: 12000, commission_payments: [{ id: '71', payment_type: 'agent_split', amount: 12000, status: 'paid', date: '2026-12-03' }] },
    { id: '11', agent_id: '2', agent: { full_name: 'Agent Two' }, representation_code: 'tenant', property_address: 'Synthetic rental', status: 'draft', commission_payments: [] },
  ];
  const context = vm.createContext({
    console: quiet, confirm: () => true,
    document: { createElement: () => ({ textContent: '', get innerHTML() { return String(this.textContent).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); } }) },
    CRM: { getContent: () => container, setPanelTitle() {}, toast: (...args) => notices.push(args) },
    Store: { getEffectiveAgentId: () => owner },
    Router: { currentPath: () => route },
    Permissions: { canSeeBrokerConsole: () => role === 'BROKER', isImpersonating: () => false, can: () => true },
    UI: { loading: () => 'Loading', emptyState: (_icon, title) => title },
    MallanAPI: {
      deals: {
        list: async (params) => {
          calls.push(['list', clone(params)]);
          if (fail) throw new Error('Unavailable');
          const result = deals.filter(d => (!params.agent_id || params.agent_id === d.agent_id) && (!params.status || params.status === d.status));
          return { deals: result.slice(params.offset || 0, (params.offset || 0) + (params.limit || 50)), total: result.length };
        },
        get: async (id) => deals.find(d => d.id === id),
        updateStatus: async (id, status) => {
          calls.push(['transition', id, status]);
          deals.find(d => d.id === id).status = status; return { id, status };
        },
      },
      _fetch: async (url) => {
        calls.push(['fetch', url]);
        if (documentFail) throw new Error('Document access unavailable');
        return { items: [{ id: '88', agent_id: '1', deal_id: '10', name: 'Synthetic contract', doc_type: 'contract', status: 'signed' }], total: 1 };
      },
    },
  });
  context.window = context;
  vm.runInContext(read('public/crm/js/dashboard/utils.js'), context);
  vm.runInContext(read('public/crm/js/dashboard/panels.js'), context);
  return { context, container, calls, deals, notices, open: async (options, pathname) => {
    route = pathname || '/ops/deals'; await context.Panels.dealsCommissions(options);
  }, impersonate: () => { role = 'AGENT'; owner = '2'; }, fail: () => { fail = true; }, failDocuments: () => { documentFail = true; } };
}

test('deal list, detail, actual request transition, scoped producer and error use the same renderer', async () => {
  const h = panelHarness();
  await h.open();
  assert.match(h.container.innerHTML, /Buyer · Sale/);
  assert.match(h.container.innerHTML, /Tenant · Rental/);
  assert.match(h.container.innerHTML, /Not recorded/);
  assert.match(h.container.innerHTML, /No payment records/);
  assert.doesNotMatch(h.container.innerHTML, /Mark Paid|\$0\.00/);
  await h.open({ dealId: '10' }, '/ops/deals/record/10');
  assert.match(h.container.innerHTML, /Synthetic contract/);
  assert.ok(h.calls.some(c => c[0] === 'fetch' && c[1].includes('deal_id=10')));
  await h.context.Panels._transitionDealProgress('10', 'approved');
  assert.equal(h.deals[0].status, 'approved');
  assert.match(h.container.innerHTML, /Request approved/);
  assert.doesNotMatch(h.container.innerHTML, /Mark Paid/);
  h.failDocuments();
  await h.open({ dealId: '10' }, '/ops/deals/record/10');
  assert.match(h.container.innerHTML, /Document access unavailable/);
  h.impersonate();
  await h.open({ dealId: '10' }, '/ops/deals/record/10');
  assert.match(h.container.innerHTML, /Unable to load deal progress/);
  assert.doesNotMatch(h.container.innerHTML, /Synthetic sale/);
  await h.open({ agentId: '1' }, '/ops/deals/agent/1');
  assert.match(h.container.innerHTML, /scope is not available/);
  await h.open();
  assert.match(h.container.innerHTML, /Synthetic rental/);
  assert.doesNotMatch(h.container.innerHTML, /Synthetic sale|Annual payment records/);
  h.fail();
  await h.open();
  assert.match(h.container.innerHTML, /Unable to load deal progress/);
  assert.doesNotMatch(h.container.innerHTML, /No deals in this selection/);
});

// Transpile these simple TS modules without replacing their actual functions.
// Dependencies are isolated at the boundary; no connection or write to Neon.
function tsExports(file, globals, names) {
  const code = stripTypeScriptTypes(read(file), { mode: 'strip' })
    .replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*;\s*/gm, '')
    .replace(/^export\s+(?=(async\s+)?function\s)/gm, '');
  const ctx = vm.createContext({ console: quiet, Date, ...globals });
  return vm.runInContext(code + '\n;({' + names.join(',') + '})', ctx);
}

test('database Deal reads enforce owner and exact bigint keys without expanding payment fields', async () => {
  const calls = [];
  const prisma = { deal: {
    findMany: async (query) => { calls.push(query); return [{ id: 10n, agent_id: 2n, commission_payments: [{ id: 71n, amount: 100, status: 'paid' }] }]; },
    count: async () => 1,
    findUnique: async (query) => { calls.push(query); return { id: query.where.id, agent_id: 2n }; },
    update: async (query) => { calls.push(query); return { id: query.where.id, status: 'draft' }; },
  } };
  const { serializeBigInts } = tsExports('lib/api/serialize.ts', {}, ['serializeBigInts']);
  const db = tsExports('lib/db/deals.ts', { prisma, serializeBigInts }, ['findDeals', 'findDealById', 'updateDeal']);
  const result = await db.findDeals({ role: 'AGENT', userId: 2n, agentId: 1n });
  assert.equal(calls[0].where.agent_id, 2n);
  assert.equal(result.deals[0].commission_payments[0].id, '71');
  assert.deepEqual(Object.keys(calls[0].include.commission_payments.select).sort(), ['amount','date','id','payment_type','status']);
  await db.findDeals({ role: 'BROKER', userId: 1n, agentId: 2n });
  assert.equal(calls.at(-1).where.agent_id, 2n);
  assert.equal(await db.findDealById('10oops'), null);
  const precise = '9007199254740993';
  assert.equal((await db.findDealById(precise)).id, precise);
  await db.updateDeal(10n, { status: 'submitted' }, 'draft');
  assert.equal(calls.at(-1).where.status, 'draft');
});

test('status API refuses agent approval, pseudo-paid status and stale review; broker approval records one real event', async () => {
  let auth = { role: 'AGENT', userId: 2n }, state = 'submitted', stale = false, events = 0, updates = 0;
  const json = (body, opts) => ({ body, status: (opts || {}).status || 200 });
  const prisma = { deal: {
    findUnique: async () => ({ id: 10n, agent_id: 2n, status: state }),
    updateMany: async (args) => { updates++; assert.equal(args.where.status, state); if (stale) return { count: 0 }; state = args.data.status; return { count: 1 }; },
  } };
  const api = tsExports('app/api/crm/deals/[id]/status/route.ts', {
    prisma, NextResponse: { json }, requireAgentOrBroker: async () => auth, isAuthError: () => false,
    assertWriteAllowed: () => null, logAuditEvent: async () => { events++; },
  }, ['PATCH']);
  const call = (status, id = '10') => api.PATCH({ json: async () => ({ status }), headers: { get: () => null } }, { params: Promise.resolve({ id }) });
  assert.equal((await call('approved')).status, 403);
  assert.equal((await call('paid')).status, 422);
  assert.equal((await call('approved', '10bad')).status, 400);
  auth = { role: 'BROKER', userId: 1n };
  stale = true;
  assert.equal((await call('approved')).status, 409);
  assert.equal(events, 0);
  stale = false;
  assert.equal((await call('approved')).body.status, 'approved');
  assert.equal(events, 1);
  assert.equal(updates, 2);
});

test('non-broker commission payment mutation is rejected before any ledger access', async () => {
  const forbidden = { status: 403 };
  const api = tsExports('app/api/crm/commissions/route.ts', {
    prisma: {}, assertWriteAllowed: () => null, requireBroker: async () => forbidden, isAuthError: v => v === forbidden,
  }, ['POST']);
  assert.equal(await api.POST({ json: async () => { throw new Error('must not read body'); } }), forbidden);
});
