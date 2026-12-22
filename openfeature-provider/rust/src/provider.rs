//! OpenFeature provider implementation for Confidence.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use bytes::Bytes;
use open_feature::provider::{
    FeatureProvider, ProviderMetadata, ProviderStatus, ResolutionDetails,
};
use open_feature::{
    EvaluationContext, EvaluationContextFieldValue, EvaluationError, EvaluationErrorCode,
    EvaluationReason, EvaluationResult, StructValue, Value,
};
use reqwest::Client;
use reqwest_middleware::ClientBuilder;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use confidence_resolver::proto::confidence::flags::resolver::v1::{
    resolve_process_response, MaterializationRecord, ResolveFlagsRequest, ResolveProcessRequest,
    ResolveReason, Sdk, SdkId,
};
use confidence_resolver::proto::google::{value, Struct, Value as ProtoValue};

use crate::error::{Error, Result};
use crate::gateway::GatewayMiddleware;
use crate::host::{NativeHost, ASSIGN_LOGGER, RESOLVE_LOGGER, TELEMETRY};
use crate::logger::LogManager;
use crate::materialization::{
    materialization_records_to_read_ops, materialization_records_to_write_ops,
    read_results_to_materialization_records, MaterializationStore,
};
use crate::state::{SharedState, StateFetcher};
use crate::VERSION;

/// Default interval for polling state updates (30 seconds).
const DEFAULT_STATE_POLL_INTERVAL: Duration = Duration::from_secs(30);

/// Default timeout for state fetches (30 seconds).
const DEFAULT_INITIALIZE_TIMEOUT: Duration = Duration::from_secs(30);

/// Interval for retrying state fetches while the provider is not ready.
const STATE_RETRY_INTERVAL: Duration = Duration::from_secs(1);

fn provider_sdk() -> Sdk {
    Sdk {
        sdk: Some(
            confidence_resolver::proto::confidence::flags::resolver::v1::sdk::Sdk::Id(
                SdkId::RustProvider as i32,
            ),
        ),
        version: VERSION.to_string(),
    }
}

/// Default interval for flushing all logs (15 seconds).
const DEFAULT_FLUSH_INTERVAL: Duration = Duration::from_secs(15);

/// Default interval for flushing assign logs (100 ms).
const DEFAULT_ASSIGN_FLUSH_INTERVAL: Duration = Duration::from_millis(100);

/// Encryption key for resolve tokens (null encryption for local provider).
const ENCRYPTION_KEY: Bytes = Bytes::from_static(&[0; 16]);

/// Materialization store configuration.
pub enum MaterializationStoreConfig {
    /// Use the Confidence remote materialization store.
    ConfidenceRemote,
    /// Use a custom materialization store.
    Custom(Arc<dyn MaterializationStore>),
}

/// Configuration options for the Confidence provider.
pub struct ProviderOptions {
    /// The client secret for authentication.
    pub client_secret: String,
    /// Timeout for each state fetch during initialization and background polling.
    pub initialize_timeout: Option<Duration>,
    /// Interval for polling state updates.
    pub state_poll_interval: Option<Duration>,
    /// Interval for flushing logs.
    pub flush_interval: Option<Duration>,
    /// Interval for flushing assign logs.
    pub assign_flush_interval: Option<Duration>,
    /// Materialization store for sticky resolution.
    /// If not set, sticky resolution is disabled.
    pub materialization_store: Option<MaterializationStoreConfig>,
    /// When set, all requests will be sent to this URL instead of the default
    /// Confidence endpoints. The original host is preserved in the `X-Forwarded-Host` header.
    /// This is useful for routing through a proxy or mock server.
    pub gateway_url: Option<String>,
    /// Hex-encoded AES-256 encryption key for decrypting CDN state.
    pub encryption_key: String,
    /// Disable exposure/assignment collection for all OpenFeature evaluations
    /// through this provider. Use only for exceptional no-exposure modes;
    /// resolve logs and telemetry are still sent.
    pub disable_exposure_collection: bool,
}

impl ProviderOptions {
    /// Create new options with the required client secret and encryption key.
    pub fn new(client_secret: impl Into<String>, encryption_key: impl Into<String>) -> Self {
        Self {
            client_secret: client_secret.into(),
            initialize_timeout: None,
            state_poll_interval: None,
            flush_interval: None,
            assign_flush_interval: None,
            materialization_store: None,
            gateway_url: None,
            encryption_key: encryption_key.into(),
            disable_exposure_collection: false,
        }
    }

    /// Set the timeout for each state fetch.
    pub fn with_initialize_timeout(mut self, timeout: Duration) -> Self {
        self.initialize_timeout = Some(timeout);
        self
    }

    /// Set the state poll interval.
    pub fn with_state_poll_interval(mut self, interval_ms: Duration) -> Self {
        self.state_poll_interval = Some(interval_ms);
        self
    }

    /// Enable sticky resolution with the Confidence remote materialization store.
    pub fn with_confidence_materialization_store(mut self) -> Self {
        self.materialization_store = Some(MaterializationStoreConfig::ConfidenceRemote);
        self
    }

    /// Enable sticky resolution with a custom materialization store.
    pub fn with_materialization_store(mut self, store: Arc<dyn MaterializationStore>) -> Self {
        self.materialization_store = Some(MaterializationStoreConfig::Custom(store));
        self
    }

    /// Set a gateway URL to route all HTTP requests through.
    pub fn with_gateway_url(mut self, url: impl Into<String>) -> Self {
        self.gateway_url = Some(url.into());
        self
    }

    /// Set the hex-encoded AES-256 encryption key for decrypting CDN state.
    pub fn with_encryption_key(mut self, key: impl Into<String>) -> Self {
        self.encryption_key = key.into();
        self
    }

    /// Disable exposure/assignment collection for all OpenFeature evaluations
    /// through this provider. Use only for exceptional no-exposure modes;
    /// resolve logs and telemetry are still sent.
    pub fn with_disable_exposure_collection(mut self) -> Self {
        self.disable_exposure_collection = true;
        self
    }
}

/// OpenFeature provider for Confidence using native Rust resolver.
pub struct ConfidenceProvider {
    metadata: ProviderMetadata,
    client_secret: String,
    state: Arc<SharedState>,
    state_fetcher: Arc<StateFetcher>,
    log_manager: Arc<LogManager>,
    materialization_store: Option<Arc<dyn MaterializationStore>>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    background_tasks: Vec<JoinHandle<()>>,
    initialize_timeout: Duration,
    state_poll_interval: Duration,
    flush_interval: Duration,
    assign_flush_interval: Duration,
    disable_exposure_collection: bool,
}

impl ConfidenceProvider {
    /// Create a new Confidence provider.
    pub fn new(options: ProviderOptions) -> Result<Self> {
        crate::state::decode_encryption_key(&options.encryption_key)?;
        let mut client_builder = ClientBuilder::new(Client::new());

        if let Some(url) = options.gateway_url {
            client_builder = client_builder.with(GatewayMiddleware::from_str(&url).unwrap());
        }
        let client = client_builder.build();

        let sdk = provider_sdk();
        let encryption_enabled = true;
        let state_fetcher = Arc::new(StateFetcher::new(
            client.clone(),
            options.client_secret.clone(),
            Some(sdk.clone()),
            options.encryption_key,
        )?);
        let shared_state = Arc::new(SharedState::new());
        let init_labels =
            BTreeMap::from([("encryption".to_string(), encryption_enabled.to_string())]);
        let log_manager = Arc::new(LogManager::new(
            client.clone(),
            options.client_secret.clone(),
            sdk,
            Arc::clone(&shared_state.account_id),
            Arc::clone(&shared_state.log_destinations),
            init_labels,
        ));

        // Create materialization store if configured
        let materialization_store: Option<Arc<dyn MaterializationStore>> =
            match options.materialization_store {
                Some(MaterializationStoreConfig::ConfidenceRemote) => {
                    use crate::materialization::ConfidenceRemoteMaterializationStore;
                    Some(Arc::new(ConfidenceRemoteMaterializationStore::new(
                        client.clone(),
                        options.client_secret.clone(),
                    )?))
                }
                Some(MaterializationStoreConfig::Custom(store)) => Some(store),
                None => None,
            };

        Ok(Self {
            metadata: ProviderMetadata::new("confidence-local-resolver"),
            client_secret: options.client_secret,
            state: shared_state,
            state_fetcher,
            log_manager,
            materialization_store,
            shutdown_tx: None,
            background_tasks: Vec::new(),
            initialize_timeout: options
                .initialize_timeout
                .unwrap_or(DEFAULT_INITIALIZE_TIMEOUT),
            state_poll_interval: options
                .state_poll_interval
                .unwrap_or(DEFAULT_STATE_POLL_INTERVAL),
            flush_interval: options.flush_interval.unwrap_or(DEFAULT_FLUSH_INTERVAL),
            assign_flush_interval: options
                .assign_flush_interval
                .unwrap_or(DEFAULT_ASSIGN_FLUSH_INTERVAL),
            disable_exposure_collection: options.disable_exposure_collection,
        })
    }

    /// Initialize the provider by fetching initial state and starting background tasks.
    pub async fn init(&mut self) -> Result<()> {
        if let Err(error) =
            refresh_state(&self.state_fetcher, &self.state, self.initialize_timeout).await
        {
            if !error.is_retryable_state_error() && !self.state.is_initialized() {
                *self.state.terminal_error.write().unwrap() = Some(error.to_string());
                return Err(error);
            }
            tracing::warn!(
                "Initial state load failed, provider starting in NotReady state: {}",
                error
            );
        }

        // Start background tasks
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        self.shutdown_tx = Some(shutdown_tx);

        self.start_background_tasks(shutdown_rx);

        Ok(())
    }

