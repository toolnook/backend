![Toolnook](docs/assets/toolnook-logo.svg)

# Toolnook Backend

**A small gateway in front of Stellar Horizon and Soroban RPC.** Apps that read the network ask the same questions many times and run into rate limits. This gateway answers repeats from a short cache, waits and retries when Horizon asks it to, and stops calling a server that is down.

It is also the entry point of AssetScope, which checks an issuer's mints against the bank statement. The checks themselves live in [toolnook/contracts](https://github.com/toolnook/contracts) and the pages in [toolnook/frontend](https://github.com/toolnook/frontend).

> **Status:** early. It has no sign-in, so keep it on localhost or behind something that does.

## Try it

You need Node.js 18 or newer.

```bash
git clone https://github.com/toolnook/backend.git
cd backend
npm ci
npm run build
cp config.example.yaml config.yaml
npm start
```

```bash
curl -i 'http://127.0.0.1:8080/horizon/testnet/ledgers?limit=1&order=desc'
curl -i 'http://127.0.0.1:8080/horizon/testnet/ledgers?limit=1&order=desc'   # x-cache: HIT
```

## What it does

| | |
| --- | --- |
| **Horizon routes** | `horizon: { network: testnet }` serves Horizon's read API under a path. Successful answers are reused for `cacheTtl` ms, identical requests at the same moment share one call, and 429 and 5xx answers are retried after the delay Horizon asks for. |
| **Proxy routes** | `upstreams` forwards to any HTTP or HTTPS server, such as Soroban RPC. `stripPrefix` removes the route's path and `maxBodyBytes` refuses large bodies. |
| **Rate limits** | A token bucket per client address, path or header, for one route or all of them. |
| **Circuit breaker** | After `threshold` failures a route answers 503 at once, and tries again after `resetTimeout` ms. |
| **Operations** | `/health`, Prometheus metrics at `/metrics`, JSON logs, and reload when the config file changes. |

[`config.example.yaml`](config.example.yaml) shows each option. Horizon routes accept GET only, so transactions cannot be submitted through them, and streaming is not supported.

## Run AssetScope

Clone the three repositories side by side, then start one service in each terminal:

```bash
# 1. The checks. They read Horizon through the gateway.
cd contracts
python3 -m pip install -e .
TOOLNOOK_HORIZON_TESTNET_URL=http://127.0.0.1:8080/horizon/testnet \
TOOLNOOK_HORIZON_PUBLIC_URL=http://127.0.0.1:8080/horizon/public \
  asset-scope-api

# 2. The pages
cd frontend
go run ./cmd/assetscope

# 3. The gateway
cd backend
npm ci && npm run build
npm start -- config.assetscope.yaml
```

Open <http://127.0.0.1:8080/issuance.html>.

To see it without a real asset, `npm run e2e` starts all three against a stand-in for Horizon and checks the result. With `KEEP=1` it stays up so you can click around.

## Contribute

See [CONTRIBUTING.md](CONTRIBUTING.md). [MIT License](LICENSE)
