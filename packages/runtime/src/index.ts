export { NodeRuntime } from './node-runtime.js';
export type { NodeRuntimeOptions } from './node-runtime.js';
export { CapabilityRegistry, CapabilityGateway } from './capability.js';
export type { CapabilityRecord, CapabilityListFilter, InvokeOptions, CapabilityGatewayOptions } from './capability.js';
export { createHttpApiServer, RuntimeHttpServer } from './http-server.js';
export { startMockOpenAiServer } from './mock-openai.js';
export type { MockOpenAiOptions, MockOpenAiServerHandle } from './mock-openai.js';

// R1 基础设施模块
export { LifecycleManager } from './lifecycle.js';
export type { ServiceModule, ModuleContext } from './lifecycle.js';
export { SubprocessUnitHost } from './unit-host.js';
export type { SubprocessUnitHostOptions } from './unit-host.js';
export { ModelStore } from './model-store.js';
export { PackageManager } from './package-manager.js';
export { ConnectivityMonitor, OfflinePreflight } from './offline.js';

// 主代理平台模块
export { SetupCore } from './setup-core.js';
export { RemoteCore } from './remote-core.js';
export { SearchCore } from './search-core.js';
export { ChatCore } from './chat-core.js';
export { AnalysisCore } from './analysis-core.js';
export { PetOrchestrator, CameraManager } from './pet-camera-core.js';
export * from './scenarios.js';
export * from './audio-capture.js';
export * from './matrix-acceptance.js';
export * from './fault-injection-probes.js';
export { McpExternalServerManager } from './mcp-external-manager.js';
export type { ExternalMcpServerConnectConfig, ExternalMcpConnectionInfo } from './mcp-external-manager.js';
export { BrowserTabBridgeManager } from './browser-tab-bridge-manager.js';
export type { BrowserTabBridgeStartConfig, BrowserTabBridgeStatus } from './browser-tab-bridge-manager.js';
export { EnergyAutonomyController } from './energy-autonomy.js';
export {
  PlatformProfileSchema,
  buildLocalPlatformProfile,
  evaluatePlatformProfileMatch,
  validateUnitPlatformRequirements,
  resolvePluginPlatformRequirements,
} from './platform-profile.js';
export type { PlatformProfile, UnitPlatformRequirements } from './platform-profile.js';
export { validateUnitResourceLimits, planUnitProcessResourceLaunch, resolvePluginResourceLimits } from './process-resource-limits.js';
export type { UnitResourceLimits, UnitProcessLaunchPlan, ProcessResourceLimits } from './process-resource-limits.js';
export {
  DeploymentModeSchema,
  DeploymentPolicySchema,
  KNOWN_CORE_IDS,
  getDefaultDeploymentPolicy,
  resolveDeploymentPolicy,
  isAllowedVerticalModelId, mapDeploymentModelIdToCatalogKeys, planNamespaceReplicaPolicies,
  isCoreEnabledInPolicy,
  evaluateAutoInstallPermission,
  planDeploymentActions,
} from './deployment-policy.js';
export type { DeploymentMode, DeploymentPolicy, DeploymentPlan, DeploymentPluginPlanItem } from './deployment-policy.js';
export { EnergyOffloadCoordinator } from './energy-offload.js';
export type { EnergyOffloadCoordinatorOptions, EnergyOffloadStepReport } from './energy-offload.js';
export type { EnergyAutonomyOptions, EnergyAutonomyThresholds, EnergyLadderLevel } from './energy-autonomy.js';
export { fetchAndroidBridgeNotifications } from './android-notification-bridge-client.js';
export type { AndroidNotificationBridgePullOptions, AndroidNotificationBridgePullResult, S09BridgeNotification } from './android-notification-bridge-client.js';

// Official Core / extension exports (2026-12-25 Core gap completion pass)
export * from './chat-core.js';
export * from './analysis-core.js';
export * from './memory-extractor.js';
export * from './lan-discovery.js';
export * from './node-transport-auth.js';
export { deriveSasCode, detectTailscale } from './remote-core.js';
export { loadOrCreateVaultIdentity } from './setup-core.js';
export { relayDisplayDocumentToPeer, validateDisplayRelayBaseUrl } from './display-peer-relay.js';
export type { DisplayPeerRelayOptions, DisplayDocumentRelayAction } from './display-peer-relay.js';
