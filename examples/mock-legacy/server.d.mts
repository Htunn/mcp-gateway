export const DEFAULTS: Readonly<{ host: string; port: number; erpToken: string; approverSecret: string }>;

export interface MockRequest {
  method?: string;
  url?: string;
  soapAction?: string;
  authorization?: string;
  body: string;
}

export interface MockApproval {
  toolName: string;
  risk: string;
  actor?: string;
  approved: boolean;
  reason: string;
}

export interface MockLegacy {
  port: number;
  hostPort: string;
  url: string;
  erpToken: string;
  approverSecret: string;
  requests: MockRequest[];
  approvals: MockApproval[];
  readonly customers: Map<string, Record<string, unknown>>;
  reset(): void;
  close(): Promise<void>;
}

export function startMockLegacy(options?: {
  host?: string;
  port?: number;
  erpToken?: string;
  approverSecret?: string;
  quiet?: boolean;
}): Promise<MockLegacy>;
