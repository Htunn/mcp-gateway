# Documentation

| Guide | What it covers |
|-------|----------------|
| [API reference](api.md) | The embedded SDK: `createMcpGateway`, tool definitions, policy and HTTP options, authenticators, approval hooks, error codes, framework mounting |
| [Configuration reference](configuration.md) | The `gateway.yaml` manifest, every field and default, template slots, CLI flags and exit codes |
| [Security guide](security.md) | Threat model, what each control does and does not protect against, operator hardening checklist |
| [Audit log](audit-log.md) | Record format, hash chain, rotation, `audit-verify`, what the log can and cannot prove |
| [Local development](local-development.md) | Run a mock legacy estate and the gateway together, the demo scenarios, and the end-to-end suite |
| [Deployment and operations](deployment.md) | Container image, Kubernetes, health and metrics endpoints, alerting, upgrade and rollback |

New here? Start with the [README](../README.md) quick start, then read the [security guide](security.md) before exposing anything beyond localhost.
