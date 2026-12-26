/**
 * Release-safety P2 — control 5 tests: Release-Truth verdict hardening.
 *
 * Locks the fail-closed contract: a deploy target whose runtime proof is
 * pending/unknown must aggregate to UNVERIFIED (the pre-P2 aggregator said
 * CODE_VALID + exit 0 — the exact blind spot of the PR #523 incident, where
 * the revert-merge never deployed but everything reported green).
 */
import * as fs from 'fs';
import * as path from 'path';

/* eslint-disable @typescript-eslint/no-var-requires */
const {
  aggregate,
  decideExitCode,
  evaluateRequiredCheckRequirement,
  evaluateCodexReviewRequirement,
  applyProductionIdentityProof,
} = require('../../scripts/release-safety/release-truth-verdict.js');

const ROOT = path.resolve(__dirname, '../..');

const cleanStatic = {
  ucba: { regressions: 0, claim_overstated: 0, blocking_failures: 0 },
  workflows: { blocking_failures: 0 },
  migration: { summary: { fail: 0 } },
};

describe('release-safety P2 — Release-Truth aggregate (fail-closed)', () => {
  test('DEPLOY_PENDING => UNVERIFIED (was CODE_VALID before P2)', () => {
    const r = aggregate({ ...cleanStatic, deploy: { verdict: 'DEPLOY_PENDING' } });
    expect(r.verdict).toBe('UNVERIFIED');
  });

  test('DEPLOY_UNKNOWN => UNVERIFIED (was CODE_VALID before P2)', () => {
    const r = aggregate({ ...cleanStatic, deploy: { verdict: 'DEPLOY_UNKNOWN' } });
    expect(r.verdict).toBe('UNVERIFIED');
  });

  test('an unrecognized deploy verdict => UNVERIFIED, never a green verdict', () => {
    const r = aggregate({ ...cleanStatic, deploy: { verdict: 'DEPLOY_BANANA' } });
    expect(r.verdict).toBe('UNVERIFIED');
  });

  test('no deploy target at all stays CODE_VALID (honestly static-only)', () => {
    const r = aggregate({ ...cleanStatic });
    expect(r.verdict).toBe('CODE_VALID');
    expect(r.reasons.join(' ')).toContain('static layers only');
  });

  test('DEPLOY_FAIL => DEPLOY_INVALID (unchanged)', () => {
    expect(aggregate({ ...cleanStatic, deploy: { verdict: 'DEPLOY_FAIL' } }).verdict).toBe('DEPLOY_INVALID');
  });

  test('Preview success can NEVER become PROD_PROVEN (caps at PREVIEW_PROVEN)', () => {
    const r = aggregate({ ...cleanStatic, deploy: { verdict: 'DEPLOY_PREVIEW' } });
    expect(r.verdict).toBe('PREVIEW_PROVEN');
    expect(r.verdict).not.toBe('PROD_PROVEN');
    // Even WITH passing smoke evidence, a preview deployment is not production:
    const withSmoke = aggregate({
      ...cleanStatic,
      deploy: { verdict: 'DEPLOY_PREVIEW' },
      smoke: { passed: true },
    });
    expect(withSmoke.verdict).toBe('PREVIEW_PROVEN');
  });

  test('DEPLOY_PASS (checks green, no production-alias proof) => UNVERIFIED, never PROD_PROVEN', () => {
    const r = aggregate({ ...cleanStatic, deploy: { verdict: 'DEPLOY_PASS' } });
    expect(r.verdict).toBe('UNVERIFIED');
    expect(r.reasons.join(' ')).toContain('production-alias proof missing');
  });

  const SHA_A = 'a'.repeat(40);
  const SHA_B = 'b'.repeat(40);
  const approved = {
    verdict: 'DEPLOY_PASS', exit_code: 0, pr: null, sha: SHA_A,
    pending: [], blocking_failures: [],
    dependency_target: { audited_sha: SHA_A, reviewed_sha: SHA_A, pr_number: 711, mode: 'exact-head' },
  };
  const boundProof = {
    verdict: 'DEPLOY_PROD_PROVEN',
    dependencies: approved,
    deployed_sha: SHA_A,
    deployment_id: 'dpl_prod1',
    alias_host: 'mallan.nyc',
  };
  const boundSmoke = {
    passed: true,
    expected_sha: SHA_A,
    deployment_id: 'dpl_prod1',
    base_url: 'https://mallan.nyc',
    observed_at: '2026-07-19T12:00:00.000Z',
    required_probes_ok: true,
  };

  test('PROD_PROVEN requires production-alias proof AND smoke evidence BOUND to the same deployment', () => {
    const both = aggregate({ ...cleanStatic, deploy: boundProof, smoke: boundSmoke });
    expect(both.verdict).toBe('PROD_PROVEN');
    const proofOnly = aggregate({ ...cleanStatic, deploy: boundProof });
    expect(proofOnly.verdict).toBe('UNVERIFIED');
    expect(proofOnly.reasons.join(' ')).toContain('smoke evidence missing');
    const failedSmoke = aggregate({
      ...cleanStatic,
      deploy: boundProof,
      smoke: { ...boundSmoke, passed: false, reason: 'canonical 500' },
    });
    expect(failedSmoke.verdict).toBe('PARTIAL');
  });

  test('production identity cannot erase failed, pending, missing or stale release dependencies', () => {
    const identity = { ...boundProof, verdict: 'MATCH' };
    const failed = applyProductionIdentityProof({ ...approved, verdict: 'DEPLOY_FAIL', exit_code: 1 }, identity);
    expect(aggregate({ ...cleanStatic, deploy: failed, smoke: boundSmoke }).verdict).toBe('DEPLOY_INVALID');
    for (const prior of [
      undefined, { ...approved, verdict: 'DEPLOY_PENDING' }, { ...approved, exit_code: 1 },
      { ...approved, pending: ['codex-review'] }, { ...approved, blocking_failures: null },
      { ...approved, sha: SHA_B }, { ...approved, pr: '711' },
      { ...approved, dependency_target: { ...approved.dependency_target, reviewed_sha: SHA_B } },
    ]) {
      const deploy = applyProductionIdentityProof(prior, identity);
      expect(aggregate({ ...cleanStatic, deploy, smoke: boundSmoke }).verdict).not.toBe('PROD_PROVEN');
    }
    expect(aggregate({ ...cleanStatic, deploy: { ...boundProof, dependencies: undefined }, smoke: boundSmoke }).verdict).toBe('UNVERIFIED');
    expect(aggregate({ ...cleanStatic, deploy: applyProductionIdentityProof(approved, identity), smoke: boundSmoke }).verdict).toBe('PROD_PROVEN');
    expect(aggregate({ ...cleanStatic, deploy: applyProductionIdentityProof({ ...approved, verdict: 'DEPLOY_PREVIEW' }, identity, true), smoke: boundSmoke }).verdict).toBe('PREVIEW_PROVEN');
  });

  test('binding: OLD smoke (different SHA) + new deployment proof can NEVER produce PROD_PROVEN', () => {
    const r = aggregate({
      ...cleanStatic,
      deploy: boundProof,
      smoke: { ...boundSmoke, expected_sha: SHA_B },
    });
    expect(r.verdict).toBe('UNVERIFIED');
    expect(r.reasons.join(' ')).toContain('identity mismatch');
    expect(r.reasons.join(' ')).toContain('does not equal the proven deployed sha');
  });

  test('binding: matching SHA but DIFFERENT deployment id can NEVER produce PROD_PROVEN', () => {
    const r = aggregate({
      ...cleanStatic,
      deploy: boundProof,
      smoke: { ...boundSmoke, deployment_id: 'dpl_other' },
    });
    expect(r.verdict).toBe('UNVERIFIED');
    expect(r.reasons.join(' ')).toContain('does not equal the proven deployment');
  });

  test('binding: smoke against a Preview URL cannot prove mallan.nyc', () => {
    const r = aggregate({
      ...cleanStatic,
      deploy: boundProof,
      smoke: { ...boundSmoke, base_url: 'https://mallan-abc123-preview.vercel.app' },
    });
    expect(r.verdict).toBe('UNVERIFIED');
    expect(r.reasons.join(' ')).toContain('is not the proven alias host');
  });

  test('binding: missing observed_at or unproven required probes block PROD_PROVEN', () => {
    expect(
      aggregate({ ...cleanStatic, deploy: boundProof, smoke: { ...boundSmoke, observed_at: undefined } }).verdict
    ).toBe('UNVERIFIED');
    expect(
      aggregate({ ...cleanStatic, deploy: boundProof, smoke: { ...boundSmoke, required_probes_ok: false } }).verdict
    ).toBe('UNVERIFIED');
  });

  test('regressions, partials and overstated claims still dominate (unchanged)', () => {
    expect(aggregate({ ...cleanStatic, ucba: { ...cleanStatic.ucba, regressions: 2 } }).verdict).toBe('REGRESSION');
    expect(aggregate({ ...cleanStatic, workflows: { blocking_failures: 1 } }).verdict).toBe('PARTIAL');
    expect(aggregate({ ...cleanStatic, ucba: { ...cleanStatic.ucba, claim_overstated: 1 } }).verdict).toBe('CLAIM_OVERSTATED');
    expect(
      aggregate({ ...cleanStatic, deploy: { verdict: 'DEPLOY_PASS' }, live_site: { summary: { fail: 2 } } }).verdict
    ).toBe('PARTIAL');
  });
});

