import { Router, type Request, type Response } from 'express';
import type { PriorApproval } from '../publish-replay.js';
import { apiPrincipal } from '../middleware/auth.js';
import {
  getPublishAllStatus,
  MAX_ITEMS,
  requestPublishAllStop,
  reviewPriorAttempts,
  startPublishAllRun,
  type PublishAllDependencies,
} from '../publish-all.js';

/**
 * "Publish everything ready" from the operator UI (operator ask 2026-09-18:
 * "a button in the UI that we can just publish all"). The handler performs
 * zero provider writes: it starts the background publish-all runner, whose
 * every eBay write goes through the armed ceremony CLIs one item at a time
 * (see publish-all.ts). The authenticated click is the operator's one-action
 * batch approval — the same G18 pattern as the armed inventory sweep.
 * GET returns live progress so the page can show each item land.
 */
const EXACT_ROUTE = '/api/listing-publish-all';
const EXACT_STORE = 'usedcameragear.myshopify.com';

function isPriorApprovalList(value: unknown): value is PriorApproval[] {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_ITEMS
    && value.every((item) => typeof item?.sku === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(item.sku)
      && typeof item.approval === 'string' && /^[0-9a-f]{64}$/.test(item.approval))
    && new Set(value.map((item) => item.sku)).size === value.length;
}

export function createListingPublishAllRouter(
  dependencies: PublishAllDependencies & { armedCheck?: () => boolean } = {},
): Router {
  const armedCheck = dependencies.armedCheck
    ?? (() => typeof process.env.PUBLISH_PREFLIGHT_ARGV === 'string'
      && typeof process.env.PUBLISH_DISPATCH_ARGV === 'string');
  const router = Router();

  router.get(EXACT_ROUTE, async (req: Request, res: Response) => {
    const principal = apiPrincipal(req);
    if (principal?.kind !== 'shopify_session'
      || principal.shopifyStoreDomain !== EXACT_STORE) {
      res.status(403).json({ error: 'Requires a signed-in Shopify session' });
      return;
    }
    res.set('Cache-Control', 'no-store');
    if (req.query.review === 'prior') {
      if (principal.subject === null || principal.actorId !== `shopify-user:${principal.subject}`) {
        res.status(403).json({ error: 'Verification requires a signed-in Shopify session' });
        return;
      }
      try {
        const priorAttempts = await reviewPriorAttempts(principal.actorId, dependencies);
        res.json({ schemaVersion: 1, priorAttempts });
      } catch {
        res.status(503).json({ error: 'Could not check previous eBay attempts. Publishing did not start.' });
      }
      return;
    }
    res.json({ schemaVersion: 1, ...getPublishAllStatus() });
  });

  router.post(EXACT_ROUTE, (req: Request, res: Response) => {
    if (req.originalUrl !== EXACT_ROUTE) {
      res.status(403).json({ error: 'Publish-all is scoped to the exact route' });
      return;
    }
    const principal = apiPrincipal(req);
    if (principal?.kind !== 'shopify_session' || principal.shopifyStoreDomain !== EXACT_STORE
      || principal.subject === null || principal.actorId !== `shopify-user:${principal.subject}`) {
      res.status(403).json({ error: 'Publishing requires a signed-in Shopify session' });
      return;
    }
    const keys = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? Object.keys(req.body) : null;
    // A stale tab cannot stop a later batch. The empty approval array is
    // deliberately invalid for starting a batch, even on pre-stop releases.
    if (keys?.includes('stopRun')) {
      const startedAt = req.body?.stopRun;
      if (keys.length !== 2 || !keys.includes('verifyPrevious')
        || !Array.isArray(req.body.verifyPrevious) || req.body.verifyPrevious.length !== 0
        || typeof startedAt !== 'string'
        || startedAt.length !== 24 || !Number.isFinite(Date.parse(startedAt))
        || new Date(startedAt).toISOString() !== startedAt) {
        res.status(400).json({ error: 'Select the current publish run.', code: 'PUBLISH_STOP_INVALID' });
        return;
      }
      if (!requestPublishAllStop(startedAt)) {
        res.status(409).json({
          error: 'That publish run has ended or changed. Check the current progress.',
          code: 'PUBLISH_RUN_CHANGED',
        });
        return;
      }
      res.status(202).json({ schemaVersion: 1, ...getPublishAllStatus() });
      return;
    }
    if (!keys || keys.length > 1 || (keys.length === 1 && keys[0] !== 'verifyPrevious')) {
      res.status(400).json({ error: 'Invalid publish request.', code: 'PUBLISH_REQUEST_INVALID' });
      return;
    }
    if (!armedCheck()) {
      res.status(409).json({
        error: 'Publishing is not armed on the server',
        code: 'PUBLISH_NOT_ARMED',
      });
      return;
    }
    const approvals: unknown = req.body?.verifyPrevious;
    if (approvals !== undefined && !isPriorApprovalList(approvals)) {
      res.status(400).json({ error: 'Review the previous publish attempts again.', code: 'PUBLISH_REVIEW_INVALID' });
      return;
    }
    const result = startPublishAllRun(principal.actorId, dependencies, approvals);
    if (result.unarmed) {
      res.status(409).json({ error: 'Publishing is not configured correctly on the server', code: 'PUBLISH_NOT_ARMED' });
      return;
    }
    if (!result.started) {
      const current = getPublishAllStatus();
      res.status(409).json({
        error: current.state === 'running' ? 'An existing batch is running. Check its progress below.'
          : 'An individual listing action is in progress. This batch did not start. Wait for that action to finish and try again.',
        code: 'PUBLISH_BUSY',
        ...current,
      });
      return;
    }
    res.status(202).json({ schemaVersion: 1, ...getPublishAllStatus() });
  });

  return router;
}

export default createListingPublishAllRouter();
