export {
  ConnectorContractSpecSchema,
  ConnectorKindSchema,
  SandboxTierSchema,
  RiskClassSchema,
  NetworkDependencySchema,
  OperationSpecSchema,
  EventSpecSchema,
  RateLimitSchema,
  PollIntervalSchema,
  AuthSpecSchema,
} from './types.js';
export type {
  ConnectorContractSpec,
  ConnectorResult,
  ConnectorModule,
  ConnectorCapabilityDescriptor,
  ConnectorExecuteContext,
  OperationSpec,
  RiskClass,
  NetworkDependency,
  CourseEvent,
} from './types.js';

export {
  canonicalJsonStringify,
  sha256Hex,
  computePermissionsDigest,
  collectSpecPermissions,
  buildCapabilityDescriptors,
  validateJsonSchema,
  extractAllowedHostsFromSpec,
} from './utils.js';
export { ConnectorManager, BUILTIN_OFFICIAL_CONNECTOR_IDS } from './connector-manager.js';
export type { ConnectorManagerOptions, ConnectorOutcomeInfo } from './connector-manager.js';
export { TierPConnectorHost } from './tier-p-host.js';
export type { TierPConnectorHostOptions, TierWHost } from './tier-p-host.js';
export { WasmSandbox, DEFAULT_ADD_WASM_BYTES } from './wasm-sandbox.js';
export type { WasmSandboxOptions } from './wasm-sandbox.js';
export { PackageVerifier, verifyPackageDir, computePackageSigningPayload, publicKeyFingerprint } from './package-verifier.js';
export type {
  VerifyManifestInput,
  VerifyManifestResult,
  CanAutoInstallInput,
  CanAutoInstallResult,
  PackageVerifierOptions,
} from './package-verifier.js';
export {
  createBuiltinConnectors,
  createFileLocalConnector,
  createScheduleIcsConnector,
  parseIcsCalendar,
  parseCsvSchedule,
  parseSchedule,
  createCampusConnector,
} from './builtin/index.js';
export type { BuiltinConnectorsOptions } from './builtin/index.js';
export type { FileLocalConnectorOptions, IcsParseOptions, ParseScheduleInput, CampusConnectorOptions, CampusPlatform } from './builtin/index.js';

export { SubprocessTierWHost, KNOWN_WASM_HOST_IMPORTS } from './tier-w-subprocess-host.js';
export type { SubprocessTierWHostOptions } from './tier-w-subprocess-host.js';
export { AccountBindingSchema, AccountBindingRegistry, isTargetUrlAllowedForBinding } from './account-binding.js';
export type { AccountBinding, AccountSecretVaultProxy } from './account-binding.js';
export { validatePosixRlimits, planPosixRlimitCommand, resolveManifestPosixRlimits } from './posix-rlimits.js';
export type { PosixRlimitLimits, PosixCommandLaunchPlan } from './posix-rlimits.js';
export { ConnectorPlatformProfileSchema, buildConnectorLocalPlatformProfile, validateConnectorPlatformRequirements, evaluateConnectorPlatformMatch, resolveConnectorPlatformRequirements } from './connector-platform-profile.js';
export type { ConnectorPlatformProfile, ConnectorPlatformRequirements } from './connector-platform-profile.js';
