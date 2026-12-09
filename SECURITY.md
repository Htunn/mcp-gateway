# Security Policy

## Reporting a vulnerability

Please **do not** open a public issue. Use GitHub's private vulnerability reporting:
<https://github.com/Htunn/mcp-gateway/security/advisories/new>

Include the affected version, a description, reproduction steps or a proof of concept, and the impact you expect. You will get an acknowledgement within 3 working days. We follow a 90-day coordinated disclosure window: we aim to ship a fix and an advisory within 90 days of the report, and ask that you keep details private until then.

## Supported versions

Only the latest minor release line receives security fixes while the project is pre-1.0.

## Scope

In scope: authentication and origin checks, the policy pipeline, template/argument injection, outbound request guards (SSRF), CLI execution, redaction, error sanitisation, audit-log integrity, and supply-chain issues in published artifacts.

Out of scope: vulnerabilities in your own legacy systems, TLS termination you operate in front of the gateway, and a manifest author deliberately configuring a dangerous command (the manifest is trusted, code-equivalent input).

## Hardening checklist for operators

1. Run behind TLS; keep `server.host` on loopback or a private interface.
2. Use tokens of at least 32 random bytes, rotated regularly; prefer JWT from your IdP for per-user identity.
3. Keep `readOnlyMode: true` unless a tool needs writes; wire a real approval webhook for `write`/`destructive` tools.
4. Set `allowedHosts` to exact `host:port` values and restrict egress with a network policy.
5. Ship the audit JSONL off-host; run `mcp-gateway audit-verify` on a schedule and alert on failure.
6. Pin the package version and verify npm provenance.
