# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.2] - 2026-12-12

Security patch release. No API, manifest or behaviour changes.

### Security
- Fixed a regular-expression denial of service in the best-effort XML redaction fallback (used only when a backend response is not parseable XML). A crafted body such as `<- <- <- …` took quadratic time (about 1.3 s for 96 KB), blocking the event loop. The fallback is now a single linear pass with identical output. Affects 0.1.0 and 0.1.1; upgrade to 0.1.2.

## [0.1.1] - 2026-12-10

Documentation and developer-tooling release. There are no changes to the library or CLI code since 0.1.0.

### Added
- Mock legacy estate (`examples/mock-legacy`: SOAP, REST, slow, redirect, oversized and faulting endpoints, a signed approval webhook, and a CLI report program), a ready local-dev manifest, and `npm run dev`, `npm run dev:mock` and `npm run dev:demo` for one-command local end-to-end development. Not part of the published package.
- End-to-end suite that runs the real gateway against the mock estate (`test/mock-legacy.test.ts`).
- Local development guide (`docs/local-development.md`), and a "Try it without a legacy system" section in the README.

### Changed
- `RELEASING.md` documents the npm `E404` symptom of a missing or mismatched Trusted Publisher and how to re-run a failed release.

## [0.1.0] - 2026-12-10

### Added
- Embedded SDK: `createMcpGateway()` with a framework-agnostic `handler()` (Express, Fastify and `node:http`) and stdio transport.
- Sidecar CLI: `mcp-gateway --config gateway.yaml` over stdio or stateless Streamable HTTP, `--validate`, `--allow-write`, `--insecure-no-auth`, `audit-verify`; health, readiness and Prometheus metrics endpoints; graceful drain on SIGTERM.
- Mandatory policy pipeline: RBAC, strict Zod validation, read-only default, approval gate (callback or HMAC-signed webhook), audit intent/result, timeouts, redaction, output projection and truncation.
- Adapters: in-process function, guarded HTTP/SOAP (host allow-list, no redirects, address screening, size caps, context-aware template escaping) and CLI (`shell: false`, scrubbed environment, process-group kill).
- Authentication: bearer tokens (constant-time), JWT (HS256/RS256/ES256, JWKS), Origin validation, rate limits and body limits.
- Tamper-evident hash-chained JSONL audit log with rotation and `verifyAuditLog()`.
- JSON Schema for editor validation of `gateway.yaml`.
- Documentation: API reference, configuration reference, security guide, audit log guide and deployment guide under `docs/`.
- `registerTool` is generic, so `execute` arguments are typed from the tool's Zod `inputSchema`.
- Optional OpenTelemetry spans when `@opentelemetry/api` is installed.
- Release pipeline: tag-triggered GitHub Actions workflow publishing to npm with Trusted Publishing (OIDC, no stored token) and provenance, a CycloneDX SBOM and checksums on the GitHub release, and a multi-arch container image (`ghcr.io/htunn/mcp-gateway`) with provenance; manual dry-run mode.
- CI on Linux and macOS, CodeQL, dependency review, workflow lint, package export checks (`publint`, `are-the-types-wrong`), container image smoke test; Dockerfile and Kubernetes examples; `RELEASING.md`.

### Notes
- Requires Node.js 22 or newer.
