import { ConfidenceServerProviderLocal, type ProviderOptions } from './ConfidenceServerProviderLocal';

export { ConfidenceServerProviderLocal } from './ConfidenceServerProviderLocal';
export type { ProviderOptions, SnapshotConfig } from './ConfidenceServerProviderLocal';
export type { ExposureMode } from './engine/engine';
export type { MaterializationStore } from './materialization';
export type { default as FlagBundle } from './flag-bundle';

/** Creates the provider. Throws if the encryption key or an option is malformed. */
export function createConfidenceServerProvider(options: ProviderOptions): ConfidenceServerProviderLocal {
  return new ConfidenceServerProviderLocal(options);
}