describe('release-safety P2 — exit-code contract', () => {
  test('default mode preserves the historical contract', () => {
    expect(decideExitCode('PROD_PROVEN')).toBe(0);
    expect(decideExitCode('CODE_VALID')).toBe(0);
    expect(decideExitCode('UNVERIFIED')).toBe(0); // advisory default
    expect(decideExitCode('UNVERIFIED', { strict: true })).toBe(4);
    expect(decideExitCode('REGRESSION')).toBe(1);
    expect(decideExitCode('DEPLOY_INVALID')).toBe(1);
    expect(decideExitCode('PARTIAL')).toBe(2);
    expect(decideExitCode('CLAIM_OVERSTATED')).toBe(3);
  });

  test('--require-deploy-proof: ONLY PROD_PROVEN exits 0', () => {
    const opts = { requireDeployProof: true };
    expect(decideExitCode('PROD_PROVEN', opts)).toBe(0);
    expect(decideExitCode('CODE_VALID', opts)).toBe(4);
    expect(decideExitCode('PREVIEW_PROVEN', opts)).toBe(4); // preview is never production
    expect(decideExitCode('UNVERIFIED', opts)).toBe(4);
    expect(decideExitCode('REGRESSION', opts)).toBe(1);
    expect(decideExitCode('DEPLOY_INVALID', opts)).toBe(1);
    expect(decideExitCode('PARTIAL', opts)).toBe(2);
    expect(decideExitCode('CLAIM_OVERSTATED', opts)).toBe(3);
    expect(decideExitCode('SOMETHING_NEW', opts)).toBe(4); // fail closed
  });

  test('advisory mode: PREVIEW_PROVEN exits 0 (PR evaluation stays advisory)', () => {
    expect(decideExitCode('PREVIEW_PROVEN')).toBe(0);
  });
});

