/// <reference types="jest" />
/**
 * DELETE /api/crm/listings/[id] — CRM-only guard.
 *
 * Only CRM-created listings (mls_id=null) can be withdrawn.
 * Cotality-synced listings (mls_id set) return 409.
 */

import { readFileSync } from 'fs';
import * as path from 'path';
import { runInNewContext } from 'node:vm';

const ROUTE_PATH = path.resolve(__dirname, '../../app/api/crm/listings/[id]/route.ts');
const routeSource = readFileSync(ROUTE_PATH, 'utf-8');

const PANELS_PATH = path.resolve(__dirname, '../../public/crm/js/dashboard/panels.js');
const panelsSource = readFileSync(PANELS_PATH, 'utf-8');

describe('DELETE listing guard — CRM-created only', () => {
  test('backend blocks DELETE for listings with mls_id', () => {
    expect(routeSource).toMatch(/if\s*\(listing\.mls_id\)/);
    expect(routeSource).toMatch(/Only CRM-created listings can be withdrawn/);
    expect(routeSource).toMatch(/status:\s*409/);
  });

  test('backend sets status to Withdrawn on success', () => {
    expect(routeSource).toMatch(/status:\s*"Withdrawn"/);
  });

  // Execute the actual worklist renderer rather than matching a source string.
  // No API writes, browser state, or timers beyond the completed read promises.
  const ownListing = {
    id: '101', listing_id: 'SL-TEST', listing_type: 'sale',
    address: { full: '100 Example Street' }, status: 'Active',
    list_price: 500000, mls_id: null,
    workspace_capabilities: { mayManageMallanLocalListing: true, sourceClass: 'mallan-local' },
  };

  async function renderListing(overrides: Record<string, unknown>, side: string = 'sale') {
    const content = { innerHTML: '' };
    const error = jest.fn();
    const listing = { ...ownListing, ...overrides };
    const panels = runInNewContext(panelsSource + '\nPanels;', {
      Utils: { esc: (v: unknown) => String(v ?? ''), formatMoney: String, formatDate: String },
      CRM: { getContent: () => content, setPanelTitle: jest.fn() },
      UI: { loading: () => 'Loading', statusBadge: String, emptyState: () => 'Empty' },
      MallanAPI: {
        listings: { list: async () => ({ listings: [listing], total: 1 }) },
        _fetch: async () => ({ deals: [] }),
      },
      localStorage: { getItem: () => null },
      console: { error },
    }) as { myListings: () => void; _switchMyListingsType: (type: string) => void };
    panels.myListings();
    await new Promise<void>(resolve => setImmediate(resolve));
    if (side === 'rental') panels._switchMyListingsType('rental');
    expect(error).not.toHaveBeenCalled();
    expect(content.innerHTML).toContain('Open listing');
    return content.innerHTML;
  }

  test.each(['sale', 'rental'])('own unpublished %s listing keeps its withdraw action', async side => {
    const html = await renderListing({
      listing_type: side === 'rental' ? 'rent' : 'sale',
      listing_id: side === 'rental' ? 'RL-TEST' : 'SL-TEST',
    }, side);
    expect(html).toContain('title="Withdraw Listing"');
    expect(html).toContain('data-listing-id="101"');
    expect(html).toContain('Panels._deleteListing(this.dataset.listingId, this.dataset.listingAddress)');
  });

  test.each([
    ['MLS-linked', { mls_id: 'RLS-123' }],
    ['unknown MLS identity', { mls_id: undefined }],
    ['source-owned', { workspace_capabilities: { mayManageMallanLocalListing: false, sourceClass: 'third-party-rls' } }],
    ['missing capabilities', { workspace_capabilities: undefined }],
    ['already withdrawn', { status: 'Withdrawn' }],
  ] as const)('frontend has no withdraw action for %s', async (_label, overrides) => {
    const html = await renderListing(overrides);
    expect(html).not.toContain('title="Withdraw Listing"');
  });

  test('GET endpoint returns mls_id for frontend filtering', () => {
    const getRoute = readFileSync(
      path.resolve(__dirname, '../../app/api/crm/listings/route.ts'), 'utf-8'
    );
    expect(getRoute).toMatch(/mls_id:\s*true/);
  });
});