    /// Shutdown the provider and flush remaining logs.
    pub async fn shutdown(&mut self) {
        // Signal shutdown
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }

        // Wait for background tasks to complete (with timeout)
        for task in self.background_tasks.drain(..) {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(3), task).await;
        }

        // Final flush
        let _ = self
            .log_manager
            .flush_all(&RESOLVE_LOGGER, &ASSIGN_LOGGER)
            .await;
    }

    fn start_background_tasks(&mut self, shutdown_rx: oneshot::Receiver<()>) {
        let state = Arc::clone(&self.state);
        let state_fetcher = Arc::clone(&self.state_fetcher);
        let log_manager = Arc::clone(&self.log_manager);

        let state_poll_interval = self.state_poll_interval;
        let flush_interval = self.flush_interval;
        let assign_flush_interval = self.assign_flush_interval;
        let disable_exposure_collection = self.disable_exposure_collection;
        let initialize_timeout = self.initialize_timeout;

        // Spawn combined background task
        let task = tokio::spawn(async move {
            let mut shutdown_rx = shutdown_rx;
            let mut flush_interval = tokio::time::interval(flush_interval);
            let mut assign_interval = tokio::time::interval(assign_flush_interval);
            let state_refresh = async {
                loop {
                    tokio::time::sleep(if state.is_initialized() {
                        state_poll_interval
                    } else {
                        STATE_RETRY_INTERVAL
                    })
                    .await;
                    if let Err(e) = refresh_state(&state_fetcher, &state, initialize_timeout).await
                    {
                        tracing::error!("Failed to fetch state: {}", e);
                        if !state.is_initialized() && !e.is_retryable_state_error() {
                            *state.terminal_error.write().unwrap() = Some(e.to_string());
                            break;
                        }
                    }
                }
            };
            tokio::pin!(state_refresh);

            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => {
                        break;
                    }
                    _ = &mut state_refresh => break,
                    _ = flush_interval.tick() => {
                        if let Err(e) = log_manager.flush_all(&RESOLVE_LOGGER, &ASSIGN_LOGGER).await {
                            tracing::error!("Failed to flush logs: {}", e);
                        }
                    }
                    _ = assign_interval.tick(), if !disable_exposure_collection => {
                        if let Err(e) = log_manager.flush_assign(&ASSIGN_LOGGER).await {
                            tracing::error!("Failed to flush assign logs: {}", e);
                        }
                    }
                }
            }
        });

        self.background_tasks.push(task);
    }

    /// Resolve a flag with the given key and evaluation context.
    async fn resolve_flag(
        &self,
        flag_key: &str,
        context: &EvaluationContext,
    ) -> EvaluationResult<ResolveResult> {
        // Get state
        let state = self.state.get().ok_or_else(|| {
            if let Some(cause) = self.state.terminal_error.read().unwrap().as_ref() {
                return EvaluationError::builder()
                    .code(EvaluationErrorCode::General(cause.clone()))
                    .message(cause.clone())
                    .build();
            }
            EvaluationError::builder()
                .code(EvaluationErrorCode::ProviderNotReady)
                .message("Provider not initialized")
                .build()
        })?;

        // Parse flag path
        let (flag_name, path) = parse_flag_path(flag_key);

        // Check exposure-collection flags before converting context.
        // `apply=false` covers both provider `disable_exposure_collection` and per-eval
        // `_confidence_skip_apply`. Provider config is also stamped via
        // `with_disable_exposure_collection(self.disable_exposure_collection)` below so no
        // deferred token is minted when only the provider option is set; per-eval alone uses
        // apply=false (deferred token) without with_disable_exposure_collection.
        let mut context = context.clone();
        let disable_exposure_collection = self.disable_exposure_collection
            || context
                .custom_fields
                .remove("_confidence_skip_apply")
                .and_then(|v| match v {
                    EvaluationContextFieldValue::Bool(b) => Some(b),
                    _ => None,
                })
                .unwrap_or(false);

        // Convert evaluation context to protobuf
        let proto_context = convert_evaluation_context(&context);

        // Create resolve request
        let request = ResolveFlagsRequest {
            flags: vec![format!("flags/{}", flag_name)],
            evaluation_context: Some(proto_context.clone()),
            apply: !disable_exposure_collection,
            client_secret: self.client_secret.clone(),
            sdk: Some(provider_sdk()),
        };

        // Build the initial process request.
        // If a materialization store is configured, use DeferredMaterializations (allows suspension).
        // Otherwise, use WithoutMaterializations (flags needing materializations will error).
        let initial_request = if self.materialization_store.is_some() {
            ResolveProcessRequest::deferred_materializations(request)
        } else {
            ResolveProcessRequest::without_materializations(request)
        };

        // Get resolver
        let resolver = state
            .get_resolver::<NativeHost>(&self.client_secret, proto_context, &ENCRYPTION_KEY)
            .map_err(|e| {
                EvaluationError::builder()
                    .code(EvaluationErrorCode::General(format!(
                        "Failed to get resolver: {}",
                        e
                    )))
                    .build()
            })?
            // Config skip only — per-eval `_confidence_skip_apply` uses apply=false above.
            .with_disable_exposure_collection(self.disable_exposure_collection);

        // Resolve (may suspend once if materializations are needed)
        let response = resolver.resolve_flags(initial_request).map_err(|e| {
            EvaluationError::builder()
                .code(EvaluationErrorCode::General(format!(
                    "Failed to resolve: {}",
                    e
                )))
                .build()
        })?;

        let resolved = match response.result {
            Some(resolve_process_response::Result::Resolved(r)) => r,
            Some(resolve_process_response::Result::Suspended(suspended)) => {
                // Fetch materializations from store and resume
                let materializations = self
                    .read_materializations(&suspended.materializations_to_read)
                    .await
                    .map_err(|e| {
                        EvaluationError::builder()
                            .code(EvaluationErrorCode::General(format!(
                                "Failed to read materializations: {}",
                                e
                            )))
                            .build()
                    })?;

                let resume_request =
                    ResolveProcessRequest::resume(materializations, suspended.state);

                match resolver.resolve_flags(resume_request) {
                    Ok(resp) => match resp.result {
                        Some(resolve_process_response::Result::Resolved(r)) => r,
                        Some(resolve_process_response::Result::Suspended(_)) => {
                            return Err(EvaluationError::builder()
                                .code(EvaluationErrorCode::General(
                                    "Unexpected second suspend after resume".to_string(),
                                ))
                                .build());
                        }
                        None => {
                            return Err(EvaluationError::builder()
                                .code(EvaluationErrorCode::General(
                                    "No resolve result after resume".to_string(),
                                ))
                                .build());
                        }
                    },
                    Err(e) => {
                        return Err(EvaluationError::builder()
                            .code(EvaluationErrorCode::General(format!(
                                "Failed to resolve after resume: {}",
                                e
                            )))
                            .build());
                    }
                }
            }
            None => {
                return Err(EvaluationError::builder()
                    .code(EvaluationErrorCode::General(
                        "No resolve result".to_string(),
                    ))
                    .build());
            }
        };

        // Handle materialization writes
        if !resolved.materializations_to_write.is_empty() {
            self.write_materializations(&resolved.materializations_to_write)
                .await;
        }

        let flags_response = resolved.response.ok_or_else(|| {
            EvaluationError::builder()
                .code(EvaluationErrorCode::General(
                    "No response in success".to_string(),
                ))
                .build()
        })?;

        // Get resolved flag
        let resolved_flag = match flags_response.resolved_flags.first() {
            Some(f) => f,
            None => {
                return Ok(ResolveResult {
                    value: None,
                    variant: None,
                    reason: EvaluationReason::Error,
                    resolve_reason: ResolveReason::FlagNotFound,
                });
            }
        };

        let resolve_reason =
            ResolveReason::try_from(resolved_flag.reason).unwrap_or(ResolveReason::Error);

        // Check variant
        if resolved_flag.variant.is_empty() {
            return Ok(ResolveResult {
                value: None,
                variant: None,
                reason: map_resolve_reason(resolved_flag.reason),
                resolve_reason,
            });
        }

        // Extract value
        let mut value = resolved_flag.value.clone();

        // Navigate path if specified
        if let Some(ref path_str) = path {
            value = navigate_path(value, path_str);
        }

        Ok(ResolveResult {
            value,
            variant: Some(resolved_flag.variant.clone()),
            reason: EvaluationReason::TargetingMatch,
            resolve_reason,
        })
    }

    /// Resolve a boolean flag, returning `default_value` when no variant is assigned.
    ///
    /// The returned reason is `Default` when no targeting rule matched. An error is returned
    /// for failures only.
    pub async fn resolve_bool_value(
        &self,
        flag_key: &str,
        default_value: bool,
        evaluation_context: &EvaluationContext,
    ) -> EvaluationResult<ResolutionDetails<bool>> {
        self.resolve_value(flag_key, default_value, evaluation_context, |value| {
            extract_scalar(value, extract_bool_value, "Value is not a boolean")
        })
        .await
    }

    /// Resolve an integer flag, returning `default_value` when no variant is assigned.
    pub async fn resolve_int_value(
        &self,
        flag_key: &str,
        default_value: i64,
        evaluation_context: &EvaluationContext,
    ) -> EvaluationResult<ResolutionDetails<i64>> {
        self.resolve_value(flag_key, default_value, evaluation_context, |value| {
            extract_scalar(
                value,
                |value| extract_number_value(value).map(|number| number as i64),
                "Value is not a number",
            )
        })
        .await
    }

    /// Resolve a float flag, returning `default_value` when no variant is assigned.
    pub async fn resolve_float_value(
        &self,
        flag_key: &str,
        default_value: f64,
        evaluation_context: &EvaluationContext,
    ) -> EvaluationResult<ResolutionDetails<f64>> {
        self.resolve_value(flag_key, default_value, evaluation_context, |value| {
            extract_scalar(value, extract_number_value, "Value is not a number")
        })
        .await
    }

    /// Resolve a string flag, returning `default_value` when no variant is assigned.
    pub async fn resolve_string_value(
        &self,
        flag_key: &str,
        default_value: String,
        evaluation_context: &EvaluationContext,
    ) -> EvaluationResult<ResolutionDetails<String>> {
        self.resolve_value(flag_key, default_value, evaluation_context, |value| {
            extract_scalar(value, extract_string_value, "Value is not a string")
        })
        .await
    }

    /// Resolve a struct flag, returning `default_value` when no variant is assigned.
    pub async fn resolve_struct_value(
        &self,
        flag_key: &str,
        default_value: StructValue,
        evaluation_context: &EvaluationContext,
    ) -> EvaluationResult<ResolutionDetails<StructValue>> {
        self.resolve_value(flag_key, default_value, evaluation_context, |value| {
            Ok(value.as_ref().map(proto_struct_to_openfeature))
        })
        .await
    }

    async fn resolve_value<T>(
        &self,
        flag_key: &str,
        default_value: T,
        evaluation_context: &EvaluationContext,
        extract: impl FnOnce(&Option<Struct>) -> EvaluationResult<Option<T>>,
    ) -> EvaluationResult<ResolutionDetails<T>> {
        let start = Instant::now();
        let result = match self.resolve_flag(flag_key, evaluation_context).await {
            Ok(r) => r,
            Err(e) => {
                do_register_resolve(ResolveReason::Error, start);
                return Err(e);
            }
        };

        if result.variant.is_none() {
            do_register_resolve(result.resolve_reason, start);
            return match result.reason {
                EvaluationReason::Default | EvaluationReason::Disabled => Ok(ResolutionDetails {
                    value: default_value,
                    variant: None,
                    reason: Some(result.reason),
                    flag_metadata: None,
                }),
                _ if result.resolve_reason == ResolveReason::FlagNotFound => {
                    Err(flag_not_found_error(format!("Flag '{flag_key}' not found")))
                }
                _ => Err(no_variant_matched_error(&result.reason)),
            };
        }

        if result.value.is_none() {
            do_register_resolve(ResolveReason::FlagNotFound, start);
            return Err(flag_not_found_error(format!("No value at '{flag_key}'")));
        }

        match extract(&result.value) {
            Ok(value) => {
                do_register_resolve(result.resolve_reason, start);
                Ok(ResolutionDetails {
                    value: value.unwrap_or(default_value),
                    variant: result.variant,
                    reason: Some(result.reason),
                    flag_metadata: None,
                })
            }
            Err(e) => {
                do_register_resolve(ResolveReason::TypeMismatch, start);
                Err(e)
            }
        }
    }

    /// Read materializations from the store, converting MaterializationRecord to/from store types.
    async fn read_materializations(
        &self,
        records: &[MaterializationRecord],
    ) -> Result<Vec<MaterializationRecord>> {
        let store = self.materialization_store.as_ref().ok_or_else(|| {
            Error::Materialization("No materialization store configured".to_string())
        })?;

        let read_ops = materialization_records_to_read_ops(records);
        let results = store.read_materializations(read_ops).await?;
        Ok(read_results_to_materialization_records(results))
    }

    /// Write materializations to the store (fire and forget).
    async fn write_materializations(&self, records: &[MaterializationRecord]) {
        if let Some(ref store) = self.materialization_store {
            let write_ops = materialization_records_to_write_ops(records);
            if let Err(e) = store.write_materializations(write_ops).await {
                tracing::warn!("Failed to write materializations: {}", e);
            }
        }
    }
}

