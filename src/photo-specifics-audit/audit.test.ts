import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { parseEbayCategorySchema } from '../server/ebay-category-aspects.js';
import { auditSnapshot, type Readers } from './audit.js';
import { runAudit } from './index.js';

const file = fileURLToPath(new URL('./example.json', import.meta.url));
const row = JSON.parse(readFileSync(file, 'utf8')).rows[0];
const { sku, listingId } = row;

function readers() {
  const observedAtUtc = new Date().toISOString();
  const shopify = { sku, title: row.title, productStatus: 'ACTIVE', available: 1, productId: 'p', variantId: 'v' };
  const active = {
    lastVerifiedAtUtc: observedAtUtc, lifecycleStatus: 'active', shopify,
    ebay: { sku, activeMatchCount: 1, unpublishedArtifactCount: 0, listingId, offerId: null },
    audit: { verified: true, currentRemoteStateVerified: true, evidenceState: 'live_verified', attentionReasons: [] },
  };
  const snapshot = {
    rows: [active], observedAtUtc, coverage: {
      shopify: { paginationComplete: true, storeDomain: 'usedcameragear.myshopify.com', observedAtUtc },
      ebay: { observedAtUtc, marketplaceId: 'EBAY_US', sellerAccountVerified: true, trading: { paginationComplete: true },
        inventory: { inventoryItemsComplete: true, offersComplete: true, unpublishedArtifactsChecked: true } },
    },
  };
  const ebay = {
    evidence: { complete: true, remoteReadPerformed: true }, management: { lifecycleAligned: true },
    identity: { sellerId: 'usedcameragear', marketplaceId: 'EBAY_US', sku, listingId, offerId: null,
      shopifyProductId: 'p', shopifyVariantId: 'v' },
    actual: { lifecycle: { active: true }, content: { title: row.draftTitle, descriptionHtml: '<p>private</p>' },
      category: { primary: { id: row.categoryId } }, aspects: row.existing, identifiers: row.identifiers },
  };
  const content = { ...row, descriptionHtml: '<p>private</p>' };
  const mocks = {
    catalog: vi.fn(async () => snapshot), details: vi.fn(async () => ({ shopify: content, ebay })),
    taxonomy: vi.fn(async () => parseEbayCategorySchema(row.categoryId, row.taxonomy)),
    pause: vi.fn(async () => undefined),
  };
  return { snapshot, ebay, content, mocks, connect: async () => mocks as unknown as Readers };
}

describe('existing listing item specifics audit', () => {
  it('does not connect when reading a snapshot, exposes only additions and leaves supplied values alone', async () => {
    const connect = vi.fn(async (): Promise<Readers> => { throw new Error('Unexpected live connection'); });
    const result = await runAudit(['--snapshot', file], connect);
    expect(connect).not.toHaveBeenCalled();
    expect(result).toMatchObject({ previewOnly: true, apply: false, externalWritesPerformed: 0,
      mode: 'snapshot', rows: [{ sku, listingId, status: 'suggestions', additions: {
        Series: ['Sony Cyber-shot'], 'Maximum Resolution': ['20.1 MP'],
      } }] });
    for (const name of ['Model', 'Brand', 'MPN', 'Charger Included', 'Manufacturer Warranty']) {
      expect(result.rows[0]?.additions).not.toHaveProperty(name);
    }
    expect(JSON.stringify(result)).not.toContain('<p>');
  });

  it('rejects unbounded, ambiguous and write-like requests before connecting', async () => {
    const connect = vi.fn(async (): Promise<Readers> => { throw new Error('Unexpected live connection'); });
    for (const args of [[], ['--live'], ['--live', '--sku', '*'], ['--live', '--sku', sku, '--apply'],
      ['--live', '--sku', sku, '--sku', sku], ['--snapshot', file, '--live'], ['--live', '--all'],
      ['--live', ...Array.from({ length: 11 }, (_, i) => ['--sku', 'SKU-' + i]).flat()]]) {
      await expect(runAudit(args, connect)).rejects.toThrow();
    }
    expect(connect).not.toHaveBeenCalled();
    expect(() => auditSnapshot({ rows: [row, row] })).toThrow();
  });

  it('never suggests a patch on a conflicting catalog code, inventory item or category', () => {
    for (const drift of [
      { identifiers: { upc: ['027242912427'] } }, { inventoryIdentifiers: { mpn: 'DSC-RX100M6' } },
      { identifiers: { brand: 'Canon' } }, { identifiers: { epid: '1' }, inventoryIdentifiers: { epid: '2' } },
      { inventoryAspects: { Color: ['Yellow'] } }, { taxonomy: { ...row.taxonomy, categoryId: '3323' } },
    ]) {
      expect(auditSnapshot({ rows: [{ ...row, ...drift }] })).toMatchObject([{ status: 'review', additions: {} }]);
    }
  });

  it('uses a complete exact fresh join, paces live rows and never echoes provider content', async () => {
    const { connect, mocks } = readers();
    const result = await runAudit(['--live', '--sku', sku, '--sku', 'other'], connect);
    expect(result).toMatchObject({ mode: 'live', externalWritesPerformed: 0,
      rows: [{ status: 'suggestions', sku, listingId }, { status: 'review', sku: 'other', additions: {} }] });
    expect(mocks.pause).toHaveBeenCalledTimes(1);
    expect(mocks.details).toHaveBeenCalledTimes(1);
    expect(mocks.taxonomy).toHaveBeenCalledWith('31388');
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('rejects incomplete, stale or duplicate catalog snapshots before direct detail reads', async () => {
    for (const fault of ['stale', 'incomplete', 'multiple']) {
      const { connect, mocks, snapshot } = readers();
      if (fault === 'stale') snapshot.observedAtUtc = new Date(0).toISOString();
      if (fault === 'incomplete') snapshot.coverage.ebay.inventory.offersComplete = false;
      if (fault === 'multiple') snapshot.rows.push(snapshot.rows[0]!);
      expect((await runAudit(['--live', '--sku', sku], connect)).rows).toMatchObject([{ status: 'review', additions: {} }]);
      expect(mocks.details).not.toHaveBeenCalled();
    }
  });

  it('rejects a moved item or SKU and suppresses failed read bodies', async () => {
    for (const fault of ['sku', 'listing', 'failed']) {
      const { connect, mocks, content, ebay } = readers();
      if (fault === 'sku') content.variantSku = 'other';
      if (fault === 'listing') ebay.identity.listingId = 'other';
      if (fault === 'failed') mocks.details.mockRejectedValueOnce(new Error('private'));
      const result = await runAudit(['--live', '--sku', sku], connect);
      expect(result.rows).toMatchObject([{ status: 'review', additions: {} }]);
      expect(mocks.taxonomy).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain('private');
    }
  });
});
