# Changelog

All notable changes to Toolnook Backend are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- `horizon` routes, served by the caching Horizon client, which no route used before
- `stripPrefix` and `maxBodyBytes` for proxy routes
- `npm run e2e`, which runs all three Toolnook services together

### Fixed
- Horizon could not be reached: the client used an HTTP agent for HTTPS addresses, and the proxy sent plain HTTP to them
- Upstreams received the gateway's `Host` header instead of their own
- A path such as `//host/x` could choose the upstream host
- The retry on 429 that the Horizon client described did not exist
- Amounts above 2^53 stroops lost digits
- The default public Soroban RPC address did not exist

### Changed
- The example config listens on 127.0.0.1
- Removed the `lint` script, which called a tool that was never installed

## [0.1.0] — 2026-11-03

### Added
- Stellar Horizon client with response caching and network passphrase validation
- Network configuration module with public/testnet endpoint resolution
- Horizon health checking endpoint
- Stroop-to-XLM conversion utilities
- Stellar account ID and transaction hash validation
- YAML-based route configuration with validation
- Path-prefix, exact-path, header-based, and HTTP method routing
- Token-bucket rate limiter (per-route and global)
- Circuit breaker with closed → open → half-open state machine
- Reverse proxy with round-robin load balancing
- Structured JSON logging
- Prometheus-format metrics endpoint
- Config hot-reload via file watching
- Graceful shutdown on SIGINT/SIGTERM
- Full test suite including Stellar module tests
- CI workflow for GitHub Actions
- Issue templates and PR template

[0.1.0]: https://github.com/toolnook/backend/releases/tag/v0.1.0