async fn refresh_state(
    state_fetcher: &StateFetcher,
    state: &SharedState,
    timeout: Duration,
) -> Result<()> {
    let result = tokio::time::timeout(timeout, state_fetcher.fetch())
        .await
        .map_err(|_| Error::StateFetch(format!("timed out after {timeout:?}")))??;

    if let Some((new_state, account_id, destinations)) = result {
        state.update(new_state, account_id, destinations).await;
    } else if !state.is_initialized() {
        return Err(Error::StateFetch("No state returned from CDN".to_string()));
    }

    Ok(())
}

struct ResolveResult {
    value: Option<Struct>,
    variant: Option<String>,
    reason: EvaluationReason,
    resolve_reason: ResolveReason,
}

#[async_trait]
impl FeatureProvider for ConfidenceProvider {
    async fn initialize(&mut self, _context: &EvaluationContext) {
        if let Err(e) = self.init().await {
            tracing::error!("Failed to initialize provider: {}", e);
        }
    }

    fn status(&self) -> ProviderStatus {
        self.state.status()
    }

    fn metadata(&self) -> &ProviderMetadata {
        &self.metadata
    }

    async fn resolve_bool_value(
        &self,
        flag_key: &str,
        evaluation_context: &EvaluationContext,
    ) -> EvaluationResult<ResolutionDetails<bool>> {
        let start = Instant::now();
        let result = match self.resolve_flag(flag_key, evaluation_context).await {
            Ok(r) => r,
            Err(e) => {
                do_register_resolve(ResolveReason::Error, start);
                return Err(e);
            }
        };

        if result.variant.is_none() {
            do_register_resolve(result.resolve_reason, start);
            return Err(no_variant_matched_error(&result.reason));
        }

        if is_null_value(&result.value) {
            do_register_resolve(result.resolve_reason, start);
            return Err(null_value_error());
        }

        match extract_bool_value(&result.value) {
            Some(value) => {
                do_register_resolve(result.resolve_reason, start);
                Ok(ResolutionDetails {
                    value,
                    variant: result.variant,
                    reason: Some(result.reason),
                    flag_metadata: None,
                })
            }
            None => {
                do_register_resolve(ResolveReason::TypeMismatch, start);
                Err(EvaluationError::builder()
                    .code(EvaluationErrorCode::TypeMismatch)
                    .message("Value is not a boolean")
                    .build())
            }
        }
    }

    async fn resolve_int_value(
        &self,
        flag_key: &str,
        evaluation_context: &EvaluationContext,
    ) -> EvaluationResult<ResolutionDetails<i64>> {
        let start = Instant::now();
        let result = match self.resolve_flag(flag_key, evaluation_context).await {
            Ok(r) => r,
            Err(e) => {
                do_register_resolve(ResolveReason::Error, start);
                return Err(e);
            }
        };

        if result.variant.is_none() {
            do_register_resolve(result.resolve_reason, start);
            return Err(no_variant_matched_error(&result.reason));
        }

        if is_null_value(&result.value) {
            do_register_resolve(result.resolve_reason, start);
            return Err(null_value_error());
        }

        match extract_number_value(&result.value).map(|v| v as i64) {
            Some(value) => {
                do_register_resolve(result.resolve_reason, start);
                Ok(ResolutionDetails {
                    value,
                    variant: result.variant,
                    reason: Some(result.reason),
                    flag_metadata: None,
                })
            }
            None => {
                do_register_resolve(ResolveReason::TypeMismatch, start);
                Err(EvaluationError::builder()
                    .code(EvaluationErrorCode::TypeMismatch)
                    .message("Value is not a number")
                    .build())
            }
        }
    }

    async fn resolve_float_value(
        &self,
        flag_key: &str,
        evaluation_context: &EvaluationContext,
    ) -> EvaluationResult<ResolutionDetails<f64>> {
        let start = Instant::now();
        let result = match self.resolve_flag(flag_key, evaluation_context).await {
            Ok(r) => r,
            Err(e) => {
                do_register_resolve(ResolveReason::Error, start);
                return Err(e);
            }
        };

        if result.variant.is_none() {
            do_register_resolve(result.resolve_reason, start);
            return Err(no_variant_matched_error(&result.reason));
        }

        if is_null_value(&result.value) {
            do_register_resolve(result.resolve_reason, start);
            return Err(null_value_error());
        }

        match extract_number_value(&result.value) {
            Some(value) => {
                do_register_resolve(result.resolve_reason, start);
                Ok(ResolutionDetails {
                    value,
                    variant: result.variant,
                    reason: Some(result.reason),
                    flag_metadata: None,
                })
            }
            None => {
                do_register_resolve(ResolveReason::TypeMismatch, start);
                Err(EvaluationError::builder()
                    .code(EvaluationErrorCode::TypeMismatch)
                    .message("Value is not a number")
                    .build())
            }
        }
    }

