import type { TaskStatus } from '@pig/contract';
import type { SqliteDb } from '@pig/storage';

export type WorkflowStepKind =
  | 'capability'
  | 'llm'
  | 'transform'
  | 'approval'
  | 'parallel'
  | 'condition'
  | 'subgraph'
  | (string & {});

export interface StepInputContext {
  outputs: Record<string, unknown>;
  input: any;
  stepResults: Record<number, any>;
  params: any;
}

export interface WorkflowStepSpec {
  stepId: string;
  title?: string;
  kind?: WorkflowStepKind;
  capabilityId?: string;
  targetNodeId?: string;
  input?: unknown | ((ctx: StepInputContext) => any);
  dependsOn?: Array<number | string>;
  sideEffectClass?: 'readonly' | 'pure_local' | 'local_write' | 'side_effect' | 'external_side_effect' | 'irreversible' | (string & {});
  retry?: { maxAttempts?: number; backoffMs?: number };
  timeoutMs?: number;
  requiresModel?: boolean;
  optionalOfflineSkip?: boolean;
  params?: Record<string, unknown>;
  transform?: string;
  branch?: string;
  whenBranch?: string;
  [key: string]: unknown;
}

export interface WorkflowTriggerSpec {
  type: 'cron' | 'interval' | 'event' | string;
  cron?: string;
  cronExpr?: string;
  intervalMs?: number;
  everyMs?: number;
  eventType?: string;
  event?: string;
  triggerId?: string;
  id?: string;
  enabled?: boolean;
  goal?: string;
  input?: any;
  dag?: WorkflowSpec | WorkflowStepSpec[];
  workflow?: WorkflowSpec | WorkflowStepSpec[];
  workflowId?: string;
  autoExecute?: boolean;
  [key: string]: unknown;
}

export interface WorkflowSpec {
  workflowId?: string;
  name?: string;
  version?: string;
  steps: WorkflowStepSpec[];
  description?: string;
  requiresLease?: boolean;
  preflight?: boolean | Record<string, unknown>;
  maxConcurrency?: number;
  edges?: Array<{ from: number | string; to: number | string; condition?: string }>;
  [key: string]: unknown;
}

export type CanonicalTaskStatus = TaskStatus;

export interface CapabilityGatewayLike {
  invoke<T = any>(capabilityId: string, input?: any, opts?: any): Promise<T>;
  [key: string]: any;
}

export interface DataCoreLike {
  createObject?(input: Record<string, any>, actor?: unknown): any;
  putBlob?(data: Buffer | Uint8Array | string, opts?: Record<string, any>): any;
  pin?(target: string, opts?: Record<string, any> | string): any;
  unpin?(target: string | Record<string, any>): any;
  readObject?(ref: string, opts?: Record<string, any>): any;
  getObjectMeta?(id: string, namespace?: string): any;
  getBlob?(versionId: string, opts?: Record<string, any>): any;
  [key: string]: any;
}

export interface LeaseAuthorityLike {
  acquireLease?(input: Record<string, any>): any;
  claimLease?(input: Record<string, any>): any;
  requestLease?(input: Record<string, any>): any;
  renewLease?(input: Record<string, any>): any;
  releaseLease?(input: Record<string, any>): any;
  validateLease?(input: Record<string, any>): any;
  [key: string]: any;
}

export type PreflightRunnerLike =
  | ((spec: Record<string, any>, opts?: Record<string, any>) => Promise<any> | any)
  | { run(spec: Record<string, any>, opts?: Record<string, any>): Promise<any> | any };

export interface EventBusLike {
  subscribe?(pattern: string, handler: (ev: any) => any, opts?: Record<string, any>): (() => void) | void;
  on?(type: string, handler: (ev: any) => any): any;
  off?(type: string, handler: (ev: any) => any): any;
  publish?(ev: any, opts?: any): any;
  [key: string]: any;
}

export interface WorkflowEngineOptions {
  db?: SqliteDb;
  dbPath?: string;
  gateway?: CapabilityGatewayLike;
  policy?: {
    authorize(req: any): Promise<any> | any;
    consumePermit?(id: any, req?: any): any;
  };
  events?: { publish(ev: any, opts?: any): any };
  provider?: {
    complete(req: any): Promise<any>;
    stream?(req: any): any;
  };
  nodeId?: string;
  dataCore?: DataCoreLike;
  maxBufferChunks?: number;
  bufferWindowMs?: number;
  transforms?: Record<string, (input: any, ctx: any) => any>;
  leaseAuthority?: LeaseAuthorityLike | ((op: string, payload: Record<string, any>) => any);
  preflightRunner?: PreflightRunnerLike;
  eventBus?: EventBusLike;
  defaultStepTimeoutMs?: number;
  defaultOfflineRequirement?: string;
  maxRetryAfterMs?: number;
  defaultLeaseTtlMs?: number;
  maxStepConcurrency?: number;
}

export interface CreateTaskInput {
  goal: string;
  dag: WorkflowSpec | WorkflowStepSpec[];
  taskId?: string;
  input?: any;
  priority?: number;
  deadline?: string;
  offlineRequirement?: string;
  budgets?: any;
  checkpointSupport?: string;
  originPrincipal?: string;
  inputRefs?: string[];
  preflight?: boolean | Record<string, unknown>;
  [key: string]: unknown;
}

export interface ExecuteTaskOptions {
  fencingToken?: number;
  signal?: AbortSignal;
  caller?: any;
  inputs?: any;
  preflight?: boolean;
  maxConcurrency?: number;
}

export interface ResumeTaskOptions {
  taskId?: string;
  interruptId?: string;
  userDecision?: string;
  permitTicket?: any;
  credential?: any;
  credentials?: any;
  authCredential?: any;
  credentialRef?: string;
  params?: Record<string, unknown>;
  caller?: any;
}

export interface CancelTaskOptions {
  attemptId?: string;
  fencingToken?: number;
}

export interface WorkflowRunResult {
  taskId: string;
  attemptId: string;
  status: CanonicalTaskStatus | string;
  result?: any;
  outputs: Record<string, any>;
  resultRef?: string | null;
  deferredReason?: string;
  interruptId?: string;
  error?: any;
  preflightReport?: any;
  [key: string]: any;
}

export interface StreamChunkLike {
  streamId: string;
  attemptId?: string;
  chunkSeq: number;
  type: string;
  payload: unknown;
  taskId?: string;
  status?: string;
  [key: string]: any;
}

export interface LeaseInfo {
  fencingToken: number;
  leaseEpoch: number;
  expiresAt: number;
}
