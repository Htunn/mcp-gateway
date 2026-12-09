# Contributing

Thanks for helping. For anything beyond a small fix, please open an issue first to agree on the behaviour you want to change.

## Workflow

```sh
npm ci
npm run lint
npm run typecheck
npm test                 # unit + integration + built-CLI end-to-end tests
npm run test:coverage    # coverage thresholds are enforced
```

* Node.js 22 or newer.
* Every behaviour change needs an automated test.
* Security-relevant changes (auth, adapters, redaction, audit) need a negative test that fails without the fix.
* Never log tool arguments, backend responses or secrets. Errors returned to clients carry a code and fixed message only.
* Use [Conventional Commits](https://www.conventionalcommits.org) (`feat:`, `fix:`, `docs:`, `chore:`). Breaking changes to the SDK, manifest schema, CLI flags, error codes or the audit record `schema` require a major version.

## Reporting vulnerabilities

See [SECURITY.md](SECURITY.md); do not file them as public issues.