    async fn resolve_string_value(
        &self,
        flag_key: &str,
        evaluation_context: &EvaluationContext,
    ) -> EvaluationResult<ResolutionDetails<String>> {
        let start = Instant::now();
        let result = match self.resolve_flag(flag_key, evaluation_context).await {
            Ok(r) => r,
            Err(e) => {
                do_register_resolve(ResolveReason::Error, start);
                return Err(e);
            }
        };

        if result.variant.is_none() {
            do_register_resolve(result.resolve_reason, start);
            return Err(no_variant_matched_error(&result.reason));
        }

        if is_null_value(&result.value) {
            do_register_resolve(result.resolve_reason, start);
            return Err(null_value_error());
        }

        match extract_string_value(&result.value) {
            Some(value) => {
                do_register_resolve(result.resolve_reason, start);
                Ok(ResolutionDetails {
                    value,
                    variant: result.variant,
                    reason: Some(result.reason),
                    flag_metadata: None,
                })
            }
            None => {
                do_register_resolve(ResolveReason::TypeMismatch, start);
                Err(EvaluationError::builder()
                    .code(EvaluationErrorCode::TypeMismatch)
                    .message("Value is not a string")
                    .build())
            }
        }
    }

    async fn resolve_struct_value(
        &self,
        flag_key: &str,
        evaluation_context: &EvaluationContext,
    ) -> EvaluationResult<ResolutionDetails<StructValue>> {
        let start = Instant::now();
        let result = match self.resolve_flag(flag_key, evaluation_context).await {
            Ok(r) => r,
            Err(e) => {
                do_register_resolve(ResolveReason::Error, start);
                return Err(e);
            }
        };

        if result.variant.is_none() {
            do_register_resolve(result.resolve_reason, start);
            return Err(no_variant_matched_error(&result.reason));
        }

        let value = result
            .value
            .map(|s| proto_struct_to_openfeature(&s))
            .unwrap_or_default();

        do_register_resolve(result.resolve_reason, start);
        Ok(ResolutionDetails {
            value,
            variant: result.variant,
            reason: Some(result.reason),
            flag_metadata: None,
        })
    }
}

// Helper functions

fn do_register_resolve(reason: ResolveReason, start: Instant) {
    let latency_us = start.elapsed().as_micros() as u32;
    TELEMETRY.record_latency_us(latency_us);
    TELEMETRY.mark_resolve(reason);
}

fn is_null_value(value: &Option<Struct>) -> bool {
    match value {
        None => true,
        Some(s) => match s.fields.iter().next() {
            None => true,
            Some((_, v)) => matches!(&v.kind, Some(value::Kind::NullValue(_)) | None),
        },
    }
}

fn null_value_error() -> EvaluationError {
    EvaluationError::builder()
        .code(EvaluationErrorCode::General(
            "Property value is null".to_string(),
        ))
        .message(
            "Property value is null (unset in flag configuration). The SDK default will be used.",
        )
        .build()
}

/// Create an error for when no variant was matched (e.g., no segment match).
/// This allows the caller to use their own default via `.unwrap_or(default)`.
fn no_variant_matched_error(reason: &EvaluationReason) -> EvaluationError {
    let message = match reason {
        EvaluationReason::Default => "No targeting rule matched",
        EvaluationReason::Disabled => "Flag is disabled",
        _ => "No variant assigned",
    };
    EvaluationError::builder()
        .code(EvaluationErrorCode::General(message.to_string()))
        .message(message)
        .build()
}

fn flag_not_found_error(message: String) -> EvaluationError {
    EvaluationError::builder()
        .code(EvaluationErrorCode::FlagNotFound)
        .message(message)
        .build()
}

/// Extract a scalar, with `None` for a null property so the caller's default applies.
fn extract_scalar<T>(
    value: &Option<Struct>,
    extract: impl FnOnce(&Option<Struct>) -> Option<T>,
    type_mismatch: &str,
) -> EvaluationResult<Option<T>> {
    if is_null_value(value) {
        return Ok(None);
    }
    extract(value).map(Some).ok_or_else(|| {
        EvaluationError::builder()
            .code(EvaluationErrorCode::TypeMismatch)
            .message(type_mismatch)
            .build()
    })
}

fn parse_flag_path(flag_key: &str) -> (&str, Option<String>) {
    match flag_key.split_once('.') {
        Some((name, path)) => (name, Some(path.to_string())),
        None => (flag_key, None),
    }
}

fn convert_evaluation_context(ctx: &EvaluationContext) -> Struct {
    let mut fields = HashMap::new();

    // Add targeting key as targeting_key (matching the JS provider behavior)
    if let Some(ref key) = ctx.targeting_key {
        fields.insert(
            "targeting_key".to_string(),
            ProtoValue {
                kind: Some(value::Kind::StringValue(key.clone())),
            },
        );
    }

    // Add custom fields
    for (key, value) in &ctx.custom_fields {
        if let Some(proto_value) = context_field_to_proto(value) {
            fields.insert(key.clone(), proto_value);
        }
    }

    Struct { fields }
}

fn context_field_to_proto(value: &EvaluationContextFieldValue) -> Option<ProtoValue> {
    match value {
        EvaluationContextFieldValue::Bool(b) => Some(ProtoValue {
            kind: Some(value::Kind::BoolValue(*b)),
        }),
        EvaluationContextFieldValue::Int(i) => Some(ProtoValue {
            kind: Some(value::Kind::NumberValue(*i as f64)),
        }),
        EvaluationContextFieldValue::Float(f) => Some(ProtoValue {
            kind: Some(value::Kind::NumberValue(*f)),
        }),
        EvaluationContextFieldValue::String(s) => Some(ProtoValue {
            kind: Some(value::Kind::StringValue(s.clone())),
        }),
        EvaluationContextFieldValue::DateTime(_) => {
            // DateTime not directly supported in protobuf Value
            None
        }
        EvaluationContextFieldValue::Struct(_) => {
            // Struct type not easily convertible
            None
        }
    }
}

fn proto_struct_to_openfeature(s: &Struct) -> StructValue {
    let mut fields = HashMap::new();
    for (key, value) in &s.fields {
        if let Some(of_value) = proto_value_to_openfeature(value) {
            fields.insert(key.clone(), of_value);
        }
    }
    StructValue { fields }
}

fn proto_value_to_openfeature(value: &ProtoValue) -> Option<Value> {
    match &value.kind {
        Some(value::Kind::BoolValue(b)) => Some(Value::Bool(*b)),
        Some(value::Kind::NumberValue(n)) => Some(Value::Float(*n)),
        Some(value::Kind::StringValue(s)) => Some(Value::String(s.clone())),
        Some(value::Kind::ListValue(list)) => {
            let values: Vec<Value> = list
                .values
                .iter()
                .filter_map(proto_value_to_openfeature)
                .collect();
            Some(Value::Array(values))
        }
        Some(value::Kind::StructValue(s)) => Some(Value::Struct(proto_struct_to_openfeature(s))),
        Some(value::Kind::NullValue(_)) | None => None,
    }
}

fn navigate_path(value: Option<Struct>, path: &str) -> Option<Struct> {
    let mut current = value?;
    let parts: Vec<&str> = path.split('.').collect();

    for (i, part) in parts.iter().enumerate() {
        let field = current.fields.get(*part)?;
        match &field.kind {
            Some(value::Kind::StructValue(s)) => {
                current = s.clone();
            }
            _ if i == parts.len() - 1 => {
                let mut fields = HashMap::new();
                fields.insert(part.to_string(), field.clone());
                return Some(Struct { fields });
            }
            _ => return None,
        }
    }

    Some(current)
}

fn extract_bool_value(value: &Option<Struct>) -> Option<bool> {
    let s = value.as_ref()?;
    let (_, v) = s.fields.iter().next()?;
    match &v.kind {
        Some(value::Kind::BoolValue(b)) => Some(*b),
        _ => None,
    }
}

fn extract_number_value(value: &Option<Struct>) -> Option<f64> {
    let s = value.as_ref()?;
    let (_, v) = s.fields.iter().next()?;
    match &v.kind {
        Some(value::Kind::NumberValue(n)) => Some(*n),
        _ => None,
    }
}

fn extract_string_value(value: &Option<Struct>) -> Option<String> {
    let s = value.as_ref()?;
    let (_, v) = s.fields.iter().next()?;
    match &v.kind {
        Some(value::Kind::StringValue(s)) => Some(s.clone()),
        _ => None,
    }
}

