/**
 * Serves a gateway route from Stellar Horizon through the caching client.
 */

import type { IncomingMessage, ServerResponse } from 'http';
import type { Logger } from './logger';
import type { ProxyResult } from './proxy';
import type { HorizonClient } from './stellar/horizon';
import type { RouteConfig } from './types';

export interface HorizonRouteOptions {
  route: RouteConfig;
  client: HorizonClient;
  logger: Logger;
  req: IncomingMessage;
  res: ServerResponse;
}

/** Answer one GET. Submitting transactions is not offered here. */
export async function serveHorizon(opts: HorizonRouteOptions): Promise<ProxyResult> {
  const { route, client, logger, req, res } = opts;
  const upstream = `horizon-${client.getNetwork()}`;
  const start = Date.now();
  const finish = (
    statusCode: number,
    body: string,
    headers: Record<string, string> = {},
  ): ProxyResult => {
    res.writeHead(statusCode, { 'content-type': 'application/json', ...headers });
    res.end(body);
    return { statusCode, upstream, durationMs: Date.now() - start };
  };

  if (req.method !== 'GET') {
    return finish(405, JSON.stringify({ error: 'Only GET is supported' }), { allow: 'GET' });
  }
  try {
    const path = (req.url ?? '/').slice(route.path.length) || '/';
    const answer = await client.fetch(path);
    const headers: Record<string, string> = { 'x-cache': answer.cached ? 'HIT' : 'MISS' };
    for (const name of ['content-type', 'latest-ledger', 'retry-after']) {
      const value = answer.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    return finish(answer.statusCode, answer.body, headers);
  } catch (error) {
    logger.error('Horizon error', { routeId: route.id, error: (error as Error).message });
    return finish(502, JSON.stringify({ error: 'Horizon is unavailable', upstream }));
  }
}
