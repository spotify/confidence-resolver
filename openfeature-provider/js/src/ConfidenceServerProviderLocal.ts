import type {
  ErrorCode as OpenFeatureErrorCode,
  EvaluationContext,
  JsonValue,
  Provider,
  ProviderMetadata,
  ProviderStatus,
  ResolutionDetails as OpenFeatureDetails,
  ServerProviderEvents,
  TrackingEventDetails,
} from '@openfeature/server-sdk';
import {
  ClosedError,
  Engine,
  type EngineConfig,
  type ExposureMode,
  ModuleFailedError,
  NotReadyError,
  TerminalError,
} from './engine/engine';
import FlagBundleType, * as FlagBundle from './flag-bundle';
import type { MaterializationStore as HostStore } from './host/resolver';
import { getLogger } from './logger';
import { adaptStore, type MaterializationStore, RemoteMaterializationStore } from './materialization';
import { ResolveReason, type ResolveFlagsRequest, SdkId } from './proto/confidence/flags/resolver/v1/types';
import { ErrorCode as ModuleErrorCode } from './proto/confidence/flags/wasm/v1/api';
import { ProviderEvents } from './ProviderEvents';
import { ErrorCode } from './types';
import { castStringToEnum } from './util';
import { VERSION } from './version';

type FlagBundle = FlagBundleType;

const logger = getLogger('provider');

export const DEFAULT_INITIALIZE_TIMEOUT = 60_000;
export const DEFAULT_STATE_POLL_INTERVAL = 10_000;
export const MIN_STATE_POLL_INTERVAL = 1_000;
const CLOSE_TIMEOUT = 3_000;

/**
 * Configuration for {@link ConfidenceServerProviderLocal.getPrometheusMetrics}.
 *
 * @experimental This API is subject to change.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface SnapshotConfig {}

export interface ProviderOptions {
  flagClientSecret: string;
  /** Hex-encoded AES-256 key (64 hex characters) for decrypting the flag module. */
  encryptionKey: string;
  /** Milliseconds `initialize` waits for the first flag module. Default 60 000. */
  initializeTimeout?: number;
  /** Milliseconds between checks for a new flag module. Default 10 000, minimum 1 000. */
  statePollInterval?: number;
  /**
   * Which exposures are logged. DEDUPLICATED (default) logs repeated identical exposures once,
   * ALL logs every one, NONE none.
   */
  exposureMode?: ExposureMode;
  /**
   * Where sticky assignments and materialized segments are read and written: your own store, or
   * `'remote'` for the store Confidence hosts. Without one, flags that need materializations
   * resolve with an error.
   */
  materializationStore?: MaterializationStore | 'remote';
  fetch?: typeof fetch;
  /**
   * Enables the Cloudflare ingestor fallback for flag logs: when the primary ingestion endpoint
   * fails after retries, batches are re-wrapped with the account id and retried against the
   * Cloudflare ingestor (authenticated with the flagClientSecret). Omit to disable the fallback.
   */
  accountId?: string;
}

/** Provider options plus the endpoints the tests point elsewhere. */
type InternalOptions = ProviderOptions & Partial<Pick<EngineConfig, 'cdnUrl' | 'registrationUrl' | 'ingestUrl'>>;

/**
 * OpenFeature Provider for Confidence Server SDK (Local Mode)
 * @public
 */
export class ConfidenceServerProviderLocal implements Provider {
  /** Static data about the provider */
  readonly metadata: ProviderMetadata = {
    name: 'ConfidenceServerProviderLocal',
  };
  /** Current status of the provider. Can be READY, NOT_READY, ERROR, STALE and FATAL. */
  status: ProviderStatus = castStringToEnum<ProviderStatus>('NOT_READY');
  readonly events: ProviderEvents = new ProviderEvents(this.metadata.name);

  private readonly engine: Promise<Engine>;
  /** The engine once created, for the synchronous methods. */
  private created: Engine | undefined;
  private readonly store: HostStore | undefined;
  private trackNotReadyWarned = false;