fn map_resolve_reason(reason: i32) -> EvaluationReason {
    match ResolveReason::try_from(reason) {
        Ok(ResolveReason::Match) => EvaluationReason::TargetingMatch,
        Ok(ResolveReason::NoSegmentMatch) => EvaluationReason::Default,
        Ok(ResolveReason::FlagArchived) => EvaluationReason::Disabled,
        Ok(ResolveReason::TargetingKeyError) => EvaluationReason::Error,
        Ok(ResolveReason::Error) => EvaluationReason::Error,
        Ok(ResolveReason::UnrecognizedTargetingRule) => EvaluationReason::Error,
        _ => EvaluationReason::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use confidence_resolver::proto::google::{value, Struct, Value as ProtoValue};
    use open_feature::{EvaluationContext, EvaluationContextFieldValue, EvaluationReason, Value};
    use wiremock::{matchers::method, Mock, MockServer, ResponseTemplate};

    fn provider_with_gateway(
        server: &MockServer,
        initialize_timeout: Duration,
    ) -> ConfidenceProvider {
        let key = include_str!("../../../data/encryption_key_test.hex");
        ConfidenceProvider::new(
            ProviderOptions::new("test-secret", key.trim())
                .with_gateway_url(server.uri())
                .with_initialize_timeout(initialize_timeout),
        )
        .unwrap()
    }

    async fn serve_state(server: &MockServer, response: ResponseTemplate) {
        server.reset().await;
        Mock::given(method("GET"))
            .respond_with(response)
            .mount(server)
            .await;
    }

    async fn state_requests(server: &MockServer) -> usize {
        server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.method == "GET")
            .count()
    }

    // ==================== parse_flag_path tests ====================
    // Similar to Go's TestParseFlagPath

    #[test]
    fn test_parse_flag_path_simple() {
        let (flag, path) = parse_flag_path("my-flag");
        assert_eq!(flag, "my-flag");
        assert_eq!(path, None);
    }

    #[test]
    fn test_parse_flag_path_with_single_level() {
        let (flag, path) = parse_flag_path("my-flag.value");
        assert_eq!(flag, "my-flag");
        assert_eq!(path, Some("value".to_string()));
    }

    #[test]
    fn test_parse_flag_path_with_nested_path() {
        let (flag, path) = parse_flag_path("my-flag.nested.value");
        assert_eq!(flag, "my-flag");
        assert_eq!(path, Some("nested.value".to_string()));
    }

    // ==================== convert_evaluation_context tests ====================
    // Similar to Go's TestFlattenedContextToProto and TestProcessTargetingKey

    #[test]
    fn test_convert_evaluation_context_with_targeting_key() {
        let ctx = EvaluationContext::default().with_targeting_key("user-123");
        let result = convert_evaluation_context(&ctx);

        assert!(result.fields.contains_key("targeting_key"));
        if let Some(value::Kind::StringValue(s)) = &result.fields.get("targeting_key").unwrap().kind
        {
            assert_eq!(s, "user-123");
        } else {
            panic!("Expected string value for targeting_key");
        }
    }

    #[test]
    fn test_convert_evaluation_context_without_targeting_key() {
        let ctx = EvaluationContext::default().with_custom_field("other", "value");
        let result = convert_evaluation_context(&ctx);

        assert!(!result.fields.contains_key("targeting_key"));
        assert!(result.fields.contains_key("other"));
    }

    #[test]
    fn test_convert_evaluation_context_empty() {
        let ctx = EvaluationContext::default();
        let result = convert_evaluation_context(&ctx);

        assert!(result.fields.is_empty());
    }

    #[test]
    fn test_convert_evaluation_context_with_multiple_fields() {
        let ctx = EvaluationContext::default()
            .with_targeting_key("user-123")
            .with_custom_field("string_field", "value")
            .with_custom_field("bool_field", true)
            .with_custom_field("int_field", 42i64)
            .with_custom_field("float_field", 3.14f64);

        let result = convert_evaluation_context(&ctx);

        assert_eq!(result.fields.len(), 5); // targeting_key + 4 custom fields
    }

    // ==================== context_field_to_proto tests ====================
    // Similar to Go's TestGoValueToProto

    #[test]
    fn test_context_field_to_proto_bool() {
        let result = context_field_to_proto(&EvaluationContextFieldValue::Bool(true));
        assert!(result.is_some());
        if let Some(ProtoValue {
            kind: Some(value::Kind::BoolValue(b)),
        }) = result
        {
            assert!(b);
        } else {
            panic!("Expected bool value");
        }
    }

    #[test]
    fn test_context_field_to_proto_int() {
        let result = context_field_to_proto(&EvaluationContextFieldValue::Int(42));
        assert!(result.is_some());
        if let Some(ProtoValue {
            kind: Some(value::Kind::NumberValue(n)),
        }) = result
        {
            assert!((n - 42.0).abs() < f64::EPSILON);
        } else {
            panic!("Expected number value");
        }
    }

    #[test]
    fn test_context_field_to_proto_float() {
        let result = context_field_to_proto(&EvaluationContextFieldValue::Float(3.14));
        assert!(result.is_some());
        if let Some(ProtoValue {
            kind: Some(value::Kind::NumberValue(n)),
        }) = result
        {
            assert!((n - 3.14).abs() < 0.001);
        } else {
            panic!("Expected number value");
        }
    }

    #[test]
    fn test_context_field_to_proto_string() {
        let result = context_field_to_proto(&EvaluationContextFieldValue::String("hello".into()));
        assert!(result.is_some());
        if let Some(ProtoValue {
            kind: Some(value::Kind::StringValue(s)),
        }) = result
        {
            assert_eq!(s, "hello");
        } else {
            panic!("Expected string value");
        }
    }

    // Note: DateTime test skipped as it requires `time` crate as dev-dependency
    // The EvaluationContextFieldValue::DateTime variant returns None from context_field_to_proto

    // ==================== proto_value_to_openfeature tests ====================
    // Similar to Go's TestProtoValueToGo

    #[test]
    fn test_proto_value_to_openfeature_bool() {
        let proto_value = ProtoValue {
            kind: Some(value::Kind::BoolValue(true)),
        };
        let result = proto_value_to_openfeature(&proto_value);
        assert_eq!(result, Some(Value::Bool(true)));
    }

    #[test]
    fn test_proto_value_to_openfeature_number() {
        let proto_value = ProtoValue {
            kind: Some(value::Kind::NumberValue(42.5)),
        };
        let result = proto_value_to_openfeature(&proto_value);
        assert_eq!(result, Some(Value::Float(42.5)));
    }

    #[test]
    fn test_proto_value_to_openfeature_string() {
        let proto_value = ProtoValue {
            kind: Some(value::Kind::StringValue("hello".to_string())),
        };
        let result = proto_value_to_openfeature(&proto_value);
        assert_eq!(result, Some(Value::String("hello".to_string())));
    }

    #[test]
    fn test_proto_value_to_openfeature_null() {
        let proto_value = ProtoValue {
            kind: Some(value::Kind::NullValue(0)),
        };
        let result = proto_value_to_openfeature(&proto_value);
        assert_eq!(result, None);
    }

    #[test]
    fn test_proto_value_to_openfeature_none() {
        let proto_value = ProtoValue { kind: None };
        let result = proto_value_to_openfeature(&proto_value);
        assert_eq!(result, None);
    }

    // Note: List test requires access to prost_types::ListValue which isn't directly exported
    // The proto_value_to_openfeature function handles lists correctly - tested via integration tests

    #[test]
    fn test_proto_value_to_openfeature_struct() {
        let mut fields = HashMap::new();
        fields.insert(
            "key".to_string(),
            ProtoValue {
                kind: Some(value::Kind::StringValue("value".to_string())),
            },
        );
        let proto_value = ProtoValue {
            kind: Some(value::Kind::StructValue(Struct { fields })),
        };
        let result = proto_value_to_openfeature(&proto_value);
        if let Some(Value::Struct(s)) = result {
            assert_eq!(
                s.fields.get("key"),
                Some(&Value::String("value".to_string()))
            );
        } else {
            panic!("Expected struct value");
        }
    }

    // ==================== proto_struct_to_openfeature tests ====================
    // Similar to Go's TestProtoStructToGo

    #[test]
    fn test_proto_struct_to_openfeature_empty() {
        let proto_struct = Struct {
            fields: HashMap::new(),
        };
        let result = proto_struct_to_openfeature(&proto_struct);
        assert!(result.fields.is_empty());
    }

    #[test]
    fn test_proto_struct_to_openfeature_with_values() {
        let mut fields = HashMap::new();
        fields.insert(
            "name".to_string(),
            ProtoValue {
                kind: Some(value::Kind::StringValue("test".to_string())),
            },
        );
        fields.insert(
            "count".to_string(),
            ProtoValue {
                kind: Some(value::Kind::NumberValue(42.0)),
            },
        );
        fields.insert(
            "active".to_string(),
            ProtoValue {
                kind: Some(value::Kind::BoolValue(true)),
            },
        );
        let proto_struct = Struct { fields };

        let result = proto_struct_to_openfeature(&proto_struct);

        assert_eq!(
            result.fields.get("name"),
            Some(&Value::String("test".to_string()))
        );
        assert_eq!(result.fields.get("count"), Some(&Value::Float(42.0)));
        assert_eq!(result.fields.get("active"), Some(&Value::Bool(true)));
    }

    // ==================== navigate_path tests ====================
    // Similar to Go's TestGetValueForPath

    fn create_test_struct() -> Struct {
        let mut level3_fields = HashMap::new();
        level3_fields.insert(
            "level3".to_string(),
            ProtoValue {
                kind: Some(value::Kind::StringValue("deep-value".to_string())),
            },
        );
        let level3 = Struct {
            fields: level3_fields,
        };

        let mut level2_fields = HashMap::new();
        level2_fields.insert(
            "level2".to_string(),
            ProtoValue {
                kind: Some(value::Kind::StructValue(level3)),
            },
        );
        level2_fields.insert(
            "simple".to_string(),
            ProtoValue {
                kind: Some(value::Kind::StringValue("simple-value".to_string())),
            },
        );
        let level2 = Struct {
            fields: level2_fields,
        };

        let mut root_fields = HashMap::new();
        root_fields.insert(
            "level1".to_string(),
            ProtoValue {
                kind: Some(value::Kind::StructValue(level2)),
            },
        );
        root_fields.insert(
            "top".to_string(),
            ProtoValue {
                kind: Some(value::Kind::StringValue("top-value".to_string())),
            },
        );

        Struct {
            fields: root_fields,
        }
    }

    #[test]
    fn test_navigate_path_top_level() {
        let test_struct = create_test_struct();
        let result = navigate_path(Some(test_struct), "top");
        assert!(result.is_some());
        let s = result.unwrap();
        if let Some(ProtoValue {
            kind: Some(value::Kind::StringValue(v)),
        }) = s.fields.get("top")
        {
            assert_eq!(v, "top-value");
        } else {
            panic!("Expected string value at top");
        }
    }

    #[test]
    fn test_navigate_path_nested() {
        let test_struct = create_test_struct();
        let result = navigate_path(Some(test_struct), "level1.simple");
        assert!(result.is_some());
        let s = result.unwrap();
        if let Some(ProtoValue {
            kind: Some(value::Kind::StringValue(v)),
        }) = s.fields.get("simple")
        {
            assert_eq!(v, "simple-value");
        } else {
            panic!("Expected string value at level1.simple");
        }
    }

    #[test]
    fn test_navigate_path_deep_nested() {
        let test_struct = create_test_struct();
        let result = navigate_path(Some(test_struct), "level1.level2.level3");
        assert!(result.is_some());
        let s = result.unwrap();
        if let Some(ProtoValue {
            kind: Some(value::Kind::StringValue(v)),
        }) = s.fields.get("level3")
        {
            assert_eq!(v, "deep-value");
        } else {
            panic!("Expected string value at level1.level2.level3");
        }
    }

    #[test]
    fn test_navigate_path_nonexistent() {
        let test_struct = create_test_struct();
        let result = navigate_path(Some(test_struct), "does.not.exist");
        assert!(result.is_none());
    }

    #[test]
    fn test_navigate_path_none_input() {
        let result = navigate_path(None, "any.path");
        assert!(result.is_none());
    }

    #[test]
    fn test_navigate_path_non_struct_leaf() {
        let test_struct = create_test_struct();
        let result = navigate_path(Some(test_struct), "top.nonexistent");
        assert!(result.is_none());
    }

    #[test]
    fn test_navigate_path_non_struct_leaf_nested() {
        let test_struct = create_test_struct();
        // level1 is a struct, simple is a string — traversing further should fail
        let result = navigate_path(Some(test_struct.clone()), "level1.simple.deep");
        assert!(result.is_none());
        // but navigating to the leaf itself should succeed
        let result = navigate_path(Some(test_struct), "level1.simple");
        assert!(result.is_some());
    }

    // ==================== extract_*_value tests ====================

    #[test]
    fn test_extract_bool_value_valid() {
        let mut fields = HashMap::new();
        fields.insert(
            "enabled".to_string(),
            ProtoValue {
                kind: Some(value::Kind::BoolValue(true)),
            },
        );
        let s = Some(Struct { fields });
        let result = extract_bool_value(&s);
        assert_eq!(result, Some(true));
    }

    #[test]
    fn test_extract_bool_value_wrong_type() {
        let mut fields = HashMap::new();
        fields.insert(
            "value".to_string(),
            ProtoValue {
                kind: Some(value::Kind::StringValue("not a bool".to_string())),
            },
        );
        let s = Some(Struct { fields });
        let result = extract_bool_value(&s);
        assert_eq!(result, None);
    }

    #[test]
    fn test_extract_bool_value_none() {
        let result = extract_bool_value(&None);
        assert_eq!(result, None);
    }

    #[test]
    fn test_extract_number_value_valid() {
        let mut fields = HashMap::new();
        fields.insert(
            "count".to_string(),
            ProtoValue {
                kind: Some(value::Kind::NumberValue(42.5)),
            },
        );
        let s = Some(Struct { fields });
        let result = extract_number_value(&s);
        assert_eq!(result, Some(42.5));
    }

    #[test]
    fn test_extract_number_value_wrong_type() {
        let mut fields = HashMap::new();
        fields.insert(
            "value".to_string(),
            ProtoValue {
                kind: Some(value::Kind::BoolValue(true)),
            },
        );
        let s = Some(Struct { fields });
        let result = extract_number_value(&s);
        assert_eq!(result, None);
    }

    #[test]
    fn test_extract_number_value_none() {
        let result = extract_number_value(&None);
        assert_eq!(result, None);
    }

    #[test]
    fn test_extract_string_value_valid() {
        let mut fields = HashMap::new();
        fields.insert(
            "message".to_string(),
            ProtoValue {
                kind: Some(value::Kind::StringValue("hello".to_string())),
            },
        );
        let s = Some(Struct { fields });
        let result = extract_string_value(&s);
        assert_eq!(result, Some("hello".to_string()));
    }

    #[test]
    fn test_extract_string_value_wrong_type() {
        let mut fields = HashMap::new();
        fields.insert(
            "value".to_string(),
            ProtoValue {
                kind: Some(value::Kind::NumberValue(123.0)),
            },
        );
        let s = Some(Struct { fields });
        let result = extract_string_value(&s);
        assert_eq!(result, None);
    }

    #[test]
    fn test_extract_string_value_none() {
        let result = extract_string_value(&None);
        assert_eq!(result, None);
    }

    // ==================== map_resolve_reason tests ====================

    #[test]
    fn test_map_resolve_reason_match() {
        let result = map_resolve_reason(ResolveReason::Match as i32);
        assert_eq!(result, EvaluationReason::TargetingMatch);
    }

    #[test]
    fn test_map_resolve_reason_no_segment_match() {
        let result = map_resolve_reason(ResolveReason::NoSegmentMatch as i32);
        assert_eq!(result, EvaluationReason::Default);
    }

    #[test]
    fn test_map_resolve_reason_flag_archived() {
        let result = map_resolve_reason(ResolveReason::FlagArchived as i32);
        assert_eq!(result, EvaluationReason::Disabled);
    }

    #[test]
    fn test_map_resolve_reason_targeting_key_error() {
        let result = map_resolve_reason(ResolveReason::TargetingKeyError as i32);
        assert_eq!(result, EvaluationReason::Error);
    }

    #[test]
    fn test_map_resolve_reason_error() {
        let result = map_resolve_reason(ResolveReason::Error as i32);
        assert_eq!(result, EvaluationReason::Error);
    }

    #[test]
    fn test_map_resolve_reason_unrecognized_targeting_rule() {
        let result = map_resolve_reason(ResolveReason::UnrecognizedTargetingRule as i32);
        assert_eq!(result, EvaluationReason::Error);
    }

    #[test]
    fn test_map_resolve_reason_unknown() {
        let result = map_resolve_reason(999); // Invalid value
        assert_eq!(result, EvaluationReason::Unknown);
    }

    // ==================== Provider tests ====================

    #[test]
    fn test_provider_options_new() {
        let options = ProviderOptions::new("test-secret", "00".repeat(32));
        assert_eq!(options.client_secret, "test-secret");
        assert!(options.initialize_timeout.is_none());
        assert!(options.state_poll_interval.is_none());
        assert!(options.flush_interval.is_none());
        assert!(options.materialization_store.is_none());
        assert!(!options.disable_exposure_collection);
    }

    #[test]
    fn test_provider_options_with_disable_exposure_collection() {
        let options =
            ProviderOptions::new("test-secret", "00".repeat(32)).with_disable_exposure_collection();
        assert!(options.disable_exposure_collection);
    }

    #[tokio::test]
    #[ignore] // Flaky due to global logger state shared across tests
    async fn test_disable_exposure_collection_does_not_enqueue_assigns() {
        use crate::host::{ASSIGN_LOGGER, RESOLVE_LOGGER};
        use crate::test_utils::{create_state_with_flag, TEST_CLIENT_SECRET};
        use open_feature::provider::FeatureProvider;

        let options = ProviderOptions::new(TEST_CLIENT_SECRET, "00".repeat(32))
            .with_disable_exposure_collection();
        let provider = ConfidenceProvider::new(options).expect("Failed to create provider");
        assert!(provider.disable_exposure_collection);

        let (state, account_id) = create_state_with_flag();
        provider
            .state
            .update(state, account_id, vec![crate::state::LogDestination::Edge])
            .await;

        let _ = ASSIGN_LOGGER.checkpoint();
        let _ = RESOLVE_LOGGER.checkpoint();

        let ctx = EvaluationContext::default().with_targeting_key("user-1");
        let result =
            FeatureProvider::resolve_bool_value(&provider, "test-flag.enabled", &ctx).await;
        assert!(
            result.is_ok(),
            "expected successful resolve: {:?}",
            result.err()
        );

        let assigns = ASSIGN_LOGGER.checkpoint();
        let resolves = RESOLVE_LOGGER.checkpoint();
        assert!(
            assigns.flag_assigned.is_empty(),
            "disable_exposure_collection must not enqueue assigns"
        );
        assert!(
            !resolves.client_resolve_info.is_empty() || !resolves.flag_resolve_info.is_empty(),
            "disable_exposure_collection must still log resolves"
        );
    }

    #[test]
    fn test_provider_options_with_initialize_timeout() {
        let options = ProviderOptions::new("test-secret", "00".repeat(32))
            .with_initialize_timeout(Duration::from_secs(5));
        assert_eq!(options.initialize_timeout, Some(Duration::from_secs(5)));
    }

    #[test]
    fn test_provider_options_with_state_poll_interval() {
        let options = ProviderOptions::new("test-secret", "00".repeat(32))
            .with_state_poll_interval(Duration::from_secs(60));
        assert_eq!(options.state_poll_interval, Some(Duration::from_secs(60)));
    }

    #[test]
    fn test_provider_options_with_confidence_materialization_store() {
        let options = ProviderOptions::new("test-secret", "00".repeat(32))
            .with_confidence_materialization_store();
        assert!(matches!(
            options.materialization_store,
            Some(MaterializationStoreConfig::ConfidenceRemote)
        ));
    }

    #[tokio::test]
    async fn test_provider_metadata() {
        let options = ProviderOptions::new("test-secret", "00".repeat(32));
        let provider = ConfidenceProvider::new(options).expect("Failed to create provider");

        assert_eq!(provider.metadata().name, "confidence-local-resolver");
    }

    #[tokio::test]
    async fn test_provider_status_before_init() {
        let options = ProviderOptions::new("test-secret", "00".repeat(32));
        let provider = ConfidenceProvider::new(options).expect("Failed to create provider");

        use open_feature::provider::FeatureProvider;
        assert!(matches!(provider.status(), ProviderStatus::NotReady));
    }

    #[tokio::test]
    async fn initialization_timeout_leaves_provider_not_ready() {
        let server = MockServer::start().await;
        serve_state(
            &server,
            ResponseTemplate::new(200).set_delay(Duration::from_secs(5)),
        )
        .await;
        let mut provider = provider_with_gateway(&server, Duration::from_millis(50));

        let started = Instant::now();
        provider.initialize(&EvaluationContext::default()).await;

        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!(provider.status(), ProviderStatus::NotReady);
        let result =
            FeatureProvider::resolve_bool_value(&provider, "flag", &EvaluationContext::default())
                .await;
        assert_eq!(
            result.as_ref().unwrap_err().code,
            EvaluationErrorCode::ProviderNotReady
        );
        assert!(result.map(|details| details.value).unwrap_or(true));
        provider.shutdown().await;
    }

    #[tokio::test]
    async fn retries_until_state_is_available() {
        let server = MockServer::start().await;
        serve_state(&server, ResponseTemplate::new(503)).await;
        let mut provider = provider_with_gateway(&server, Duration::from_secs(1));
        provider.state_poll_interval = Duration::from_millis(50);
        provider.init().await.unwrap();

        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(state_requests(&server).await, 1);
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(state_requests(&server).await, 3);
        assert_eq!(provider.status(), ProviderStatus::NotReady);

        serve_state(
            &server,
            ResponseTemplate::new(200).set_body_bytes(
                include_bytes!("../../../data/resolver_state_encrypted.pb").as_slice(),
            ),
        )
        .await;

        tokio::time::timeout(Duration::from_secs(2), async {
            while provider.status() != ProviderStatus::Ready {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("provider did not recover");

        let last_good = provider.state.get().unwrap();
        serve_state(&server, ResponseTemplate::new(503)).await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while state_requests(&server).await == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("provider did not poll after recovery");
        assert_eq!(provider.status(), ProviderStatus::Ready);
        assert!(Arc::ptr_eq(&last_good, &provider.state.get().unwrap()));
        provider.shutdown().await;
    }

    #[tokio::test]
    async fn shutdown_cancels_in_flight_retry() {
        let server = MockServer::start().await;
        serve_state(&server, ResponseTemplate::new(503)).await;
        let mut provider = provider_with_gateway(&server, Duration::from_secs(30));
        provider.init().await.unwrap();

        serve_state(
            &server,
            ResponseTemplate::new(200).set_delay(Duration::from_secs(30)),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(1_200)).await;
        assert_eq!(state_requests(&server).await, 1);

        let started = Instant::now();
        let task = provider.background_tasks[0].abort_handle();
        provider.shutdown().await;
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(task.is_finished());
    }

    #[tokio::test]
    async fn sdk_registration_settles_on_terminal_startup_error() {
        for response in [
            ResponseTemplate::new(401),
            ResponseTemplate::new(403),
            ResponseTemplate::new(200).set_body_bytes(b"invalid encrypted state"),
        ] {
            let server = MockServer::start().await;
            serve_state(&server, response).await;
            let provider = provider_with_gateway(&server, Duration::from_secs(5));
            let state = Arc::clone(&provider.state);
            let mut api = open_feature::OpenFeature::default();
            tokio::time::timeout(Duration::from_secs(1), api.set_provider(provider))
                .await
                .expect("terminal error must settle registration promptly");
            assert_eq!(state.status(), ProviderStatus::Error);
            let result = api.create_client().get_bool_value("flag", None, None).await;
            assert!(result.as_ref().unwrap_err().message.is_some());
            assert!(!result.unwrap_or(false));
            tokio::time::sleep(STATE_RETRY_INTERVAL + Duration::from_millis(50)).await;
            assert_eq!(state_requests(&server).await, 1);
            api.shutdown().await;
        }
    }

    #[tokio::test]
    async fn sdk_named_provider_recovers_after_provisioning() {
        let server = MockServer::start().await;
        serve_state(&server, ResponseTemplate::new(404)).await;
        let provider = provider_with_gateway(&server, Duration::from_millis(100));
        let state = Arc::clone(&provider.state);
        let mut api = open_feature::OpenFeature::default();
        api.set_named_provider("recovering", provider).await;
        let client = api.create_named_client("recovering");
        let result = client.get_bool_value("flag", None, None).await;
        assert_eq!(
            result.unwrap_err().code,
            EvaluationErrorCode::ProviderNotReady
        );
        serve_state(
            &server,
            ResponseTemplate::new(200).set_body_bytes(
                include_bytes!("../../../data/resolver_state_encrypted.pb").as_slice(),
            ),
        )
        .await;
        tokio::time::timeout(Duration::from_secs(3), async {
            while !state.is_initialized() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("provider did not recover");
        assert_eq!(state.status(), ProviderStatus::Ready);
        assert_ne!(
            client
                .get_bool_value("missing", None, None)
                .await
                .unwrap_err()
                .code,
            EvaluationErrorCode::ProviderNotReady
        );
        api.shutdown().await;
    }

    #[tokio::test]
    async fn sdk_evaluates_cached_state_through_refresh_failures_and_304() {
        let server = MockServer::start().await;
        serve_state(&server, ResponseTemplate::new(304)).await;
        let mut provider = provider_with_gateway(&server, Duration::from_secs(5));
        provider.state_poll_interval = Duration::from_secs(60);
        provider.disable_exposure_collection = true;
        let state = Arc::clone(&provider.state);
        let fetcher = Arc::clone(&provider.state_fetcher);
        let (initial, account) = crate::test_utils::create_state_with_flag();
        state
            .update(initial, account, vec![crate::state::LogDestination::Edge])
            .await;
        let mut api = open_feature::OpenFeature::default();
        api.set_provider(provider).await;
        assert_eq!(state.status(), ProviderStatus::Ready);
        let cached = state.get().unwrap();
        let context = EvaluationContext::default().with_targeting_key("test-user");
        let client = api.create_client();
        assert!(client
            .get_bool_value("test-flag.enabled", Some(&context), None)
            .await
            .unwrap());

        for response in [
            ResponseTemplate::new(403),
            ResponseTemplate::new(503),
            ResponseTemplate::new(200).set_body_bytes(b"bad state"),
        ] {
            serve_state(&server, response).await;
            assert!(refresh_state(&fetcher, &state, Duration::from_secs(1))
                .await
                .is_err());
            assert_eq!(state.status(), ProviderStatus::Ready);
            assert!(Arc::ptr_eq(&cached, &state.get().unwrap()));
            assert!(client
                .get_bool_value("test-flag.enabled", Some(&context), None)
                .await
                .unwrap());
        }
        serve_state(&server, ResponseTemplate::new(304)).await;
        refresh_state(&fetcher, &state, Duration::from_secs(1))
            .await
            .unwrap();
        assert_eq!(state.status(), ProviderStatus::Ready);
        assert!(Arc::ptr_eq(&cached, &state.get().unwrap()));
        assert!(client
            .get_bool_value("test-flag.enabled", Some(&context), None)
            .await
            .unwrap());
        api.shutdown().await;
    }

    // ==================== no_variant_matched_error tests ====================

    #[test]
    fn test_no_variant_matched_error_default_reason() {
        let error = no_variant_matched_error(&EvaluationReason::Default);
        assert_eq!(error.message, Some("No targeting rule matched".to_string()));
    }

    #[test]
    fn test_no_variant_matched_error_disabled_reason() {
        let error = no_variant_matched_error(&EvaluationReason::Disabled);
        assert_eq!(error.message, Some("Flag is disabled".to_string()));
    }

    #[test]
    fn test_no_variant_matched_error_other_reason() {
        let error = no_variant_matched_error(&EvaluationReason::Unknown);
        assert_eq!(error.message, Some("No variant assigned".to_string()));
    }

    // ==================== Provider resolve error tests ====================
    // Tests that verify provider returns errors when no variant matches,
    // allowing callers to use their own defaults via .unwrap_or()

    async fn setup_provider_with_minimal_state() -> ConfidenceProvider {
        use crate::test_utils::{create_minimal_state, TEST_CLIENT_SECRET};

        let options = ProviderOptions::new(TEST_CLIENT_SECRET, "00".repeat(32));
        let provider = ConfidenceProvider::new(options).expect("Failed to create provider");

        // Set minimal state (no flags configured)
        let (state, account_id) = create_minimal_state();
        provider
            .state
            .update(state, account_id, vec![crate::state::LogDestination::Edge])
            .await;

        provider
    }

    #[tokio::test]
    async fn test_resolve_bool_returns_error_when_no_variant() {
        use open_feature::provider::FeatureProvider;

        let provider = setup_provider_with_minimal_state().await;

        let ctx = EvaluationContext::default().with_targeting_key("test-user");
        let result = FeatureProvider::resolve_bool_value(&provider, "nonexistent-flag", &ctx).await;

        // Should return an error, allowing caller to use .unwrap_or(default)
        assert!(result.is_err(), "Expected error when flag not found");
    }

    #[tokio::test]
    async fn test_resolve_int_returns_error_when_no_variant() {
        use open_feature::provider::FeatureProvider;

        let provider = setup_provider_with_minimal_state().await;

        let ctx = EvaluationContext::default().with_targeting_key("test-user");
        let result = FeatureProvider::resolve_int_value(&provider, "nonexistent-flag", &ctx).await;

        assert!(result.is_err(), "Expected error when flag not found");
    }

    #[tokio::test]
    async fn test_resolve_float_returns_error_when_no_variant() {
        use open_feature::provider::FeatureProvider;

        let provider = setup_provider_with_minimal_state().await;

        let ctx = EvaluationContext::default().with_targeting_key("test-user");
        let result =
            FeatureProvider::resolve_float_value(&provider, "nonexistent-flag", &ctx).await;

        assert!(result.is_err(), "Expected error when flag not found");
    }

    #[tokio::test]
    async fn test_resolve_string_returns_error_when_no_variant() {
        use open_feature::provider::FeatureProvider;

        let provider = setup_provider_with_minimal_state().await;

        let ctx = EvaluationContext::default().with_targeting_key("test-user");
        let result =
            FeatureProvider::resolve_string_value(&provider, "nonexistent-flag", &ctx).await;

        assert!(result.is_err(), "Expected error when flag not found");
    }

    #[tokio::test]
    async fn test_resolve_struct_returns_error_when_no_variant() {
        use open_feature::provider::FeatureProvider;

        let provider = setup_provider_with_minimal_state().await;

        let ctx = EvaluationContext::default().with_targeting_key("test-user");
        let result =
            FeatureProvider::resolve_struct_value(&provider, "nonexistent-flag", &ctx).await;

        assert!(result.is_err(), "Expected error when flag not found");
    }

    #[tokio::test]
    async fn test_caller_can_use_unwrap_or_for_default() {
        use open_feature::provider::FeatureProvider;

        let provider = setup_provider_with_minimal_state().await;

        let ctx = EvaluationContext::default().with_targeting_key("test-user");

        // Demonstrate the intended usage pattern: caller provides their own default
        let bool_value = FeatureProvider::resolve_bool_value(&provider, "nonexistent-flag", &ctx)
            .await
            .map(|r| r.value)
            .unwrap_or(true); // Caller's default
        assert!(bool_value, "Should use caller's default of true");

        let int_value = FeatureProvider::resolve_int_value(&provider, "nonexistent-flag", &ctx)
            .await
            .map(|r| r.value)
            .unwrap_or(42); // Caller's default
        assert_eq!(int_value, 42, "Should use caller's default of 42");

        let string_value =
            FeatureProvider::resolve_string_value(&provider, "nonexistent-flag", &ctx)
                .await
                .map(|r| r.value)
                .unwrap_or_else(|_| "my-default".to_string()); // Caller's default
        assert_eq!(string_value, "my-default", "Should use caller's default");
    }

    // ==================== Provider resolve with default tests ====================

    async fn setup_provider_with_state(
        (state, account_id): (confidence_resolver::ResolverState, String),
    ) -> ConfidenceProvider {
        let options = ProviderOptions::new(crate::test_utils::TEST_CLIENT_SECRET, "00".repeat(32));
        let provider = ConfidenceProvider::new(options).expect("Failed to create provider");
        provider
            .state
            .update(state, account_id, vec![crate::state::LogDestination::Edge])
            .await;
        provider
    }

    #[tokio::test]
    async fn test_resolve_with_default_returns_value_on_match() {
        let provider = setup_provider_with_state(crate::test_utils::create_state_with_flag()).await;
        let ctx = EvaluationContext::default().with_targeting_key("test-user");

        let details = provider
            .resolve_string_value("test-flag.message", "fallback".to_string(), &ctx)
            .await
            .unwrap();

        assert!(details.value.starts_with("Feature is"));
        assert!(details.variant.is_some());
        assert_eq!(details.reason, Some(EvaluationReason::TargetingMatch));
    }

    #[tokio::test]
    async fn test_resolve_with_default_returns_default_when_no_rule_matches() {
        let provider =
            setup_provider_with_state(crate::test_utils::create_state_with_unmatched_flag()).await;
        let ctx = EvaluationContext::default().with_targeting_key("test-user");

        let details = provider
            .resolve_bool_value("test-flag.enabled", true, &ctx)
            .await
            .unwrap();

        assert!(details.value);
        assert_eq!(details.variant, None);
        assert_eq!(details.reason, Some(EvaluationReason::Default));
    }

    #[tokio::test]
    async fn test_resolve_with_default_returns_struct_on_match() {
        let provider = setup_provider_with_state(crate::test_utils::create_state_with_flag()).await;
        let ctx = EvaluationContext::default().with_targeting_key("test-user");

        let details = provider
            .resolve_struct_value("test-flag", StructValue::default(), &ctx)
            .await
            .unwrap();

        assert!(details.value.fields.contains_key("enabled"));
        assert_eq!(details.reason, Some(EvaluationReason::TargetingMatch));
    }

    #[tokio::test]
    async fn test_resolve_with_default_returns_error_when_flag_not_found() {
        let provider = setup_provider_with_minimal_state().await;
        let ctx = EvaluationContext::default().with_targeting_key("test-user");

        let error = provider
            .resolve_bool_value("nonexistent-flag", true, &ctx)
            .await
            .unwrap_err();

        assert_eq!(error.code, EvaluationErrorCode::FlagNotFound);
    }

    #[tokio::test]
    async fn test_resolve_with_default_returns_error_when_path_not_found() {
        let provider = setup_provider_with_state(crate::test_utils::create_state_with_flag()).await;
        let ctx = EvaluationContext::default().with_targeting_key("test-user");

        let error = provider
            .resolve_bool_value("test-flag.missing", true, &ctx)
            .await
            .unwrap_err();

        assert_eq!(error.code, EvaluationErrorCode::FlagNotFound);
    }

    #[tokio::test]
    async fn test_resolve_with_default_returns_error_on_type_mismatch() {
        let provider = setup_provider_with_state(crate::test_utils::create_state_with_flag()).await;
        let ctx = EvaluationContext::default().with_targeting_key("test-user");

        let error = provider
            .resolve_float_value("test-flag.message", 1.5, &ctx)
            .await
            .unwrap_err();

        assert_eq!(error.code, EvaluationErrorCode::TypeMismatch);
    }

    #[test]
    fn test_extract_scalar_null_uses_default() {
        let mut fields = HashMap::new();
        fields.insert(
            "enabled".to_string(),
            ProtoValue {
                kind: Some(value::Kind::NullValue(0)),
            },
        );

        let extracted = extract_scalar(&Some(Struct { fields }), extract_bool_value, "unused");

        assert_eq!(extracted.unwrap(), None);
    }

    #[test]
    fn test_disable_exposure_collection_key_stripped_from_context() {
        let ctx = EvaluationContext::default()
            .with_targeting_key("user-123")
            .with_custom_field("country", "SE")
            .with_custom_field("_confidence_skip_apply", true);

        let mut ctx_clone = ctx.clone();
        let disable_exposure_collection = ctx_clone
            .custom_fields
            .remove("_confidence_skip_apply")
            .and_then(|v| match v {
                EvaluationContextFieldValue::Bool(b) => Some(b),
                _ => None,
            })
            .unwrap_or(false);

        assert!(disable_exposure_collection);

        let proto = convert_evaluation_context(&ctx_clone);
        assert!(
            !proto.fields.contains_key("_confidence_skip_apply"),
            "Expected _confidence_skip_apply to be stripped from context"
        );
        assert!(proto.fields.contains_key("targeting_key"));
        assert!(proto.fields.contains_key("country"));
    }

    #[test]
    fn test_disable_exposure_collection_defaults_to_false() {
        let ctx = EvaluationContext::default().with_targeting_key("user-123");

        let mut ctx_clone = ctx.clone();
        let disable_exposure_collection = ctx_clone
            .custom_fields
            .remove("_confidence_skip_apply")
            .and_then(|v| match v {
                EvaluationContextFieldValue::Bool(b) => Some(b),
                _ => None,
            })
            .unwrap_or(false);

        assert!(!disable_exposure_collection);
    }

    #[test]
    fn test_is_null_value_with_null() {
        let mut fields = HashMap::new();
        fields.insert(
            "prop".to_string(),
            ProtoValue {
                kind: Some(value::Kind::NullValue(0)),
            },
        );
        assert!(is_null_value(&Some(Struct { fields })));
    }

    #[test]
    fn test_is_null_value_with_none() {
        assert!(is_null_value(&None));
    }

    #[test]
    fn test_is_null_value_with_empty_struct() {
        assert!(is_null_value(&Some(Struct {
            fields: HashMap::new(),
        })));
    }

    #[test]
    fn test_is_null_value_with_bool() {
        let mut fields = HashMap::new();
        fields.insert(
            "prop".to_string(),
            ProtoValue {
                kind: Some(value::Kind::BoolValue(true)),
            },
        );
        assert!(!is_null_value(&Some(Struct { fields })));
    }

    #[test]
    fn test_is_null_value_with_string() {
        let mut fields = HashMap::new();
        fields.insert(
            "prop".to_string(),
            ProtoValue {
                kind: Some(value::Kind::StringValue("hello".to_string())),
            },
        );
        assert!(!is_null_value(&Some(Struct { fields })));
    }
}
