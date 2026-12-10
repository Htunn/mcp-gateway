# Security guide

This page explains what the gateway protects against, how, and what remains your responsibility. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## Threat model

The gateway sits between an AI agent and a legacy system.

* **Untrusted:** the agent and its tool arguments (prompt-injectable), network clients, and anything a legacy backend returns.
* **Trusted:** the operator, the manifest or SDK code that defines tools, the identity provider, and the host running the gateway.

It is a policy-enforcement point for *tool calls*. It is not a sandbox for the legacy system, a prompt-injection filter, or an identity provider.

## Controls

| Risk | Control | Notes |
|------|---------|-------|
| Unauthenticated access | HTTP refuses to start without bearer, JWT or a host authenticator | `--insecure-no-auth` works on loopback only |
| Browser attacks (DNS rebinding, cross-site calls) | `Origin` allow-list (403 otherwise), loopback bind by default | A present `Origin` must be listed |
| Brute force and floods | Constant-time token compare, 20 failed attempts/min/address, 60 requests/min/actor, 1 MiB bodies, 16 concurrent calls | Limits are configurable |
| Excessive agency | `readOnlyMode: true` by default; per-tool `risk`; `allowedRoles`; mandatory approval for destructive tools | Approval fails closed |
| Argument and template injection | Strict schemas, per-property patterns and length caps, context-aware escaping, leading-dash rejection, control-character rejection | Your `pattern`s are the first line of defence |
| SSRF | Fixed scheme/host/port, `allowedHosts`, no redirects, connect-time address screening (loopback, link-local/metadata, CGNAT, multicast) | |
| Command injection | `shell: false`, absolute command, argv array, scrubbed environment | The command itself is trusted |
| Data leakage to the model | Key and pattern redaction, `outputFields` projection, hidden-character stripping, size cap | Redaction is best effort |
| Information leakage in errors | Fixed code plus message; details only in the (redacted) audit record | |
| Missing or altered evidence | Hash-chained append-only audit log; mutating calls fail closed if the intent record cannot be written | See [audit log](audit-log.md) for limits |
| Supply chain | Lockfile, `npm audit` gate, provenance on every release, CycloneDX SBOM, SHA-pinned CI actions, no install scripts | [Verify a release](../RELEASING.md#verifying-a-release-adopters) |

## What it does not do

* **Prompt injection inside legitimate data.** If a backend returns text that tells the model to misbehave, the gateway cannot tell. It limits size and removes hidden characters, and `outputFields` lets you return only the fields you need.
* **Find unknown PII.** Redaction matches key names and known patterns. Prefer allow-lists (`outputFields`) for sensitive tools.
* **Terminate TLS.** It speaks plain HTTP. Put a TLS reverse proxy or ingress in front of any non-loopback listener.
* **Provide tamper-proof storage.** The audit chain is tamper-*evident*. Truncating the newest records is not detectable from the file alone; ship the log off-host.
* **Authorise at the data level.** `allowedRoles` gates tools, not rows. Encode row-level rules in the legacy system or in the tool.
* **Support Windows for the CLI adapter** (process-group kill is POSIX).
* **Certify compliance.** The controls are designed with IM8, NIST SP 800-53 (AC, AU, SI, SC families) and the OWASP LLM Top 10 in mind. That is an aid for your assessment, not a certification.

## Hardening checklist

1. Run behind TLS; keep `server.host` on loopback or a private interface; restrict egress to the legacy hosts with a network policy.
2. Use tokens of at least 32 random bytes and rotate them, or prefer JWT from your identity provider so each user is a distinct actor in the audit log.
3. Keep `readOnlyMode: true` unless a tool needs writes. For writes, configure an approver (signed webhook), a durable audit file, and the narrowest `allowedRoles`.
4. Write a tight `pattern` and `maxLength` for every argument, and use `outputFields` for sensitive responses.
5. Set `allowedHosts` to exact `host:port` values and never point it at `localhost` or metadata addresses.
6. Treat `gateway.yaml` as code: review changes, restrict file permissions, keep secrets in environment variables.
7. Ship the audit JSONL off-host; run `mcp-gateway audit-verify` on a schedule and alert on failure or on orphaned intents.
8. Alert on `mcp_gateway_audit_write_failures_total`, sustained `mcp_gateway_policy_denials_total`, and readiness failures (see [deployment](deployment.md#alerting)).
9. Pin the package version (or image digest) and verify provenance before upgrading.
10. Keep Node.js on a supported LTS line (22 or newer).

## Accepted limits worth knowing

* Redaction regexes you supply run under a 50 ms budget; a slow pattern masks the whole value rather than risking a leak.
* A crash between executing a mutating call and writing its result record leaves an *intent without a result*. `audit-verify --report-orphans` lists them so you can reconcile with the backend.
* The manifest author is trusted: a manifest can point a CLI tool at any binary. Gate manifest changes in review.
