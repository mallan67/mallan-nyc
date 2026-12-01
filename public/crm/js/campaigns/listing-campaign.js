// ═══════════════════════════════════════════════════════════════════════════
// LISTING EMAIL CAMPAIGN — create an investor / 1031 email FROM a listing.
//
// Flow (single modal, 3 steps):
//   1. Compose + live preview   → POST /api/crm/listing-campaigns  (mode:preview)
//   2. Recipients upload+review → POST /api/crm/listing-campaigns/recipients
//   3. Review + send            → POST /api/crm/listing-campaigns  (dry_run/test/live)
//
// All compliance gating (REBNY distribution gate, Fair Housing, suppression,
// fail-closed live send) is enforced SERVER-SIDE. This UI only composes, shows
// the review counts, and surfaces server errors. It never sends on its own and
// live delivery stays disabled until CAMPAIGN_LIVE_SEND_ENABLED is set.
// ═══════════════════════════════════════════════════════════════════════════

(function () {
  'use strict';

  var esc = (typeof escapeHtml === 'function')
    ? escapeHtml
    : function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };

  var state = null;

  // Listing-scoped campaign profiles — approved copy loaded as ACTUAL editable
  // values for that listing only. This is NOT a generic template default: other
  // listings get no profile (blank, editable) and never inherit this wording.
  var LISTING_PROFILES = {
    'SL-0004': {
      subject: 'Investment Opportunity — 333 East 46th Street, #2G',
      intro: 'Condo rules with co-op economics — lease from day one, no board interview.',
      bullets: 'Leased — tenant in place paying $4,305/month through August 14, 2027 (4% cap), and open to renewing\n'
             + 'Low closing costs — all-cash closing runs about $7,000 for this condop vs about $12,000 for a comparable condo (roughly $5,000 less)',
      purchaseStructure: 'Condop ownership with no board interview. The sale is subject to the building’s Right of First Refusal and issuance of the applicable waiver.',
      location: 'Full-service building — 24-hour doorman, live-in superintendent, laundry, and a roof deck\n'
              + 'Heart of Midtown East — steps to the United Nations, transportation, and shopping',
      maintenance: '$1,748.65/mo',
      currentRent: '$4,305/mo',
      leaseExpiration: 'August 14, 2027',
    },
  };

  function fresh(listingId) {
    var fields = {
      subject: '', headline: '', intro: '', bullets: '', location: '',
      maintenance: '', currentRent: '', leaseExpiration: '', purchaseStructure: '',
    };
    var profile = LISTING_PROFILES[listingId];
    if (profile) { for (var k in profile) if (Object.prototype.hasOwnProperty.call(profile, k)) fields[k] = profile[k]; }
    return {
      listingId: listingId,
      purpose: '',
      secondaryId: '',
      secondaryIntro: '',
      secondaryRent: '',
      secondaryMaintenance: '',
      secondaryLease: '',
      performance: null,
      testAvailable: false,
      testResult: null,
      step: 1,
      fields: fields,
      previewHtml: '',
      listingSummary: null,
      recipients: [],
      counts: null,
      sendResult: null,
      busy: false,
      error: '',
    };
  }

  // ─── Fetch helpers (same-origin, session cookie) ──────────────────────────
  function postJson(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(body),
    }).then(readResponse);
  }
  function postForm(path, formData) {
    return fetch(path, { method: 'POST', credentials: 'include', body: formData }).then(readResponse);
  }
  function readResponse(res) {
    return res.json().catch(function () { return {}; }).then(function (data) {
      if (!res.ok) {
        var msg = data.error || ('Request failed: ' + res.status);
        if (data.gate_blocks) msg += ' [gate: ' + data.gate_blocks.join(', ') + ']';
        if (data.fair_housing_violations) {
          msg += ' [Fair Housing: ' + data.fair_housing_violations.map(function (v) { return v.field; }).join(', ') + ']';
        }
        var e = new Error(msg); e.data = data; throw e;
      }
      return data;
    });
  }

  // ─── Public entry point (called from the listing detail action row) ───────
  window.openListingCampaign = function (listingId) {
    if (!listingId) { alert('This listing has no listing ID — cannot start a campaign.'); return; }
    state = fresh(listingId);
    mountModal();
    loadPreview();
  };

  function closeCampaign() {
    var m = document.getElementById('listingCampaignModal');
    if (m) m.remove();
    state = null;
  }
  window.closeListingCampaign = closeCampaign;

  function mountModal() {
    var existing = document.getElementById('listingCampaignModal');
    if (existing) existing.remove();
    var wrap = document.createElement('div');
    wrap.id = 'listingCampaignModal';
    wrap.className = 'fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 p-4';
    wrap.innerHTML =
      '<div class="bg-white rounded-xl shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden">' +
        '<div class="flex items-center justify-between px-5 py-3 border-b bg-gray-50">' +
          '<div class="flex items-center gap-2">' +
            '<i class="fas fa-paper-plane text-amber-600"></i>' +
            '<h2 class="font-bold text-sm">Listing Eblast — <span class="text-gray-500">' + esc(state.listingId) + '</span></h2>' +
          '</div>' +
          '<button onclick="closeListingCampaign()" class="text-gray-400 hover:text-gray-700"><i class="fas fa-times"></i></button>' +
        '</div>' +
        '<div id="lcSteps" class="px-5 pt-3"></div>' +
        '<div id="lcBody" class="px-5 py-4 overflow-y-auto flex-1"></div>' +
      '</div>';
    document.body.appendChild(wrap);
    render();
  }

  function stepBar() {
    var labels = ['1 · Compose', '2 · Recipients', '3 · Review & Send'];
    return '<div class="flex items-center gap-2 text-[11px] font-semibold mb-1">' +
      labels.map(function (l, i) {
        var active = state.step === (i + 1);
        var done = state.step > (i + 1);
        var cls = active ? 'bg-amber-600 text-white' : (done ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-500');
        return '<span class="px-2.5 py-1 rounded ' + cls + '">' + l + '</span>';
      }).join('<span class="text-gray-300">→</span>') + '</div>';
  }

  function errorBanner() {
    if (!state.error) return '';
    return '<div class="mb-3 px-3 py-2 rounded bg-red-50 border border-red-200 text-red-700 text-xs">' +
      '<i class="fas fa-exclamation-triangle mr-1"></i>' + esc(state.error) + '</div>';
  }

  function render() {
    var steps = document.getElementById('lcSteps');
    var body = document.getElementById('lcBody');
    if (!steps || !body) return;
    steps.innerHTML = stepBar();
    if (state.step === 1) body.innerHTML = renderCompose();
    else if (state.step === 2) body.innerHTML = renderRecipients();
    else body.innerHTML = renderReview();
  }

  // ─── Step 1: compose + preview ────────────────────────────────────────────
  function field(label, key, ph, type) {
    var v = esc(state.fields[key] || '');
    var input = (type === 'textarea')
      ? '<textarea id="lc_' + key + '" rows="2" class="w-full border rounded px-2 py-1 text-xs" placeholder="' + esc(ph || '') + '">' + v + '</textarea>'
      : '<input id="lc_' + key + '" value="' + v + '" class="w-full border rounded px-2 py-1 text-xs" placeholder="' + esc(ph || '') + '">';
    return '<label class="block text-[11px] font-semibold text-gray-600 mb-0.5">' + esc(label) + '</label>' + input;
  }

  function renderCompose() {
    var s = state.listingSummary;
    return errorBanner() +
      '<div class="grid grid-cols-2 gap-4">' +
        '<div class="space-y-2">' +
          '<label class="block text-[11px] font-semibold text-gray-600">Campaign format</label>' +
          '<select id="lcPurpose" onchange="window._lcPurposeChanged()" class="w-full border rounded px-2 py-1 text-xs">' +
            [['','Existing listing campaign'],['un','United Nations (two listings; office first)'],['medical','Medical office'],['investor','1031 exchange'],['rebny','REBNY agents (two listings)']].map(function (opt) {
              return '<option value="' + esc(opt[0]) + '"' + (state.purpose === opt[0] ? ' selected' : '') + '>' + esc(opt[1]) + '</option>';
            }).join('') + '</select>' +
          ((state.purpose === 'un' || state.purpose === 'rebny') ?
            '<label class="block text-[11px] font-semibold text-gray-600">Second canonical listing ID</label>' +
            '<input id="lcSecondary" value="' + esc(state.secondaryId) + '" class="w-full border rounded px-2 py-1 text-xs" placeholder="SL-…">' +
            '<label class="block text-[11px] font-semibold text-gray-600">Second listing introduction</label>' +
            '<textarea id="lcSecondaryIntro" rows="2" class="w-full border rounded px-2 py-1 text-xs">' + esc(state.secondaryIntro) + '</textarea>' +
            '<label class="block text-[11px] font-semibold text-gray-600">Second listing verified rent / maintenance / lease</label>' +
            '<div class="grid grid-cols-3 gap-1"><input id="lcSecondaryRent" value="' + esc(state.secondaryRent) + '" class="w-full border rounded px-2 py-1 text-xs" placeholder="Rent">' +
            '<input id="lcSecondaryMaintenance" value="' + esc(state.secondaryMaintenance) + '" class="w-full border rounded px-2 py-1 text-xs" placeholder="Maintenance">' +
            '<input id="lcSecondaryLease" value="' + esc(state.secondaryLease) + '" class="w-full border rounded px-2 py-1 text-xs" placeholder="Lease ends"></div>' : '') +
          (state.purpose ? '<p class="text-xs text-amber-700">Live distribution held. Review facts, media and recipients; broker-only test available when configured.</p>' : '') +
          field('Subject', 'subject', 'Investment Opportunity — …') +
          field('Headline', 'headline', 'Tenant-Occupied Manhattan Investment Opportunity') +
          field('Intro', 'intro', 'A rare chance to acquire an income-producing residence…', 'textarea') +
          field('Key benefit bullets (one per line)', 'bullets', 'Existing rental income from closing\n1031-eligible replacement property', 'textarea') +
          field('Purchase structure (building-specific)', 'purchaseStructure', 'Ownership structure, board process, Right of First Refusal / waiver terms — specific to this building', 'textarea') +
          field('Location blurb', 'location', 'Turtle Bay / Midtown East…', 'textarea') +
          '<div class="grid grid-cols-3 gap-2">' +
            '<div>' + field('Maintenance', 'maintenance', '$1,748.65/mo') + '</div>' +
            '<div>' + field('Current rent', 'currentRent', '$4,305/mo') + '</div>' +
            '<div>' + field('Lease expires', 'leaseExpiration', 'Aug 14, 2027') + '</div>' +
          '</div>' +
          '<p class="text-[10px] text-gray-400 mt-1">Sender is your signed-in agent identity (from your account) — not editable here.</p>' +
          '<button onclick="window._lcUpdatePreview()" class="mt-1 px-3 py-1.5 bg-gray-800 text-white rounded text-xs"><i class="fas fa-sync mr-1"></i>Update preview</button>' +
        '</div>' +
        '<div class="space-y-2">' +
          '<div class="text-[11px] font-semibold text-gray-600">Live preview' +
            (s ? ' — <span class="text-gray-400">' + esc(s.address) + ' · ' + esc(s.price) + ' · ' + s.photoCount + ' photos</span>' : '') + '</div>' +
          '<iframe title="preview" sandbox="" class="w-full border rounded bg-white" style="height:420px" srcdoc="' + esc(state.previewHtml) + '"></iframe>' +
          (state.testAvailable ? '<button onclick="window._lcSendMarketingTest()" class="px-3 py-2 bg-gray-800 text-white rounded text-xs">Send test to authorized broker mailbox</button>' : '') +
          (state.testResult ? '<p class="text-xs text-gray-600">Test: ' + esc(state.testResult) + '. Check inbox and message trace; accepted is not delivered.</p>' : '') +
        '</div>' +
      '</div>' +
      '<div class="flex justify-end mt-4 pt-3 border-t">' +
        '<button onclick="window._lcPerformance()" class="mr-auto px-3 py-2 bg-gray-100 rounded text-xs">Recent campaign submission report</button>' +
        '<button onclick="window._lcGoRecipients()" ' + (state.previewHtml ? '' : 'disabled') +
          ' class="px-4 py-2 bg-amber-600 text-white rounded text-xs font-semibold disabled:opacity-40">Next: Recipients <i class="fas fa-arrow-right ml-1"></i></button>' +
      '</div>' + renderPerformance();
  }

  function renderPerformance() {
    if (!state.performance) return '';
    return '<div class="mt-3 border rounded p-3 text-xs"><b>Recorded completions — last 30 days, up to 50 runs</b>' +
      '<p class="text-gray-600">Submitted is not delivered. Test and dry runs are separate. Interrupted runs and unmeasured delivery/engagement are not included.</p>' +
      (state.performance.length ? '<table class="w-full text-left mt-2"><thead><tr><th>Listing</th><th>Mode</th><th>Submitted</th><th>Failed</th><th>Skipped</th><th>Unknown</th></tr></thead><tbody>' +
        state.performance.map(function (r) {
          return '<tr><td>' + esc(r.listing_id) + '</td><td>' + esc(r.mode) + '</td><td>' + esc(r.submitted) + '</td><td>' + esc(r.failed) + '</td><td>' + esc(r.skipped) + '</td><td>' + esc(r.unknown) + '</td></tr>';
        }).join('') + '</tbody></table>' : '<p>No recorded completions in this window.</p>') + '</div>';
  }

  window._lcPerformance = function () {
    collectFields();
    var current = state;
    fetch('/api/crm/campaigns?performance=1', { credentials: 'include' }).then(readResponse).then(function (data) {
      if (state !== current) return;
      state.performance = data.performance || []; render();
    }).catch(function (e) { if (state !== current) return; state.error = e.message; render(); });
  };

  window._lcPurposeChanged = function () {
    collectFields();
    state.purpose = document.getElementById('lcPurpose').value;
    state.previewHtml = ''; state.listingSummary = null; state.error = ''; state.testAvailable = false; state.testResult = null; state.counts = null; state.recipients = []; state.sendResult = null;
    // Never carry the listing-specific 1031 wording into a different audience.
    Object.keys(state.fields).forEach(function (k) { state.fields[k] = ''; });
    state.secondaryId = ''; state.secondaryIntro = ''; state.secondaryRent = ''; state.secondaryMaintenance = ''; state.secondaryLease = '';
    render();
  };

  function collectFields() {
    [['lcSecondary','secondaryId'],['lcSecondaryIntro','secondaryIntro'],['lcSecondaryRent','secondaryRent'],['lcSecondaryMaintenance','secondaryMaintenance'],['lcSecondaryLease','secondaryLease']].forEach(function (pair) {
      var el = document.getElementById(pair[0]); if (el) state[pair[1]] = el.value;
    });
    Object.keys(state.fields).forEach(function (k) {
      var elm = document.getElementById('lc_' + k);
      if (elm) state.fields[k] = elm.value;
    });
  }

  function bodyFromFields(mode) {
    var f = state.fields;
    var bullets = (f.bullets || '').split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
    return {
      listing_id: state.listingId,
      mode: mode,
      ...(state.purpose ? { campaign_purpose: state.purpose,
        secondary_listing_id: state.secondaryId || undefined,
        secondary: { intro: state.secondaryIntro, currentRent: state.secondaryRent, maintenance: state.secondaryMaintenance, leaseExpiration: state.secondaryLease } } : {}),
      subject: f.subject || undefined,
      headline: f.headline || undefined,
      intro: f.intro || undefined,
      benefitBullets: bullets.length ? bullets : undefined,
      purchaseStructure: f.purchaseStructure || undefined,
      locationBlurb: f.location || undefined,
      maintenance: f.maintenance || undefined,
      currentRent: f.currentRent || undefined,
      leaseExpiration: f.leaseExpiration || undefined,
      // Sender identity is intentionally NOT sent — the server derives it from the
      // authenticated agent and ignores any body identity fields.
    };
  }

  function loadPreview() {
    if (state.step === 1) collectFields();
    state.error = '';
    var current = state;
    var request = bodyFromFields('preview');
    var previewId = (state.previewId || 0) + 1;
    state.previewId = previewId;
    postJson('/api/crm/listing-campaigns', request).then(function (data) {
      if (state !== current || state.previewId !== previewId || (state.purpose || undefined) !== request.campaign_purpose) return;
      state.previewHtml = data.html || ''; state.testAvailable = data.test_available === true;
      state.listingSummary = data.listing || null;
      render();
    }).catch(function (e) {
      if (state !== current || state.previewId !== previewId || (state.purpose || undefined) !== request.campaign_purpose) return;
      state.error = e.message; state.previewHtml = ''; render();
    });
  }
  window._lcUpdatePreview = loadPreview;

  window._lcSendMarketingTest = function () {
    if (!state || !state.testAvailable || state.busy) return;
    collectFields();
    if (!confirm('Send one test to the authorized broker mailbox?')) return;
    var current = state;
    state.busy = true; state.error = '';
    postJson('/api/crm/listing-campaigns', bodyFromFields('test')).then(function (data) {
      if (state !== current) return;
      state.busy = false; state.testResult = data.outcome || 'unknown'; render();
    }).catch(function (e) {
      if (state !== current) return;
      state.busy = false; state.error = e.message; render();
    });
  };

  window._lcGoRecipients = function () { collectFields(); state.step = 2; state.error = ''; render(); };

  // ─── Step 2: recipients upload + review ───────────────────────────────────
  function renderRecipients() {
    var c = state.counts;
    return errorBanner() +
      '<div class="text-xs text-gray-600 mb-2">Upload a CSV or XLSX with an <b>email</b> column (optional name column). ' +
        'Duplicates, invalid rows, and unsubscribed contacts are removed automatically.</div>' +
      '<input type="file" id="lcFile" accept=".csv,.tsv,.txt,.xlsx" class="text-xs mb-2">' +
      '<button onclick="window._lcUpload()" class="ml-2 px-3 py-1.5 bg-gray-800 text-white rounded text-xs"><i class="fas fa-upload mr-1"></i>Upload &amp; review</button>' +
      (c ? countsTable(c) : '') +
      '<div class="flex justify-between mt-4 pt-3 border-t">' +
        '<button onclick="window._lcBack(1)" class="px-3 py-2 bg-gray-100 rounded text-xs"><i class="fas fa-arrow-left mr-1"></i>Back</button>' +
        '<button onclick="window._lcGoReview()" ' + (c && c.deliverable > 0 ? '' : 'disabled') +
          ' class="px-4 py-2 bg-amber-600 text-white rounded text-xs font-semibold disabled:opacity-40">Next: Review &amp; Send <i class="fas fa-arrow-right ml-1"></i></button>' +
      '</div>';
  }

  function countsTable(c) {
    var rows = [
      ['Rows received', c.received], ['Valid', c.valid], ['Duplicates removed', c.duplicate],
      ['Invalid removed', c.invalid], ['Missing email', c.missing || 0],
      ['Unsubscribed (suppressed)', c.suppressed], ['Deliverable', c.deliverable],
    ];
    return '<table class="mt-3 text-xs border rounded w-full max-w-sm"><tbody>' +
      rows.map(function (r, i) {
        var strong = r[0] === 'Deliverable';
        return '<tr class="' + (i % 2 ? 'bg-gray-50' : '') + (strong ? ' font-bold text-green-700' : '') + '">' +
          '<td class="px-3 py-1 border-r">' + esc(r[0]) + '</td><td class="px-3 py-1 text-right">' + Number(r[1]) + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  window._lcUpload = function () {
    var input = document.getElementById('lcFile');
    if (!input || !input.files || !input.files[0]) { state.error = 'Choose a file first.'; render(); return; }
    var fd = new FormData(); fd.append('file', input.files[0]);
    state.error = '';
    postForm('/api/crm/listing-campaigns/recipients', fd).then(function (data) {
      state.recipients = data.recipients || [];
      state.counts = data.counts || null;
      render();
    }).catch(function (e) { state.error = e.message; render(); });
  };

  window._lcBack = function (step) { state.step = step; state.error = ''; render(); };
  window._lcGoReview = function () { state.step = 3; state.error = ''; render(); };

  // ─── Step 3: review + send ────────────────────────────────────────────────
  function renderReview() {
    var c = state.counts || { deliverable: 0 };
    var r = state.sendResult;
    return errorBanner() +
      '<div class="px-4 py-3 rounded bg-amber-50 border border-amber-200 text-sm mb-3">' +
        'Review contains <b class="text-lg text-amber-700">' + Number(c.deliverable) + '</b> candidate recipient(s) (not approval to send) ' +
        'for listing <b>' + esc(state.listingId) + '</b>.</div>' +
      (r ? '<div class="px-4 py-3 rounded bg-gray-50 border text-xs mb-3">' +
            '<b>Result (' + esc(r.mode) + '):</b> sent ' + r.result.sent + ' · failed ' + r.result.failed + ' · skipped ' + r.result.skipped +
            (r.campaign_id ? '<div class="text-gray-400 mt-1">campaign_id: ' + esc(r.campaign_id) + '</div>' : '') + '</div>' : '') +
      '<div class="flex flex-wrap gap-2 items-center">' +
        '<button onclick="window._lcSend(\'dry_run\')" class="px-3 py-2 bg-gray-800 text-white rounded text-xs"><i class="fas fa-vial mr-1"></i>Dry run (no delivery)</button>' +
      '</div>' +
      '<div class="text-[11px] text-gray-400 mt-2">Live sending is held pending recipient approval and durable dispatch. Use the compose screen for a controlled marketing test.</div>' +
      '<div class="flex justify-between mt-4 pt-3 border-t">' +
        '<button onclick="window._lcBack(2)" class="px-3 py-2 bg-gray-100 rounded text-xs"><i class="fas fa-arrow-left mr-1"></i>Back</button>' +
        '<button onclick="closeListingCampaign()" class="px-3 py-2 bg-gray-100 rounded text-xs">Done</button>' +
      '</div>';
  }

  window._lcSend = function (mode) {
    if (state.busy || mode !== 'dry_run') return;
    var body = bodyFromFields(mode);
    body.recipients = state.recipients;
    state.busy = true; state.error = '';
    postJson('/api/crm/listing-campaigns', body).then(function (data) {
      state.busy = false; state.sendResult = data;
      if (data.counts) state.counts = data.counts;
      render();
    }).catch(function (e) { state.busy = false; state.error = e.message; render(); });
  };
})();
