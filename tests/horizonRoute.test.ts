import { createServer, request, IncomingMessage, Server } from 'http';
import { createServer as createTcpServer } from 'net';
import type { AddressInfo } from 'net';
import { parseConfig } from '../src/config';
import { GatewayServer } from '../src/server';
import { targetFor } from '../src/proxy';
import { HorizonClient, stroopsToXlm } from '../src/stellar/horizon';

const portOf = (server: { address(): unknown }) => (server.address() as AddressInfo).port;

/** A stand-in for Horizon that records requests and plays a script of statuses. */
class FakeHorizon {
  seen: { url?: string; host?: string }[] = [];
  statuses: number[] = [];
  delay = 0;
  server: Server = createServer((req, res) => {
    this.seen.push({ url: req.url, host: req.headers.host });
    const status = this.statuses.shift() ?? 200;
    setTimeout(() => {
      res.writeHead(status, {
        'content-type': 'application/hal+json',
        'latest-ledger': '42',
        ...(status === 429 ? { 'retry-after': '3' } : {}),
      });
      res.end(JSON.stringify({ url: req.url, name: 'Ọ̀yọ́' }));
    }, this.delay);
  });
  listen = () => new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
  close = () => new Promise<void>((done) => this.server.close(() => done()));
  get address() { return `http://127.0.0.1:${portOf(this.server)}`; }
}

describe('HorizonClient', () => {
  let horizon: FakeHorizon;
  let client: HorizonClient;
  let waits: number[];
  beforeEach(async () => {
    horizon = new FakeHorizon();
    await horizon.listen();
    waits = [];
    client = new HorizonClient({
      baseUrl: horizon.address,
      sleep: async (ms) => { waits.push(ms); },
    });
  });
  afterEach(async () => { client.close(); await horizon.close(); });

  test('opens https addresses with TLS', async () => {
    // The first byte of a TLS handshake is 0x16. Plain HTTP would send "G".
    const first = await new Promise<number>((done) => {
      const tcp = createTcpServer((socket) => {
        socket.on('error', () => undefined);
        socket.once('data', (data) => { done(data[0]); socket.destroy(); tcp.close(); });
      });
      tcp.listen(0, '127.0.0.1', () => {
        const secure = new HorizonClient({ baseUrl: `https://127.0.0.1:${portOf(tcp)}`, maxRetries: 0 });
        secure.fetch('/').catch(() => secure.close());
      });
    });
    expect(first).toBe(0x16);
  });

  test('reuses a fresh answer and forgets a stale one', async () => {
    expect((await client.fetch('/accounts/GA')).cached).toBe(false);
    expect((await client.fetch('/accounts/GA')).cached).toBe(true);
    expect(horizon.seen).toHaveLength(1);
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    expect((await client.fetch('/accounts/GA')).cached).toBe(false);
    jest.restoreAllMocks();
  });

  test('shares one request between identical concurrent reads', async () => {
    horizon.delay = 20;
    await Promise.all([1, 2, 3].map(() => client.fetch('/assets?asset_code=NGNT')));
    expect(horizon.seen).toHaveLength(1);
  });

  test('waits as long as Horizon asks, then retries', async () => {
    horizon.statuses = [429, 503];
    expect((await client.fetch('/accounts/GA')).statusCode).toBe(200);
    expect(waits).toEqual([3000, 1000]);
  });

  test('gives up after the last retry and never caches a failure', async () => {
    horizon.statuses = [503, 503, 503];
    expect((await client.fetch('/accounts/GA')).statusCode).toBe(503);
    expect(client.cacheSize()).toBe(0);
  });

  test('keeps the cache within its size', async () => {
    const small = new HorizonClient({ baseUrl: horizon.address, maxEntries: 2 });
    for (const id of ['A', 'B', 'C']) await small.fetch(`/accounts/${id}`);
    expect(small.cacheSize()).toBe(2);
    expect((await small.fetch('/accounts/C')).cached).toBe(true);
    small.close();
  });

  test.each(['//evil.example/x', '/\\evil.example', '@evil.example/', '/../../x'])(
    'keeps %s on the Horizon host',
    async (path) => {
      await client.fetch(path).catch(() => undefined);
      for (const { host } of horizon.seen) expect(host).toBe(new URL(horizon.address).host);
    },
  );
});