  constructor(private readonly options: InternalOptions) {
    validateEncryptionKey(options.encryptionKey);
    const pollInterval = options.statePollInterval ?? DEFAULT_STATE_POLL_INTERVAL;
    if (!(pollInterval >= MIN_STATE_POLL_INTERVAL)) {
      throw new Error(`statePollInterval must be at least ${MIN_STATE_POLL_INTERVAL} ms`);
    }
    const store =
      options.materializationStore === 'remote'
        ? new RemoteMaterializationStore(options.flagClientSecret, options.fetch)
        : options.materializationStore;
    this.store = store && adaptStore(store, e => logger.warn('Materialization write failed:', e));
    this.engine = Engine.create({
      clientSecret: options.flagClientSecret,
      encryptionKey: options.encryptionKey,
      exposureMode: options.exposureMode,
      pollIntervalMs: pollInterval,
      fetch: options.fetch,
      cdnUrl: options.cdnUrl,
      registrationUrl: options.registrationUrl,
      ingestUrl: options.ingestUrl,
      accountId: options.accountId,
      logger: { warn: (m, e) => logger.warn(m, e), error: (m, e) => logger.error(m, e) },
      onReady: () => {
        this.status = castStringToEnum<ProviderStatus>('READY');
        this.events.emit(castStringToEnum<ServerProviderEvents>('PROVIDER_READY'));
      },
    });
    // A creation failure is surfaced by initialize; don't report it as unhandled before then.
    this.engine.then(
      engine => (this.created = engine),
      () => {},
    );
  }

  /**
   * Loads the first flag module, waiting up to `initializeTimeout`. On a timeout the provider
   * keeps trying and emits PROVIDER_READY once a module loads; on a failure retrying can't fix
   * (a rejected credential, an invalid module) it is FATAL.
   */
  async initialize(_context?: EvaluationContext): Promise<void> {
    try {
      const engine = await this.engine;
      await engine.start(this.options.initializeTimeout ?? DEFAULT_INITIALIZE_TIMEOUT);
      this.status = castStringToEnum<ProviderStatus>('READY');
    } catch (error) {
      if (error instanceof NotReadyError) {
        this.status = castStringToEnum<ProviderStatus>('ERROR');
        logger.warn('Initial state unavailable:', error);
        throw Object.assign(new Error('Timed out waiting for initial state', { cause: error }), {
          code: ErrorCode.PROVIDER_NOT_READY,
        });
      }
      this.status = castStringToEnum<ProviderStatus>(error instanceof TerminalError ? 'FATAL' : 'ERROR');
      throw Object.assign(error as Error, {
        code: error instanceof TerminalError ? ErrorCode.PROVIDER_FATAL : ErrorCode.GENERAL,
      });
    }
  }

  /** Flushes buffered flag logs and stops background work, waiting up to 3 s. */
  async onClose(): Promise<void> {
    let engine: Engine;
    try {
      engine = await this.engine;
    } catch {
      return;
    }
    try {
      await engine.close(CLOSE_TIMEOUT);
    } catch (error) {
      logger.warn('Provider close:', error);
    }
  }

  /**
   * Tracks a custom event: the module stores it with its flag logs, which deliver it to ingestion
   * — there is no separate event queue or sender. Fire-and-forget: failures are logged, never
   * thrown to the OpenFeature layer.
   */
  track(trackingEventName: string, context?: EvaluationContext, details?: TrackingEventDetails): void {
    try {
      if (!this.created) throw new NotReadyError('provider is not initialized');
      const { value, ...data } = details ?? {};
      this.created.track({
        clientSecret: this.options.flagClientSecret,
        sdk: { id: SdkId.SDK_ID_JS_LOCAL_SERVER_PROVIDER, version: VERSION },
        context: context ? convertEvaluationContext(context) : undefined,
        events: [
          {
            eventName: trackingEventName,
            value,
            data: Object.keys(data).length > 0 ? data : undefined,
          },
        ],
      });
    } catch (error) {
      // The first module loads asynchronously; track calls before it arrives are dropped — the
      // module is where events are stored — and the first is the only warning startup tracking
      // produces.
      if (error instanceof NotReadyError) {
        if (this.trackNotReadyWarned) return;
        this.trackNotReadyWarned = true;
        logger.warn('track() before the provider is ready; events are dropped until the first flag module loads');
        return;
      }
      logger.warn('Failed to track event:', error);
    }
  }

