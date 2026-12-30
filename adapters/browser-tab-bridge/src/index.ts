import path from 'node:path';
import { fileURLToPath } from 'node:url';

export { BrowserTabBridgeHost, isDomainInAllowlist } from './bridge.js';
export type { BrowserTabBridgeOptions, TabGrantResult } from './bridge.js';

/** Locate bundled MV3 extension directory (`adapters/browser-tab-bridge/extension`) for loading into Chrome/Edge. */
export function getExtensionSourceDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension');
}