test('stroops keep every digit', () => {
  expect(stroopsToXlm('9223372036854775807')).toBe('922337203685.4775807');
  expect(stroopsToXlm(-5)).toBe('-0.0000005');
});

describe('gateway routes', () => {
  let horizon: FakeHorizon;
  let gateway: GatewayServer;
  let port: number;
  const start = async (routes: string) => {
    gateway = new GatewayServer({ config: parseConfig(`port: 0\nhost: 127.0.0.1\n${routes}`) });
    await gateway.listen();
    port = portOf((gateway as unknown as { server: Server }).server);
  };
  beforeEach(async () => { horizon = new FakeHorizon(); await horizon.listen(); });
  afterEach(async () => { await gateway.stop(); await horizon.close(); });

  test('serves Horizon under its prefix and marks cache hits', async () => {
    await start(`routes:
  - id: horizon-testnet
    path: /horizon/testnet
    horizon: { network: testnet, url: "${horizon.address}" }
`);
    const url = `http://127.0.0.1:${port}/horizon/testnet/accounts/GA?limit=1`;
    const first = await fetch(url);
    expect(await first.json()).toEqual({ url: '/accounts/GA?limit=1', name: 'Ọ̀yọ́' });
    expect(first.headers.get('x-cache')).toBe('MISS');
    expect(first.headers.get('latest-ledger')).toBe('42');
    expect((await fetch(url)).headers.get('x-cache')).toBe('HIT');
    expect((await fetch(url, { method: 'POST' })).status).toBe(405);
  });

  test('answers 502 when Horizon cannot be reached', async () => {
    await start(`routes:
  - id: horizon-testnet
    path: /horizon/testnet
    horizon: { network: testnet, url: "http://127.0.0.1:1" }
`);
    expect((await fetch(`http://127.0.0.1:${port}/horizon/testnet/`)).status).toBe(502);
  }, 10_000);

  test('strips the prefix and sends the upstream its own host name', async () => {
    await start(`routes:
  - id: rpc
    path: /rpc
    stripPrefix: true
    upstreams: [{ name: rpc, url: "${horizon.address}/base" }]
`);
    await fetch(`http://127.0.0.1:${port}/rpc/x?y=1`);
    expect(horizon.seen).toEqual([{ url: '/base/x?y=1', host: new URL(horizon.address).host }]);
  });

  test('refuses bodies over the limit, declared or chunked', async () => {
    await start(`routes:
  - id: api
    path: /
    maxBodyBytes: 10
    upstreams: [{ name: api, url: "${horizon.address}" }]
`);
    const post = (headers: Record<string, string>) =>
      new Promise<number | undefined>((done, fail) => {
        const req = request({ port, host: '127.0.0.1', method: 'POST', headers }, (res: IncomingMessage) => {
          res.resume();
          done(res.statusCode);
        });
        req.on('error', fail);
        req.write('x'.repeat(11));
        req.end();
      });
    expect(await post({ 'content-length': '11' })).toBe(413);
    expect(await post({ 'transfer-encoding': 'chunked' })).toBe(413);
    const small = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: 'ok' });
    expect(small.status).toBe(200);
  });
});

test('a request path cannot choose the upstream host', () => {
  const upstream = { name: 'u', url: 'http://upstream.test' };
  const route = { id: 'r', path: '/', upstreams: [upstream] };
  expect(targetFor(route, upstream, '//evil.example/x').host).toBe('upstream.test');
});

test.each([
  'horizon: { network: main }',
  'horizon: { network: testnet, url: "ftp://x" }',
  'horizon: { network: testnet, cacheTtl: -1 }',
])('refuses the config %s', (line) => {
  expect(() => parseConfig(`port: 1\nroutes:\n  - id: h\n    path: /h\n    ${line}\n`)).toThrow('horizon');
});