  /**
   * Resolves `flagNames` (without the `flags/` prefix) into a bundle. With `apply` false, exposures
   * are logged later through {@link applyFlag} with the bundle's token.
   */
  async resolve(context: EvaluationContext, flagNames: string[], apply = false): Promise<FlagBundle> {
    return this.resolveBundle(context, flagNames, apply);
  }

  /**
   * Evaluates `flagKey` (`<flag>.<path>`) with the module's `evaluate`, which owns every evaluation
   * decision: the path, type checks against the default (an integral number default matches int
   * and double fields, a fractional one only doubles), the null-to-default merge and error codes.
   */
  async evaluate<T extends JsonValue>(
    flagKey: string,
    defaultValue: T,
    context: EvaluationContext,
  ): Promise<OpenFeatureDetails<T>> {
    const fail = (code: `${OpenFeatureErrorCode}`, message: string): OpenFeatureDetails<T> => ({
      value: defaultValue,
      reason: 'ERROR',
      errorCode: castStringToEnum<OpenFeatureErrorCode>(code),
      errorMessage: message,
    });
    const [flagName] = flagKey.split('.', 1) as [string];
    const { _confidence_skip_apply, ...cleanContext } = context;
    let details;
    try {
      const engine = await this.engine;
      [details] = await engine.evaluate(
        this.request(cleanContext, [flagName], _confidence_skip_apply !== true),
        [{ flagKey, defaultValue, expectedSchema: undefined }],
        this.store,
      );
    } catch (error) {
      if (this.status === 'FATAL' || error instanceof TerminalError || error instanceof ClosedError) {
        return fail('PROVIDER_FATAL', String(error));
      }
      if (error instanceof NotReadyError) return fail('PROVIDER_NOT_READY', 'Provider is not ready');
      if (error instanceof ModuleFailedError) return fail('GENERAL', error.message); // logged once by the engine
      logger.error('Flag evaluation for %s failed:', flagKey, error);
      return fail('GENERAL', String(error));
    }
    if (!details) return fail('GENERAL', 'no evaluation result');
    if (details.reason === ResolveReason.RESOLVE_REASON_MATERIALIZATION_NOT_SUPPORTED) {
      logger.warn(
        "Flag '%s' requires materializations but no materialization store is configured. " +
          "Pass a MaterializationStore implementation or 'remote' as materializationStore.",
        flagName,
      );
      return fail('GENERAL', `Flag '${flagName}' requires materializations. Configure a materialization store.`);
    }
    if (details.errorCode !== ModuleErrorCode.ERROR_CODE_UNSPECIFIED) {
      return fail(MODULE_ERRORS[details.errorCode] ?? 'GENERAL', details.errorMessage);
    }
    return {
      value: (details.value ?? defaultValue) as T,
      variant: details.variant || undefined,
      reason: REASONS[details.reason] ?? 'UNKNOWN',
    };
  }

  private request(context: EvaluationContext, flagNames: string[], apply: boolean): ResolveFlagsRequest {
    return {
      flags: flagNames.map(name => `flags/${name}`),
      evaluationContext: convertEvaluationContext(context),
      apply,
      clientSecret: this.options.flagClientSecret,
      sdk: { id: SdkId.SDK_ID_JS_LOCAL_SERVER_PROVIDER, version: VERSION },
    };
  }

  private async resolveBundle(context: EvaluationContext, flagNames: string[], apply: boolean): Promise<FlagBundle> {
    const request = this.request(context, flagNames, apply);
    try {
      const engine = await this.engine;
      return FlagBundle.create(await engine.resolve(request, this.store));
    } catch (error) {
      return this.errorBundle(error);
    }
  }

  private errorBundle(error: unknown): FlagBundle {
    if (this.status === 'FATAL' || error instanceof TerminalError) {
      return FlagBundle.error(ErrorCode.PROVIDER_FATAL, String(error));
    }
    if (error instanceof NotReadyError) return FlagBundle.error(ErrorCode.PROVIDER_NOT_READY, 'Provider is not ready');
    return FlagBundle.error(ErrorCode.GENERAL, String(error));
  }

