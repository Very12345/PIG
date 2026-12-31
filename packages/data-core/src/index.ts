export { DataCore, computeBucketHash, computeManifestRootHash } from './core.js';
export { createSyncHttpHandler, runDataSync, DataSyncClient } from './sync.js';
export type {
  SyncWithPeerOptions,
  SyncWithPeerResult,
  SyncObjectPackage,
  SyncApplyResult,
  SyncManifestSummary,
  SyncManifestObjectEntry,
  SyncHttpHandler,
  SyncHttpHandlerOptions,
  IncrementalBucketSyncStats,
} from './sync.js';
export { parseObjectRef, makeFloatingRef, makePinnedRef, bucketIndex } from './refs.js';
export { mergeText3 } from './diff3.js';
export type { Diff3Result } from './diff3.js';
export { mergeJson3 } from './json-merge.js';
export type { JsonMergeResult } from './json-merge.js';
export {
  ObjectKind,
  OBJECT_KINDS,
  StorageRole,
  STORAGE_ROLES,
  ConflictStatus,
} from './types.js';
export type {
  DataCoreOptions,
  PolicyLike,
  PigObjectMeta,
  ObjectVersion,
  ObjectKind as ObjectKindType,
  StorageRole as StorageRoleType,
  PlacementRole,
  IntegrityState,
  ConflictStatus as ConflictStatusType,
  Lifecycle,
  StoragePolicySpec,
  ObjectAclSpec,
  NamespaceAclConfig,
  ParsedObjectRef,
  ManifestRoot,
  ManifestProposal,
  ManifestChange,
  AuthorityTransferCert,
  PinRecord,
  MergeConflict,
  MergeResult,
  ReadObjectResult,
  GcReport,
  SearchHit,
  RecordPayloadRef,
  PlacementSyncInfo,
  AuthorizeSyncFn,
  FetchReplicaBlobFn,
} from './types.js';
export { SearchIndexManager } from './search.js';
export type { BuildState, SearchHost } from './search.js';