describe('release-safety P2 — required-check integration binding', () => {
  const baseRun = {
    name: 'secured-check',
    status: 'completed',
    conclusion: 'success',
    startedAt: '2026-09-20T04:59:00Z',
    completedAt: '2026-09-20T05:00:00Z',
    url: 'https://example.test/check',
  };

  test('integration-pinned requirement ignores a same-name check from the wrong GitHub App and legacy status', () => {
    const result = evaluateRequiredCheckRequirement(
      { context: 'secured-check', integration_id: 1234 },
      [{ ...baseRun, appId: 9999 }],
      [{ context: 'secured-check', state: 'success', target_url: 'https://example.test/status' }],
    );
    expect(result.record.present).toBe(false);
    expect(result.record.state).toBe('absent');
    expect(result.pending).toBe(true);
    expect(result.failure).toBeNull();
  });

  test('newer pending rerun from the required App prevents an older success from satisfying the check', () => {
    const result = evaluateRequiredCheckRequirement(
      { context: 'secured-check', integration_id: 1234 },
      [
        { ...baseRun, appId: 1234 },
        {
          ...baseRun,
          appId: 1234,
          status: 'in_progress',
          conclusion: null,
          startedAt: '2026-09-20T05:01:00Z',
          completedAt: null,
          url: 'https://example.test/check-new',
        },
      ],
      [],
    );
    expect(result.record.state).toBe('pending');
    expect(result.pending).toBe(true);
    expect(result.failure).toBeNull();
    expect(result.record.sources).toEqual([
      expect.objectContaining({ source: 'check-run', app_id: 1234, state: 'in_progress' }),
    ]);
  });

  test('integration-pinned requirement passes only with a matching GitHub App check run', () => {
    const result = evaluateRequiredCheckRequirement(
      { context: 'secured-check', integration_id: 1234 },
      [{ ...baseRun, appId: 1234 }],
      [{ context: 'secured-check', state: 'failure', target_url: 'https://example.test/status' }],
    );
    expect(result.record.present).toBe(true);
    expect(result.record.state).toBe('success');
    expect(result.record.integration_id).toBe(1234);
    expect(result.record.sources).toEqual([
      expect.objectContaining({ source: 'check-run', app_id: 1234, state: 'success' }),
    ]);
    expect(result.pending).toBe(false);
    expect(result.failure).toBeNull();
  });

  test('unbound requirement may use a legacy commit status but remains conservative when both APIs disagree', () => {
    const statusOnly = evaluateRequiredCheckRequirement(
      { context: 'legacy-context', integration_id: null },
      [],
      [{ context: 'legacy-context', state: 'success', target_url: 'https://example.test/status' }],
    );
    expect(statusOnly.record.state).toBe('success');

    const disagree = evaluateRequiredCheckRequirement(
      { context: 'legacy-context', integration_id: null },
      [{ ...baseRun, name: 'legacy-context', appId: 9999, conclusion: 'failure' }],
      [{ context: 'legacy-context', state: 'success', target_url: 'https://example.test/status' }],
    );
    expect(disagree.record.state).toBe('failure');
    expect(disagree.failure).not.toBeNull();
  });
});