  /** Resolves with an evaluation of a Boolean flag */
  resolveBooleanEvaluation(
    flagKey: string,
    defaultValue: boolean,
    context: EvaluationContext,
  ): Promise<OpenFeatureDetails<boolean>> {
    return this.evaluate(flagKey, defaultValue, context);
  }
  /** Resolves with an evaluation of a Numbers flag */
  resolveNumberEvaluation(
    flagKey: string,
    defaultValue: number,
    context: EvaluationContext,
  ): Promise<OpenFeatureDetails<number>> {
    return this.evaluate(flagKey, defaultValue, context);
  }
  /** Resolves with an evaluation of an Object flag */
  resolveObjectEvaluation<T extends JsonValue>(
    flagKey: string,
    defaultValue: T,
    context: EvaluationContext,
  ): Promise<OpenFeatureDetails<T>> {
    return this.evaluate(flagKey, defaultValue, context);
  }
  /** Resolves with an evaluation of a String flag */
  resolveStringEvaluation(
    flagKey: string,
    defaultValue: string,
    context: EvaluationContext,
  ): Promise<OpenFeatureDetails<string>> {
    return this.evaluate(flagKey, defaultValue, context);
  }

  /**
   * Returns a Prometheus metrics snapshot of the flag module; empty before the first one loads.
   *
   * @experimental This API is subject to change.
   */
  getPrometheusMetrics(_request?: SnapshotConfig): string {
    return this.created?.metrics() ?? '';
  }

  /**
   * Applies a previously resolved flag, logging that it was used/exposed.
   * Call this when a flag value is actually rendered or used in the client.
   * @param resolveToken - Base64-encoded resolve token from the flag bundle
   * @param flagName - Name of the flag to apply
   */
  applyFlag(resolveToken: string, flagName: string): void {
    const now = new Date();
    try {
      if (!this.created) throw new NotReadyError('provider is not initialized');
      this.created.applyFlags({
        flags: [{ flag: `flags/${flagName}`, applyTime: now }],
        clientSecret: this.options.flagClientSecret,
        resolveToken: FlagBundle.decodeToken(resolveToken),
        sendTime: now,
        sdk: { id: SdkId.SDK_ID_JS_LOCAL_SERVER_PROVIDER, version: VERSION },
      });
    } catch (error) {
      logger.warn('Apply failed:', error);
    }
  }
}

/** The module's reasons as OpenFeature reasons, as in the Go provider. */
const REASONS: Partial<Record<ResolveReason, string>> = {
  [ResolveReason.RESOLVE_REASON_MATCH]: 'TARGETING_MATCH',
  [ResolveReason.RESOLVE_REASON_NO_SEGMENT_MATCH]: 'DEFAULT',
  [ResolveReason.RESOLVE_REASON_FLAG_ARCHIVED]: 'DISABLED',
  [ResolveReason.RESOLVE_REASON_TARGETING_KEY_ERROR]: 'ERROR',
  [ResolveReason.RESOLVE_REASON_ERROR]: 'ERROR',
  [ResolveReason.RESOLVE_REASON_UNRECOGNIZED_TARGETING_RULE]: 'ERROR',
};

const MODULE_ERRORS: Partial<Record<ModuleErrorCode, `${OpenFeatureErrorCode}`>> = {
  [ModuleErrorCode.ERROR_CODE_FLAG_NOT_FOUND]: 'FLAG_NOT_FOUND',
  [ModuleErrorCode.ERROR_CODE_TYPE_MISMATCH]: 'TYPE_MISMATCH',
  [ModuleErrorCode.ERROR_CODE_PROVIDER_NOT_READY]: 'PROVIDER_NOT_READY',
  [ModuleErrorCode.ERROR_CODE_PROVIDER_FATAL]: 'PROVIDER_FATAL',
};

function convertEvaluationContext({ targetingKey: targeting_key, ...rest }: EvaluationContext): {
  [key: string]: any;
} {
  return { targeting_key, ...rest };
}

/** Validate before allocating WASM resources or starting network activity. */
export function validateEncryptionKey(key: string): void {
  if (typeof key !== 'string' || key.length !== 64 || !/^[0-9a-fA-F]+$/.test(key)) {
    throw new Error('encryptionKey is required and must contain exactly 64 hexadecimal characters');
  }
}
