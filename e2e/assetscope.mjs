// Starts the Contracts API, the dashboard and this gateway against a stand-in
// for Horizon, then runs an issuance check through all of them.
//
//   npm run build && npm run e2e
//
// Expects ../contracts and ../frontend beside this repository. Set PYTHON to
// use a particular interpreter, and KEEP=1 to leave everything running.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { parse, stringify } = createRequire(import.meta.url)('yaml');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ISSUER = `G${'A'.repeat(55)}`;
const HOLDER = `G${'B'.repeat(55)}`;

const payment = (id, from, to, amount, memo) => ({
  id: String(id), paging_token: String(id), type: 'payment', transaction_successful: true,
  source_account: from, from, to, amount, asset_type: 'credit_alphanum4', asset_code: 'NGNT',
  asset_issuer: ISSUER, transaction_hash: String(id).repeat(64).slice(0, 64),
  created_at: '2026-12-01T10:00:00Z', transaction: { memo_type: 'text', memo },
});
const payments = [
  payment(1, ISSUER, HOLDER, '1000.0000000', 'DEP-1'),
  payment(2, ISSUER, HOLDER, '250.0000000', 'DEP-2'),
  payment(3, ISSUER, HOLDER, '250.0000000', 'DEP-2'),
  payment(4, ISSUER, HOLDER, '9000.0000000', 'NO-SUCH-DEPOSIT'),
  payment(5, HOLDER, ISSUER, '400.0000000', 'PAY-1'),
];
const bank = `reference,direction,amount,booked_on
DEP-1,in,1000,2026-12-01
DEP-2,in,250,2026-12-01
DEP-3,in,75.50,2026-12-02
PAY-1,out,400,2026-12-02
`;
const asset = {
  asset_code: 'NGNT', asset_issuer: ISSUER, balances: { authorized: '10100.0000000' },
  claimable_balances_amount: '0', liquidity_pools_amount: '0', contracts_amount: '0',
};

let horizonReads = 0;
const horizon = createServer((req, res) => {
  horizonReads++;
  const records = req.url.includes('/payments') ? payments : [asset];
  res.writeHead(200, { 'content-type': 'application/hal+json' });
  res.end(JSON.stringify({ _embedded: { records } }));
});
await new Promise((done) => horizon.listen(0, '127.0.0.1', done));

// The committed config, with only the Horizon address changed.
const config = parse(readFileSync(join(root, 'config.assetscope.yaml'), 'utf-8'));
config.routes.find((r) => r.id === 'horizon-testnet').horizon.url =
  `http://127.0.0.1:${horizon.address().port}`;
const configPath = join(mkdtempSync(join(tmpdir(), 'assetscope-')), 'config.yaml');
writeFileSync(configPath, stringify(config));

const children = [];
const start = (command, args, options) => {
  // Its own process group, so "go run" and the program it starts both stop.
  const child = spawn(command, args, { stdio: 'inherit', detached: true, ...options });
  children.push(child);
};
const stop = () => {
  for (const { pid } of children) {
    try { process.kill(-pid); } catch { /* already gone */ }
  }
  horizon.close();
};
process.on('SIGINT', () => { stop(); process.exit(130); });

const gateway = 'http://127.0.0.1:8080';
async function ready(url) {
  for (let i = 0; i < 120; i++) {
    const ok = await fetch(url).then((r) => r.ok, () => false);
    if (ok) return;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`${url} did not start`);
}

try {
  start(process.env.PYTHON ?? 'python3', ['-m', 'ledgerlite.asset_scope_api'], {
    cwd: join(root, '../contracts'),
    env: {
      ...process.env,
      PYTHONPATH: 'src',
      TOOLNOOK_HORIZON_TESTNET_URL: `${gateway}/horizon/testnet`,
    },
  });
  start('go', ['run', './cmd/assetscope'], { cwd: join(root, '../frontend') });
  // Wait on each service directly: failures through the gateway would open
  // its circuit breaker.
  await ready('http://127.0.0.1:8091/api/assetscope/health');
  await ready('http://127.0.0.1:8090/issuance.html');
  start('node', ['dist/index.js', configPath], { cwd: root });
  await ready(`${gateway}/health`);

  const page = await fetch(`${gateway}/issuance.html`);
  assert.match(await page.text(), /Match mints to the bank/);

  const check = async (body) => {
    const response = await fetch(`${gateway}/api/assetscope/issuance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ asset_code: 'NGNT', asset_issuer: ISSUER, network: 'testnet', ...body }),
    });
    return { status: response.status, body: await response.json() };
  };

  const { status, body: report } = await check({ bank_csv: bank });
  assert.equal(status, 200);
  assert.deepEqual(report.matched.map((m) => m.reference), ['DEP-1', 'PAY-1']);
  assert.deepEqual(report.findings.map((f) => f.code).sort(), [
    'deposit_not_minted', 'duplicate_mint', 'mint_without_deposit',
  ]);
  assert.deepEqual(report.totals, {
    minted: '10500', burned: '400', net_issued: '10100', supply_on_network: '10100',
  });

  const before = horizonReads;
  await check({ bank_csv: bank });
  assert.equal(horizonReads, before, 'the second check should come from the gateway cache');
  assert.equal((await check({ bank_csv: 'nonsense' })).status, 400);

  console.log('\nAll three services agree: 2 matched, 3 to review.');
  if (process.env.KEEP) await new Promise(() => console.log(`Open ${gateway}/issuance.html`));
} finally {
  stop();
}