describe('release-safety P2 — deploy-validator + workflow wiring pins (static)', () => {
  const normalize = (s: string) => s.replace(/\r\n/g, '\n');
  const releaseStatus = normalize(fs.readFileSync(path.join(ROOT, 'scripts', 'validate-release-status.js'), 'utf8'));
  const workflow = normalize(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release-truth.yml'), 'utf8'));

  test('Vercel Preview Comments success is preview-only evidence, never deploy proof', () => {
    expect(releaseStatus).toContain("state: 'preview-only'");
    expect(releaseStatus).not.toContain('Preview Comments check ran and passed → deploy completed');
  });

  test('absent required checks are fail-closed into pending', () => {
    const result = evaluateRequiredCheckRequirement(
      { context: 'missing-check', integration_id: null },
      [],
      [],
    );
    expect(result.record).toEqual(expect.objectContaining({
      name: 'missing-check',
      present: false,
      state: 'absent',
    }));
    expect(result.pending).toBe(true);
    expect(result.failure).toBeNull();
  });

  test('GitHub proof reads are not truncated at the default page size', () => {
    expect(releaseStatus).toContain('/check-runs?per_page=100');
    expect(releaseStatus).toContain('/statuses?per_page=100');
  });

  test('a PR target caps at DEPLOY_PREVIEW', () => {
    expect(releaseStatus).toContain("prNum ? 'DEPLOY_PREVIEW' : 'DEPLOY_PASS'");
  });

  test('the workflow invokes the TOKEN-FREE identity verifier for the production gate and runs the aggregator ONCE', () => {
    // W3 (2026-07-25): the token-based alias verifier was replaced by the
    // token-free public-endpoint verifier. Proof comes from asking mallan.nyc
    // itself (GET /api/release-identity) — no Vercel API token.
    expect(workflow).toContain('verify-release-identity.js');
    expect(workflow).toContain('/api/release-identity');
    expect(workflow).not.toContain('verify-deployment-sha.js');
    expect(workflow).toContain('--deploy-proof deploy-proof.json');
    // the verifier runs in --json machine mode with stderr preserved:
    expect(workflow).toMatch(/verify-release-identity\.js[^\n]*--json > deploy-proof\.json 2> deploy-proof\.stderr/);
    // exactly ONE aggregator execution (single JSON source of truth):
    const invocations = workflow.match(/node scripts\/release-truth-check\.js/g) || [];
    expect(invocations).toHaveLength(1);
    // the aggregator's stderr is preserved to a file (never sent to /dev/null):
    expect(workflow).toMatch(/release-truth-check\.js[^\n]*2> release-truth\.stderr/);
    expect(workflow).not.toMatch(/release-truth-check\.js[^\n]*2>\/dev\/null/);
    // strict proof validation lives in the verify step:
    expect(workflow).toContain('proof rejected');
    expect(workflow).toContain('deployed_sha mismatch');
  });

  test('the workflow references NO Vercel secret or private-credential gate (fully token-free)', () => {
    // The whole point of the redesign: GitHub Actions stays independent of any
    // private Vercel credential. No token, no team id, no arming variable.
    expect(workflow).not.toMatch(/secrets\.VERCEL_TOKEN/);
    expect(workflow).not.toMatch(/vars\.VERCEL_TEAM_ID/);
    expect(workflow).not.toMatch(/vars\.RELEASE_TRUTH_REQUIRE_DEPLOY_PROOF/);
    // The production proof runs on push-to-main OR a manual dispatch (both are
    // safe: read-only public GETs) — no secret-scoping guard is needed.
    expect(workflow).toMatch(/github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
  });

  test('the production proof is TWO-PHASE: pre-smoke MATCH then post-smoke reconfirm (TOCTOU guard)', () => {
    // phase 1 verify → smoke → phase 2 reconfirm, in that order.
    expect(workflow).toMatch(/verify-release-identity\.js[\s\S]*listing-smoke\.js[\s\S]*--reconfirm deploy-proof\.json/);
    // a reconfirm rejection discards BOTH proofs (fail closed):
    expect(workflow).toContain('rm -f deploy-proof.json smoke.json');
    // the enforce-gate fails the run on a phase-1 non-MATCH OR a phase-2 reject:
    expect(workflow).toContain('reconfirm_rc');
  });

  test('PR Release Truth waits boundedly and fails if dependencies never settle', () => {
    expect(workflow).toContain('Wait for PR release dependencies to settle');
    expect(workflow).toContain('seq 1 90');
    expect(workflow).toContain('validate-release-status.js --sha "$TARGET_SHA" --pr "$PR_NUMBER" --json');
    expect(workflow).toContain('DEPLOY_PENDING|DEPLOY_UNKNOWN) sleep 30');
    expect(workflow).toContain('dependency wait expired; exact-head proof incomplete');
    expect(workflow).toContain('exit 1');
  });

  test('deploy validator derives additional required checks from main-applicable active rulesets', () => {
    expect(releaseStatus).toContain('requiredChecksFromApplicableMainRulesets');
    expect(releaseStatus).toContain("refs/heads/main");
    expect(releaseStatus).toContain("required_status_checks");
    // Behaviour, not spelling: release-safety-ruleset-discovery.test.ts runs this
    // function against stubbed responses and asserts what it returns.
    expect(releaseStatus).toContain('...rulesetDiscovery.checks');
    expect(releaseStatus).toContain('check.integration_id');
    expect(releaseStatus).toContain('appId: Number.isInteger(c.app?.id) ? c.app.id : null');
  });

  test('required-check discovery failure stays pending instead of becoming an empty required-check set', () => {
    expect(releaseStatus).toContain("ruleset-list-unavailable");
    expect(releaseStatus).toContain("ruleset-detail-unavailable:");
    expect(releaseStatus).toContain("main-ruleset-required-check-discovery");
    expect(releaseStatus).toContain("evaluation.evaluation.pending.push('main-ruleset-required-check-discovery')");
    expect(releaseStatus).not.toContain("if (!raw) return []");
    // Every branch that cannot read a response must name its own reason. If a new branch
    // is added without one, discovery could silently return an empty required set again.
    for (const reason of [
      'ruleset-list-not-paged',
      'ruleset-list-item-metadata-missing',
      'ruleset-detail-metadata-mismatch',
      'ruleset-conditions-malformed',
      'ruleset-rule-type-missing',
      'ruleset-check-entry-malformed',
    ]) {
      expect(releaseStatus).toContain(reason);
    }
  });

  test('validator delegates required-context evaluation to the integration-aware pure matcher', () => {
    expect(releaseStatus).toContain('evaluateRequiredCheckRequirement');
    expect(releaseStatus).toContain('requiredSpecs.values()');
    expect(releaseStatus).toContain('integration_id');
  });

  test('PR events pin the aggregator to the head SHA while retaining the DEPLOY_PREVIEW cap', () => {
    // The PR branch of Resolve target pairs the head SHA (checkout/status)
    // with both --sha and --pr in the aggregator invocation on the SAME line:
    expect(workflow).toMatch(/pull_request\.head\.sha \}\}"; args="--sha \$sha --pr \$\{\{ github\.event\.pull_request\.number \}\}"/);
  });

  test('release-truth-check.js accepts the P2 proof/evidence layers', () => {
    const script = fs.readFileSync(path.join(ROOT, 'scripts', 'release-truth-check.js'), 'utf8');
    expect(script).toContain("argFlag('--deploy-proof')");
    expect(script).toContain("argFlag('--smoke-evidence')");
    expect(script).toContain('DEPLOY_PROD_PROVEN');
  });
});

describe('release-safety P2 — CLI wiring pins (static)', () => {
  const script = fs.readFileSync(path.join(ROOT, 'scripts', 'release-truth-check.js'), 'utf8');

  test('release-truth-check.js consumes the shared verdict module', () => {
    expect(script).toContain("require('./release-safety/release-truth-verdict.js')");
    expect(script).toContain("has('--require-deploy-proof')");
    expect(script).toContain('decideExitCode(final.verdict');
  });

  test('the old inline pending/unknown => CODE_VALID branch is gone', () => {
    expect(script).not.toContain("deploy pending' — code is sound");
    expect(script).not.toContain('code is sound but deploy not proven');
  });
});

describe('Release Truth — trusted exact-commit Codex review', () => {
  const SHA = 'a'.repeat(40);
  const OTHER_SHA = 'b'.repeat(40);
  // Shape verified against real Mallan reviews #701 (clean), #702/#704 (findings).
  const bot = { id: 199175422, login: 'chatgpt-codex-connector[bot]', type: 'Bot' };
  const clean = {
    commit_sha: SHA, status: 'completed', has_any_findings: false, has_unresolved_findings: false,
  };
  const state = (review: Record<string, unknown>, security: Record<string, unknown> = {
    commit_sha: null, status: null, has_any_findings: null, has_unresolved_findings: null,
  }) => ({ code_review: review, security_review: security });
  const receipt = (review: Record<string, unknown> = clean, options = {}) => ({
    id: 10, user: bot, updated_at: '2026-12-26T10:00:00Z',
    html_url: 'https://github.com/mallan67/mallan-nyc/pull/711#issuecomment-10',
    body: '<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ' +
      JSON.stringify(state(review)) + ' -->',
    ...options,
  });

  test('only real, completed, explicitly clean review of the audited full SHA passes', () => {
    const r = evaluateCodexReviewRequirement(SHA, [receipt()]);
    expect(r.record.state).toBe('success');
    expect(r.record.sources[0].commit_sha).toBe(SHA);
    expect(r.pending).toBe(false);
    expect(r.failure).toBeNull();
  });

  test('missing, unavailable, wrong commit, short SHA or generic bot comment remain pending', () => {
    for (const [sha, comments] of [
      [SHA, []], [SHA, null], [SHA, [receipt({ ...clean, commit_sha: OTHER_SHA })]],
      [SHA.slice(0, 7), [receipt()]], [SHA, [receipt(clean, { body: 'Looks good' })]],
    ] as const) {
      expect(evaluateCodexReviewRequirement(sha, comments).pending).toBe(true);
    }
  });

  test('human lookalike, wrong bot id or malformed bot identity cannot grant a pass', () => {
    const otherUsers = [
      { login: 'maya', id: 1, type: 'User' },
      { ...bot, id: 7 },
      { ...bot, type: 'User' },
    ];
    for (const user of otherUsers) {
      expect(evaluateCodexReviewRequirement(SHA, [receipt(clean, { user })]).pending).toBe(true);
    }
    expect(evaluateCodexReviewRequirement(SHA, [receipt(), receipt(clean, { user: { ...bot, id: 7 } })]).pending).toBe(true);
  });

  test('missing, malformed, ambiguous, in-progress or unreadable findings state never passes', () => {
    for (const comment of [
      receipt({ ...clean, status: 'in_progress' }),
      receipt({ ...clean, has_any_findings: null }),
      receipt({ ...clean, has_unresolved_findings: 'false' }),
      receipt({ ...clean, commit_sha: [SHA] }),
      receipt(clean, { body: '<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {broken} -->' }),
      receipt(clean, { body: receipt().body + '\n' + receipt().body }),
      receipt(clean, { updated_at: null }),
    ]) {
      expect(evaluateCodexReviewRequirement(SHA, [comment]).pending).toBe(true);
    }
    expect(evaluateCodexReviewRequirement(SHA, [null]).pending).toBe(true);
  });

  test('findings, unresolved findings and an exact-commit security finding block the release', () => {
    const securityBody = '<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ' +
      JSON.stringify(state(clean, { commit_sha: SHA, status: 'completed', has_any_findings: true, has_unresolved_findings: true })) + ' -->';
    for (const comment of [
      receipt({ ...clean, has_any_findings: true, has_unresolved_findings: true }),
      receipt({ ...clean, has_any_findings: true, has_unresolved_findings: false }),
      receipt({ ...clean, has_unresolved_findings: true }),
      receipt(clean, { body: securityBody }),
    ]) {
      const r = evaluateCodexReviewRequirement(SHA, [comment]);
      expect(r.record.state).toBe('failure');
      expect(r.failure).not.toBeNull();
      expect(r.pending).toBe(false);
    }
  });

  test('latest trusted receipt supersedes an older clean receipt, including a pending re-review', () => {
    const newer = { id: 11, updated_at: '2026-12-26T10:01:00Z' };
    expect(evaluateCodexReviewRequirement(SHA, [receipt(), receipt({ ...clean, status: 'in_progress' }, newer)]).pending).toBe(true);
    expect(evaluateCodexReviewRequirement(SHA, [receipt({ ...clean, has_any_findings: true }, newer), receipt()]).record.state).toBe('failure');
    expect(evaluateCodexReviewRequirement(SHA, [receipt(), receipt({ ...clean, commit_sha: OTHER_SHA }, newer)]).pending).toBe(true);
    expect(evaluateCodexReviewRequirement(SHA, [receipt(), receipt({ ...clean, status: 'in_progress' }, { id: 11 })]).pending).toBe(true);
  });

  // Exercise the entire shipped validator (not a reimplementation of its
  // control flow). GitHub reads return representative REST fixtures; nothing
  // writes a check/status, touches a provider, or consumes GitHub minutes.
  const validator = fs.readFileSync(path.join(ROOT, 'scripts/validate-release-status.js'), 'utf8').replace(/^#![^\n]*\n/, '');
  type Scenario = {
    comments?: unknown; head?: string; pr?: boolean; linked?: unknown;
    prCheck?: string; guardrails?: string; vercel?: string; required?: string;
    reviewStatus?: boolean; badRuleset?: boolean;
    merged?: boolean; treeMatches?: boolean; sourcePreview?: string; auditedCheck?: string; badMerge?: boolean;
  };
  function audit(scenario: Scenario = {}) {
    const repo = 'mallan67/mallan-nyc';
    const now = '2026-12-26T10:00:00Z';
    const reviewedSha = scenario.merged ? OTHER_SHA : SHA;
    const tree = 'c'.repeat(40);
    const pr = { number: 711, head: { sha: scenario.head || reviewedSha }, base: { ref: 'main', repo: { full_name: repo } },
      ...(scenario.merged ? { merged: !scenario.badMerge, merged_at: now, merge_commit_sha: SHA } : {}) };
    const run = (name: string, conclusion: string, id: number) => ({
      name, status: 'completed', conclusion, id, app: { id: 15368 },
      started_at: now, completed_at: now, details_url: 'https://example.test/check',
    });
    const statuses = [{ context: 'Vercel', state: scenario.vercel || 'success', updated_at: now }];
    if (scenario.reviewStatus) statuses.push({ context: 'codex-review', state: 'success', updated_at: now });
    const commands: string[] = [];
    const execSync = (cmd: string): string => {
      commands.push(cmd);
      let payload: unknown;
      if (cmd.includes('repo view --json nameWithOwner')) payload = { nameWithOwner: repo };
      else if (cmd.includes('/check-runs?per_page=100')) payload = { check_runs:
        scenario.merged && cmd.includes('/commits/' + SHA + '/') ?
          (scenario.auditedCheck ? [run('pr-check', scenario.auditedCheck, 3)] : []) : [
            run('pr-check', scenario.prCheck || 'success', 1), run('guardrails', scenario.guardrails || 'success', 2),
          ] };
      else if (cmd.includes('/statuses?per_page=100')) payload =
        scenario.merged && cmd.includes('/commits/' + reviewedSha + '/') ?
          (scenario.sourcePreview === 'absent' ? [] : [{ context: 'Vercel', state: scenario.sourcePreview || 'success', updated_at: now }]) : statuses;
      else if (cmd.endsWith('/git/commits/' + SHA)) payload = { sha: SHA, tree: { sha: tree } };
      else if (cmd.endsWith('/git/commits/' + OTHER_SHA)) payload = { sha: OTHER_SHA, tree: { sha: scenario.treeMatches === false ? 'd'.repeat(40) : tree } };
      else if (cmd.includes('rulesets -f includes_parents=true')) {
        payload = scenario.badRuleset ? {} : [[{ id: 19435006, enforcement: 'active', target: 'branch' }]];
      } else if (cmd.includes('/rulesets/19435006')) payload = {
        id: 19435006, enforcement: 'active', target: 'branch',
        conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
        rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [
          { context: 'pr-check', integration_id: 15368 },
          ...(scenario.required ? [{ context: scenario.required, integration_id: 15368 }] : []),
        ] } }],
      };
      else if (cmd.includes('/commits/' + SHA + '/pulls -f per_page=100')) payload = scenario.linked === undefined ? [[pr]] : scenario.linked;
      else if (cmd.endsWith('/pulls/711')) payload = pr;
      else if (cmd.includes('/issues/711/comments -f per_page=100')) payload = scenario.comments === undefined ? [[receipt({ ...clean, commit_sha: reviewedSha })]] : scenario.comments;
      else throw new Error('Unexpected fixture command: ' + cmd);
      if (payload === null) throw new Error('fixture service unavailable');
      return JSON.stringify(payload);
    };
    const mockRequire = (name: string) => {
      if (name === 'child_process') return { execSync };
      if (name === './release-safety/release-truth-verdict.js') return { evaluateRequiredCheckRequirement, evaluateCodexReviewRequirement };
      throw new Error('Unexpected require: ' + name);
    };
    const stdout: string[] = [];
    const stderr: string[] = [];
    const stopped = {};
    let exitCode: number | undefined;
    const mockProcess = {
      argv: ['node', 'validate-release-status.js', '--sha', SHA, ...(scenario.pr === false ? [] : ['--pr', '711']), '--json'],
      exit: (code: number) => { exitCode = code; throw stopped; },
    };
    // eslint-disable-next-line no-new-func
    try {
      new Function('require', 'process', 'console', validator)(mockRequire, mockProcess, {
        log: (s: string) => stdout.push(s), error: (s: string) => stderr.push(s),
      });
    } catch (error) {
      if (error !== stopped) throw error;
    }
    if (stdout.length !== 1 || stderr.length) throw new Error('validator failed to produce JSON: ' + stderr.join(' '));
    return { result: JSON.parse(stdout[0]), exitCode, commands };
  }

  test('clean exact-head Codex receipt + existing checks + Vercel success reaches PREVIEW, not production', () => {
    const { result, exitCode, commands } = audit();
    expect(result.verdict).toBe('DEPLOY_PREVIEW');
    expect(result.sha).toBe(SHA);
    expect(exitCode).toBe(0);
    expect(result.evaluation.pending).toEqual([]);
    expect(result.evaluation.required_checks.map((c: { name: string }) => c.name)).toEqual(expect.arrayContaining(['pr-check', 'guardrails', 'codex-review']));
    expect(commands.some((c) => c.includes('--paginate --slurp') && c.includes('/issues/711/comments'))).toBe(true);
    expect(commands.some((c) => c.includes('pr view'))).toBe(false);
  });

  test('a successful same-name status, absent API, malformed page or newer PR head cannot substitute for review', () => {
    for (const scenario of [
      { comments: [[]], reviewStatus: true }, { comments: null },
      { comments: [receipt()] }, { comments: [[receipt()], {}] },
      { head: OTHER_SHA }, { comments: [[receipt({ ...clean, commit_sha: OTHER_SHA })]] },
    ]) {
      const { result } = audit(scenario);
      expect(result.verdict).toBe('DEPLOY_PENDING');
      expect(result.evaluation.pending).toContain('codex-review');
    }
    expect(audit({ head: OTHER_SHA }).commands.some((c) => c.includes('/comments'))).toBe(false);
  });

  test('Codex failures and existing CI or deploy failures retain nonzero DEPLOY_FAIL', () => {
    for (const scenario of [
      { comments: [[receipt({ ...clean, has_any_findings: true, has_unresolved_findings: true })]] },
      { prCheck: 'failure' }, { guardrails: 'failure' }, { vercel: 'failure' },
    ]) {
      const { result, exitCode } = audit(scenario);
      expect(result.verdict).toBe('DEPLOY_FAIL');
      expect(exitCode).toBe(1);
      expect(result.evaluation.blocking_failures.length).toBeGreaterThan(0);
    }
  });

  test('active rulesets still control: explicit Claude/other required context or unreadable rulesets block', () => {
    for (const required of ['claude-review', 'another-required-check']) {
      const { result } = audit({ required });
      expect(result.verdict).toBe('DEPLOY_PENDING');
      expect(result.evaluation.pending).toContain(required);
    }
    const { result } = audit({ badRuleset: true });
    expect(result.verdict).toBe('DEPLOY_PENDING');
    expect(result.evaluation.pending).toContain('main-ruleset-required-check-discovery');
  });

  test('merged-main SHA alone may bind only its exact identical reviewed Git tree', () => {
    const { result, exitCode } = audit({ pr: false, merged: true });
    expect(exitCode).toBe(0);
    expect(result.verdict).toBe('DEPLOY_PASS');
    expect(result.evaluation.dependency_target).toEqual({ audited_sha: SHA, reviewed_sha: OTHER_SHA, pr_number: 711, mode: 'merged-identical-tree', tree_sha: 'c'.repeat(40) });
    for (const scenario of [
      { treeMatches: false }, { badMerge: true },
      { sourcePreview: 'absent' }, { comments: [[receipt()]] },
    ]) {
      expect(audit({ pr: false, merged: true, ...scenario }).result.verdict).toBe('DEPLOY_PENDING');
    }
    expect(audit({ pr: true, merged: true }).result.verdict).toBe('DEPLOY_PENDING');
    expect(audit({ pr: false, merged: true, sourcePreview: 'failure' }).result.verdict).toBe('DEPLOY_FAIL');
    expect(audit({ pr: false, merged: true, auditedCheck: 'failure' }).result.verdict).toBe('DEPLOY_FAIL');
  });

  test('actual aggregator preserves dependency results when production and smoke identities match', () => {
    const script = fs.readFileSync(path.join(ROOT, 'scripts/release-truth-check.js'), 'utf8').replace(/^#![^\n]*\n/, '');
    const identity = { verdict: 'MATCH', deployed_sha: SHA, deployment_id: 'dpl_actual', alias_host: 'mallan.nyc' };
    const smoke = {
      passed: true, expected_sha: SHA, deployment_id: 'dpl_actual', base_url: 'https://mallan.nyc',
      observed_at: '2026-12-26T10:00:00Z',
      probes: ['discovery', 'canonical-detail', 'id-alias', 'similar-api'].map(name => ({ name, ok: true })),
    };
    for (const { scenario, verdict, code } of [
      { scenario: { pr: false, merged: true }, verdict: 'PROD_PROVEN', code: 0 },
      { scenario: { pr: false, merged: true, comments: [[receipt({ ...clean, commit_sha: OTHER_SHA, has_any_findings: true })]] }, verdict: 'DEPLOY_INVALID', code: 1 },
      { scenario: { pr: false, merged: true, comments: [[]] }, verdict: 'UNVERIFIED', code: 4 },
      { scenario: { pr: false, merged: true, treeMatches: false }, verdict: 'UNVERIFIED', code: 4 },
      { scenario: { pr: false, merged: true, prCheck: 'failure' }, verdict: 'DEPLOY_INVALID', code: 1 },
    ]) {
      const validated = audit(scenario);
      const stdout: string[] = [];
      let exitCode: number | undefined;
      const stopped = {};
      const mockRequire = (name: string) => {
        if (name === 'fs') return { readFileSync: (file: string) => JSON.stringify(file === 'proof.json' ? identity : smoke) };
        if (name === 'path') return path;
        if (name === './release-safety/release-truth-verdict.js') return { aggregate, decideExitCode, applyProductionIdentityProof };
        if (name === 'child_process') return {
          spawnSync: (_: string, args: string[]) => {
            if (!args[0].endsWith('validate-release-status.js')) throw new Error('unexpected child process');
            return { status: validated.exitCode, stdout: JSON.stringify(validated.result), stderr: '' };
          },
        };
        throw new Error('unexpected require ' + name);
      };
      const mockProcess = {
        argv: ['node', 'release-truth-check.js', '--sha', SHA, '--skip', 'ucba,workflows,migration,claim,live-site', '--deploy-proof', 'proof.json', '--smoke-evidence', 'smoke.json', '--require-deploy-proof', '--json'],
        exit: (n: number) => { exitCode = n; throw stopped; },
      };
      try {
        new Function('require', 'process', 'console', '__dirname', script)(mockRequire, mockProcess, { log: (line: string) => stdout.push(line) }, path.join(ROOT, 'scripts'));
      } catch (error) {
        if (error !== stopped) throw error;
      }
      expect(JSON.parse(stdout[0]).verdict).toBe(verdict);
      expect(exitCode).toBe(code);
    }
  });

  test('SHA-only audit needs an unambiguous exact-head associated PR and never substitutes another commit', () => {
    expect(audit({ pr: false }).result.verdict).toBe('DEPLOY_PASS');
    for (const scenario of [
      { pr: false, head: OTHER_SHA },
      { pr: false, linked: [[]] },
      { pr: false, linked: [[{ base: { repo: { full_name: 123 } }, head: { sha: SHA }, number: 711 }]] },
      { pr: false, linked: [[
        { number: 711, head: { sha: SHA }, base: { repo: { full_name: 'mallan67/mallan-nyc' } } },
        { number: 712, head: { sha: SHA }, base: { repo: { full_name: 'mallan67/mallan-nyc' } } },
      ]] },
    ]) {
      expect(audit(scenario).result.evaluation.pending).toContain('codex-review');
    }
  });
});
