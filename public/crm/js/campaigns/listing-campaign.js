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
      campaignStyle: profile ? 'investor' : 'sale',
      listingSide: null,
      previewSeq: 0,
      step: 1,
      fields: fields,
      previewHtml: '',
      listingSummary: null,
      recipients: [], candidates: [], uploaded: [], selected: Object.create(null),
      source: null, offset: 0, hasMore: false, unsupported: 0, maxRecipients: 250,
      reviewKey: null, reviewId: null, resumeOffset: 0, liveBlockedReason: null, priorResult: null,
      resumeOffer: null, reviewedCompose: null, liveEnabled: false, testAddress: null,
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
    if (state && state.busy) return;
    if (!listingId) { alert('This listing has no listing ID — cannot start a campaign.'); return; }
    state = fresh(listingId);
    mountModal();
    loadPreview();
  };

  function closeCampaign() {
    if (state && state.busy) return;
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
            '<h2 class="font-bold text-sm"><span id="lcCampaignTitle">Listing Eblast</span> — <span class="text-gray-500">' + esc(state.listingId) + '</span></h2>' +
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
    var title = document.getElementById('lcCampaignTitle');
    if (title) title.textContent = state.listingSide === 'rent' ? 'Rental Eblast' : state.campaignStyle === 'investor' ? 'Investor Eblast' : 'Sale Eblast';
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

  function resumeWork() {
    var offer=state.resumeOffer;
    if(offer) return '<div class="mb-3 p-3 border rounded bg-amber-50 text-xs">'+
      '<b>Existing reviewed eblast:</b> '+esc(offer.processed)+' of '+esc(offer.total)+' already processed in confirmed batches. '+
      '<button onclick="window._lcResume()" class="ml-2 px-2 py-1 bg-gray-800 text-white rounded"'+(state.busy?' disabled':'')+'>Review remaining work</button></div>';
    return state.liveBlockedReason?'<p class="mb-3 text-xs text-amber-800">'+esc(state.liveBlockedReason)+'</p>':'';
  }

  function renderCompose() {
    var s = state.listingSummary;
    var rental = state.listingSide === 'rent', investor = !rental && state.campaignStyle === 'investor';
    return errorBanner() + resumeWork() +
      '<div class="grid grid-cols-2 gap-4">' +
        '<div class="space-y-2">' +
          (state.listingSide === 'sale' ? '<label class="block text-[11px] font-semibold text-gray-600">Campaign type<select class="w-full border rounded px-2 py-1 text-xs" onchange="window._lcSetStyle(this.value)"><option value="sale"' + (!investor ? ' selected' : '') + '>Property for sale</option><option value="investor"' + (investor ? ' selected' : '') + '>Investor / 1031</option></select></label>' : '') +
          field('Subject', 'subject', rental ? 'Rental Listing — …' : investor ? 'Investment Opportunity — …' : 'Property for Sale — …') +
          field('Headline', 'headline', rental ? 'Available rental' : investor ? 'Investment opportunity' : 'Property details') +
          field('Intro', 'intro', rental ? 'Describe the rental and availability…' : 'Describe the property…', 'textarea') +
          field('Key benefit bullets (one per line)', 'bullets', 'Verified property features and benefits', 'textarea') +
          (!rental ? field('Purchase structure (building-specific)', 'purchaseStructure', 'Ownership structure, board process, or building-specific terms', 'textarea') : '') +
          field('Location blurb', 'location', 'Neighborhood and building features…', 'textarea') +
          (!rental ? '<div class="grid grid-cols-3 gap-2">' + '<div>' + field('Maintenance', 'maintenance', '$/mo') + '</div>' + (investor ? '<div>' + field('Current rent', 'currentRent', '$/mo') + '</div><div>' + field('Lease expires', 'leaseExpiration', 'Date') + '</div>' : '') + '</div>' : '') +
          '<p class="text-[10px] text-gray-400 mt-1">Sender is your signed-in agent identity (from your account) — not editable here.</p>' +
          '<button onclick="window._lcUpdatePreview()" class="mt-1 px-3 py-1.5 bg-gray-800 text-white rounded text-xs"><i class="fas fa-sync mr-1"></i>Update preview</button>' +
        '</div>' +
        '<div class="space-y-2">' +
          '<div class="text-[11px] font-semibold text-gray-600">Live preview' +
            (s ? ' — <span class="text-gray-400">' + esc(s.address) + ' · ' + esc(s.price) + ' · ' + s.photoCount + ' photos</span>' : '') + '</div>' +
          '<iframe title="preview" class="w-full border rounded bg-white" style="height:420px" srcdoc="' + esc(state.previewHtml) + '"></iframe>' +
        '</div>' +
      '</div>' +
      '<div class="flex justify-end mt-4 pt-3 border-t">' +
        '<button onclick="window._lcGoRecipients()" ' + (state.previewHtml ? '' : 'disabled') +
          ' class="px-4 py-2 bg-amber-600 text-white rounded text-xs font-semibold disabled:opacity-40">Next: Recipients <i class="fas fa-arrow-right ml-1"></i></button>' +
      '</div>';
  }

  function collectFields() {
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
      campaign_style: state.campaignStyle,
      subject: f.subject || undefined,
      headline: f.headline || undefined,
      intro: f.intro || undefined,
      benefitBullets: bullets.length ? bullets : undefined,
      purchaseStructure: state.listingSide !== 'rent' ? f.purchaseStructure || undefined : undefined,
      locationBlurb: f.location || undefined,
      maintenance: state.listingSide !== 'rent' ? f.maintenance || undefined : undefined,
      currentRent: state.listingSide !== 'rent' && state.campaignStyle === 'investor' ? f.currentRent || undefined : undefined,
      leaseExpiration: state.listingSide !== 'rent' && state.campaignStyle === 'investor' ? f.leaseExpiration || undefined : undefined,
      // Sender identity is intentionally NOT sent — the server derives it from the
      // authenticated agent and ignores any body identity fields.
    };
  }

  function loadPreview(nextStep) {
    if (!state) return;
    if (state.step === 1) collectFields();
    var campaign = state, run = ++campaign.previewSeq;
    campaign.error = ''; campaign.previewHtml = '';
    var request = bodyFromFields('preview'), sentFields = JSON.stringify(request);
    postJson('/api/crm/listing-campaigns', request).then(function (data) {
      if (state !== campaign || run !== campaign.previewSeq) return;
      if (campaign.step === 1) collectFields();
      if (JSON.stringify(bodyFromFields('preview')) !== sentFields) {
        campaign.error = 'The compose fields changed while the preview was loading. Update the preview to reflect your latest edits.';
        render(); return;
      }
      // Authoritative side from the stored listing, not a guessed ID prefix or UI state.
      campaign.listingSummary = data.listing || null;
      if (campaign.listingSummary) {
        campaign.listingSide = campaign.listingSummary.listing_type;
        campaign.campaignStyle = campaign.listingSummary.campaign_style || campaign.campaignStyle;
      }
      campaign.previewHtml = data.html || '';
      campaign.maxRecipients = data.max_recipients || 250;
      campaign.liveEnabled = !!data.live_enabled;
      campaign.testAddress = data.test_address || null;
      campaign.resumeOffer = data.resume_offer || null;
      campaign.liveBlockedReason = data.live_blocked_reason || null;
      if (nextStep === 2 && campaign.previewHtml) campaign.step = 2;
      render();
    }).catch(function (e) {
      if (state !== campaign || run !== campaign.previewSeq) return;
      campaign.error = e.message; campaign.previewHtml = ''; render();
    });
  }
  window._lcUpdatePreview = function () { loadPreview(); };
  window._lcSetStyle = function (value) { if (!state || state.listingSide !== 'sale') return; collectFields(); state.campaignStyle = value === 'investor' ? 'investor' : 'sale'; loadPreview(); };

  // Re-preview the current edited values before advancing; the preview must match the send body.
  window._lcGoRecipients = function () { loadPreview(2); };

  // ─── Step 2: recipients upload + review ───────────────────────────────────
  function selectedRecipients() { return Object.keys(state.selected).map(function(k) { return state.selected[k]; }); }
  function countsTable(c) {
    var rows = [['Rows reviewed', c.received == null ? c.total : c.received], ['Valid', c.valid],
      ['Duplicate rows removed', c.duplicate], ['Invalid / missing', (c.invalid || 0) + (c.missing || 0)],
      ['Held by outreach approval', c.held || 0], ['Unsubscribed', c.suppressed],
      ['Eligible after review', c.deliverable]];
    return '<div class="mt-2 text-xs flex flex-wrap gap-3">' + rows.filter(function(r){return r[1] != null;}).map(function(r){
      return '<span>' + esc(r[0]) + ': <b>' + Number(r[1]) + '</b></span>'; }).join('') + '</div>';
  }
  function renderRecipients() {
    var c = state.counts, n = selectedRecipients().length, busy = state.busy ? ' disabled' : '';
    return errorBanner() + resumeWork() +
      '<div class="space-y-3"><div><p class="text-sm font-semibold mb-2">Choose the audience for this listing</p>' +
      '<div class="flex flex-wrap gap-2"><button onclick="window._lcAudience(\'crm\',0)" class="px-3 py-2 bg-gray-800 text-white rounded text-xs"' + busy + '>Select existing CRM clients</button>' +
      '<button onclick="window._lcAudience(\'saved_search\',0)" class="px-3 py-2 bg-gray-800 text-white rounded text-xs"' + busy + '>Match saved searches</button></div></div>' +
      '<div class="border-t pt-3"><p class="text-xs text-gray-600">Or import a vetted CSV / XLSX audience (email, optional name; outreach HOLD rows are excluded).</p>' +
      '<input type="file" id="lcFile" accept=".csv,.tsv,.txt,.xlsx" class="text-xs mt-2">' +
      '<button onclick="window._lcUpload()" class="ml-2 px-3 py-1.5 bg-gray-800 text-white rounded text-xs"' + busy + '>Upload &amp; review</button></div>' +
      (c ? countsTable(c) : '') +
      (state.unsupported ? '<p class="text-xs text-amber-700">' + state.unsupported + ' saved searches on this page could not be safely matched; their clients were not included.</p>' : '') +
      (state.source ? '<div class="border rounded p-3"><div class="flex items-center justify-between gap-2 mb-2"><b class="text-xs">Selected: ' + n + ' / ' + state.maxRecipients + ' per run</b>' +
        '<div class="flex gap-2"><button class="text-xs text-blue-700" onclick="window._lcSelectPage(true)">Select this page</button><button class="text-xs text-blue-700" onclick="window._lcClearSelection()">Clear selection</button></div></div>' +
        '<div class="max-h-56 overflow-auto space-y-1">' + (state.candidates.length ? state.candidates.map(function(r,i) {
          return '<label class="flex items-center gap-2 text-xs py-1 border-b"><input type="checkbox" onchange="window._lcToggle(' + i + ',this.checked)"' +
            (state.selected[r.email] ? ' checked' : '') + '><span>' + esc(r.name) + ' · ' + esc(r.email) + '</span></label>';
        }).join('') : '<p class="text-xs">No eligible recipients on this page.</p>') + '</div>' +
        '<div class="flex justify-between mt-2"><button class="text-xs text-blue-700" onclick="window._lcPage(-1)"' + (state.offset ? busy : ' disabled') + '>Previous</button>' +
        '<button class="text-xs text-blue-700" onclick="window._lcPage(1)"' + (state.hasMore ? busy : ' disabled') + '>Next page</button></div></div>' : '') +
      (state.busy ? '<p class="text-xs">Checking recipients…</p>' : '') +
      (n > state.maxRecipients ? '<p class="text-xs text-red-700">Select no more than ' + state.maxRecipients + ' recipients for one reviewed send.</p>' : '') +
      '<div class="flex justify-between mt-4 pt-3 border-t"><button onclick="window._lcBack(1)" class="px-3 py-2 bg-gray-100 rounded text-xs">Back</button>' +
      '<button onclick="window._lcGoReview()"' + (n > 0 && n <= state.maxRecipients && !state.busy ? '' : ' disabled') +
      ' class="px-4 py-2 bg-amber-600 text-white rounded text-xs font-semibold disabled:opacity-40">Review selected recipients</button></div></div>';
  }
  function setAudience(data, source, offset) {
    if (state.source !== source) state.selected = Object.create(null);
    state.source = source; state.counts = data.counts || null; state.unsupported = data.unsupported || 0;
    state.offset = offset || 0;
    if (source === 'upload') {
      state.uploaded = data.recipients || [];
      state.candidates = state.uploaded.slice(0,100); state.hasMore = state.uploaded.length > 100;
      state.selected = Object.create(null);
      if (state.uploaded.length <= state.maxRecipients) state.uploaded.forEach(function(r){ state.selected[r.email] = r; });
    } else { state.candidates = data.recipients || []; state.hasMore = !!data.hasMore; }
  }
  window._lcToggle = function(i,checked) { if (!state || state.busy) return; var r=state.candidates[i]; if (!r) return; if (checked) state.selected[r.email]=r; else delete state.selected[r.email]; render(); };
  window._lcSelectPage = function() { if (!state || state.busy) return; state.candidates.forEach(function(r){state.selected[r.email]=r;}); render(); };
  window._lcClearSelection = function() { if (!state || state.busy) return; state.selected=Object.create(null); render(); };
  window._lcAudience = function(source,offset) {
    if (!state || state.busy) return;
    var current=state; state.busy=true; state.error=''; render();
    postJson('/api/crm/listing-campaigns/recipients',{ listing_id:state.listingId,source:source,offset:offset }).then(function(data){
      if(state!==current)return; setAudience(data,source,offset); state.busy=false; render();
    }).catch(function(e){if(state!==current)return;state.busy=false;state.error=e.message;render();});
  };
  window._lcPage = function(dir) {
    if (!state || state.busy) return; var offset=Math.max(0,state.offset+dir*100);
    if (state.source === 'upload') {state.offset=offset;state.candidates=state.uploaded.slice(offset,offset+100);state.hasMore=offset+100<state.uploaded.length;render();}
    else window._lcAudience(state.source,offset);
  };
  window._lcUpload = function() {
    if (!state || state.busy) return;
    var input=document.getElementById('lcFile');
    if(!input || !input.files || !input.files[0]){state.error='Choose a file first.';render();return;}
    var fd=new FormData();fd.append('file',input.files[0]);fd.append('listing_id',state.listingId);
    var current=state;state.busy=true;state.error='';render();
    postForm('/api/crm/listing-campaigns/recipients',fd).then(function(data){
      if(state!==current)return;setAudience(data,'upload',0);state.busy=false;render();
    }).catch(function(e){if(state!==current)return;state.busy=false;state.error=e.message;render();});
  };
  window._lcBack = function(step) { if(!state || state.busy)return;state.step=step;state.error='';state.reviewKey=null;state.reviewId=null;state.resumeOffset=0;state.priorResult=null;state.reviewedCompose=null;state.liveBlockedReason=null;render(); };
  window._lcGoReview = function() {
    if(!state || state.busy)return;
    var rec=selectedRecipients(); if(!rec.length || rec.length>state.maxRecipients)return;
    var current=state,body=bodyFromFields('preview');body.recipients=rec;body.audience_source=state.source;
    state.busy=true;state.error='';render();
    postJson('/api/crm/listing-campaigns',body).then(function(data){
      if(state!==current)return;
      state.busy=false;state.recipients=data.review_recipients || [];state.counts=data.counts;
      state.reviewKey=data.review_key;state.reviewId=data.review_id || null;
      state.resumeOffset=data.resume_offset || 0;state.priorResult=data.prior_result || null;
      state.liveBlockedReason=data.live_blocked_reason || null;state.resumeOffer=data.resume_offer || null;
      state.reviewedCompose=data.reviewed_compose || null;
      state.previewHtml=data.html || '';state.liveEnabled=!!data.live_enabled;
      state.testAddress=data.test_address || null;state.sendResult=null;state.step=3;render();
    }).catch(function(e){if(state!==current)return;state.busy=false;state.error=e.message;render();});
  };
  window._lcResume = function() {
    if(!state || state.busy || !state.resumeOffer)return;
    var current=state,offer=state.resumeOffer;state.busy=true;state.error='';render();
    postJson('/api/crm/listing-campaigns',{listing_id:state.listingId,mode:'preview',resume_review_id:offer.review_id}).then(function(data){
      if(state!==current)return;
      if(!data.reviewed_compose || data.review_id!==offer.review_id || !Number.isInteger(data.resume_offset) || data.resume_offset<=0 ||
        !Array.isArray(data.review_recipients) || data.review_recipients.length!==offer.total || !data.review_key)throw new Error('The recorded review could not be safely restored.');
      state.busy=false;state.source=data.audience_source;state.reviewedCompose=data.reviewed_compose;
      state.reviewId=data.review_id;state.reviewKey=data.review_key;state.resumeOffset=data.resume_offset;
      state.recipients=data.review_recipients;state.counts=data.counts;state.priorResult=data.prior_result || null;
      state.liveBlockedReason=data.live_blocked_reason || null;state.resumeOffer=data.resume_offer || null;
      state.previewHtml=data.html || '';state.liveEnabled=!!data.live_enabled;
      state.testAddress=data.test_address || null;state.sendResult=null;state.step=3;render();
    }).catch(function(e){if(state!==current)return;state.busy=false;state.error=e.message;render();});
  };
  function renderReview() {
    var r=state.sendResult,disabled=state.busy || !state.reviewKey || !state.recipients.length;
    var preSendDisabled=disabled || state.resumeOffset>0;
    var liveDisabled=disabled || !state.reviewId || !state.liveEnabled || !!state.liveBlockedReason ||
      (r && r.mode==='live' && r.progress && r.progress.complete);
    var prior=state.priorResult;
    return errorBanner() + (state.liveBlockedReason && state.resumeOffer ? resumeWork() : '') + '<div class="space-y-3"><p class="text-sm"><b>' + state.recipients.length + ' reviewed recipients</b> · ' + esc(state.listingId) + '</p>' +
      '<div class="max-h-28 overflow-auto border rounded p-2 text-xs">' + state.recipients.map(function(x){return '<p>'+esc(x.name)+' · '+esc(x.email)+'</p>';}).join('') + '</div>' +
      '<iframe title="Reviewed email" sandbox="" class="w-full h-64 border rounded" srcdoc="' + esc(state.previewHtml) + '"></iframe>' +
      (prior && state.resumeOffset ? '<div class="p-3 rounded bg-gray-50 border text-xs">'+state.resumeOffset+' of '+state.recipients.length+' processed in confirmed batches. '+prior.sent+' submitted · '+prior.failed+' failed · '+prior.skipped+' skipped.</div>':'') +
      (r ? '<div class="p-3 rounded bg-gray-50 border text-xs"><b>' + esc(r.mode) + ' result:</b> ' + r.result.sent + ' submitted · ' + r.result.failed + ' failed · ' + r.result.skipped + ' skipped. Submission is not inbox delivery.' +
       (r.progress ? ' ' + r.progress.processed + ' of ' + r.progress.total + ' processed.' : '') +
       (r.mode === 'test' ? ' Test activity is excluded from owner marketing reports.' : '') + '</div>' : '') +
      '<div class="flex flex-wrap gap-2 items-center"><button onclick="window._lcSend(\'dry_run\')" class="px-3 py-2 bg-gray-800 text-white rounded text-xs"' + (preSendDisabled?' disabled':'') + '>Dry run (no delivery)</button>' +
      '<button onclick="window._lcSend(\'test\')" class="px-3 py-2 bg-gray-800 text-white rounded text-xs"' + (preSendDisabled || !state.testAddress?' disabled':'') + '>Test to ' + esc(state.testAddress || 'my email') + '</button>' +
      '<button onclick="window._lcSend(\'live\')" class="px-3 py-2 bg-red-600 text-white rounded text-xs disabled:opacity-40"' + (liveDisabled?' disabled':'') + '>'+(state.resumeOffset?'Resume remaining reviewed eblast':'Send reviewed eblast')+'</button></div>' +
      (!state.liveEnabled?'<p class="text-xs text-amber-800">Live sending is disabled in this environment. No live email will be submitted.</p>':'') +
      (state.liveBlockedReason?'<p class="text-xs text-amber-800">'+esc(state.liveBlockedReason)+'</p>':'') +
      (state.busy?'<p class="text-xs">Processing reviewed work in recorded batches. Keep this window open. Do not start another run.</p>':'') +
      '<div class="flex justify-between pt-3 border-t"><button onclick="window._lcBack(2)" class="px-3 py-2 bg-gray-100 rounded text-xs"'+(state.busy?' disabled':'')+'>Back</button><button onclick="closeListingCampaign()" class="px-3 py-2 bg-gray-100 rounded text-xs"'+(state.busy?' disabled':'')+'>Done</button></div></div>';
  }
  window._lcSend = function(mode) {
    if(!state || state.busy || !state.reviewKey || !state.recipients.length)return;
    if(mode==='live' && (!state.reviewId || !state.liveEnabled || state.liveBlockedReason || !confirm('Submit '+(state.recipients.length-state.resumeOffset)+' remaining recipients of this exact reviewed eblast?')))return;
    if(mode!=='live' && state.resumeOffset>0)return;
    if(mode==='test' && (!state.testAddress || !confirm('Send one test to '+state.testAddress+'?')))return;
    var current=state,body=Object.assign({},state.reviewedCompose || bodyFromFields(mode),{listing_id:state.listingId,mode:mode});
    body.recipients=state.recipients.slice();body.audience_source=state.source;
    body.review_key=state.reviewKey;body.review_id=state.reviewId;body.batch_offset=state.resumeOffset;
    body.confirmedCount=state.recipients.length;state.busy=true;state.error='';state.sendResult=null;render();
    function refreshActivity() {
      if(mode==='live' && typeof Workspace !== 'undefined' && document.getElementById('listingMarketingWork')) Workspace.switchListingTab('sent');
    }
    function stop(e) {
      if(state!==current)return;
      state.busy=false;state.error=e.message;
      if(mode==='live') {
        state.reviewKey=null;state.reviewId=null;
        state.error+=' No automatic retry. Review recorded activity and the existing campaign before further delivery.';
      }
      render();refreshActivity();
    }
    function next() {
      if(state!==current)return;
      postJson('/api/crm/listing-campaigns',body).then(function(data){
        if(state!==current)return;
        if(!data.result)throw new Error('Send outcome unavailable.');
        state.sendResult=data;state.priorResult=null;
        if(mode==='live') {
          var p=data.progress;
          if(data.campaign_id!==body.review_id || !p || !Number.isInteger(p.next_offset) ||
            p.next_offset<=body.batch_offset || p.total!==body.confirmedCount || p.next_offset>p.total ||
            p.processed!==p.next_offset || p.complete!==(p.next_offset===p.total))throw new Error('Batch outcome unavailable.');
          state.resumeOffset=p.next_offset;
          if(!p.complete) {body.batch_offset=p.next_offset;render();next();return;}
          state.reviewKey=null;state.reviewId=null;state.resumeOffer=null;state.liveBlockedReason=null;state.reviewedCompose=null;
        }
        state.busy=false;render();refreshActivity();
      }).catch(stop);
    }
    next();
  };

})();
