export { createMcpGateway } from "./core/gateway.js";
export { GatewayError, ConfigError, ERROR_MESSAGES } from "./core/errors.js";
export type { ErrorCode } from "./core/errors.js";
export type {
  Actor,
  ApprovalDecision,
  ApprovalRequest,
  AuditConfig,
  AuditInput,
  AuditRecord,
  AuditSink,
  ExecutionContext,
  GatewayInfo,
  GatewayPolicyConfig,
  HttpOptions,
  LegacyToolDefinition,
  McpGateway,
  NodeHandler,
  RedactionConfig,
  RedactionPattern,
  RiskLevel,
} from "./core/types.js";
export { bearerAuthenticator, parseTokenList } from "./auth/authenticator.js";
export type { Authenticator, StaticToken } from "./auth/authenticator.js";
export { jwtAuthenticator } from "./auth/jwt.js";
export type { JwtOptions } from "./auth/jwt.js";
export { webhookApprover } from "./policies/hitl-gate.js";
export { Redactor, REDACTED } from "./policies/pii-redactor.js";
export { FileAuditSink, NullAuditSink } from "./telemetry/audit-logger.js";
export { verifyAuditLog, verifyAuditChain } from "./telemetry/audit-verify.js";
export type { VerifyResult } from "./telemetry/audit-verify.js";
export { loadManifest, parseManifest, buildGateway } from "./config/loader.js";
export { manifestJsonSchema } from "./config/manifest-schema.js";
export { mcpMiddleware } from "./transports/express.js";
export { mcpPlugin } from "./transports/fastify.js";
