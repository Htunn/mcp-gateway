# Contributing

Thanks for helping. This project is spec-driven: behaviour is defined in [specs/SPEC-001-mcp-gateway.md](specs/SPEC-001-mcp-gateway.md) and its decision records. Changes that alter behaviour start with a spec change (Change Log entry and, for significant decisions, a new ADR or SDR), not with code.

## Workflow

```sh
npm ci
npm run lint
npm run typecheck
npm test                 # unit + integration + built-CLI end-to-end tests
npm run test:coverage    # coverage thresholds are enforced
```

* Node.js 22 or newer.
* Every acceptance criterion (AC-n) must have an automated test; cite the ID in the test name.
* Security-relevant changes (auth, adapters, redaction, audit) need a negative test that fails without the fix.
* Never log tool arguments, backend responses or secrets. Errors returned to clients carry a code and fixed message only.
* Use [Conventional Commits](https://www.conventionalcommits.org) (`feat:`, `fix:`, `docs:`, `chore:`). Breaking changes to the SDK, manifest schema, CLI flags, error codes or the audit record `schema` require a major version.

## Reporting vulnerabilities

See [SECURITY.md](SECURITY.md); do not file them as public issues.
