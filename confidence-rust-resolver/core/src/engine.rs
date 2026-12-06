//! The long-lived parts of a resolver: the module fetcher, the log shipper, the dedupe filters and
//! the current generation. The engine polls the CDN and swaps in new modules without dropping
//! resolves.
//!
//! Every resolve runs under a [`Lease`] on one generation, held across all of its module calls
//! and any materialization store read in between. A swap publishes the new generation, marks the
//! old one retiring (new leases go to the new one), waits for the old one's leases to end, then
//! flushes it once: logs live in shared memory, so one flush covers every instance.
//!
//! Instances are not held by the engine: callers keep them in [`InstanceSlot`]s, through the
//! [`Instances`] trait, and choose their own concurrency.
//!
//! [`InstanceSlot`]: crate::InstanceSlot

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use arc_swap::ArcSwapOption;
use prost::Message;
use tokio::sync::{watch, Notify};
use tokio::task::JoinHandle;
use tokio::time::Instant;

use crate::cdn::{self, EncryptionKey, FetchError, Fetcher, FetcherConfig};
use crate::ingest::{Shipper, ShipperConfig, DEFAULT_INGEST_BASE_URL};
use crate::pb::confidence::flags::wasm::v1::materialization::Record;
use crate::pb::confidence::flags::wasm::v1::{
    counter, Counter, EvaluateRequest, ModuleTrapCause, ResolverTelemetry, WriteFlagLogsRequest,
};
use crate::slot::Instances;
use crate::{Config, DedupeFilter, Error, Filter, Generation, Instance, Resolved, Step};

/// How exposure (apply) events are deduplicated.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Exposure {
    /// Each (unit, flag, variant) exposure is logged once per process. The default.
    #[default]
    Deduplicated,
    /// Every exposure is logged.
    All,
    /// Exposures are not logged.
    None,
}

// Filter sizes in 64 KiB pages, as in the Java and Go hosts.
const APPLY_FILTER_PAGES: u32 = 8;
const SCHEMA_FILTER_PAGES: u32 = 2;
/// Rebuilds of a trapping module before giving up on it until a new module is published.
const MAX_REPLACEMENTS: u32 = 3;

pub type StoreError = Box<dyn std::error::Error + Send + Sync>;
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Storage for materializations: the records sticky and intake rules read and write.
pub trait MaterializationStore: Send + Sync {
    /// Answers the requested records. Omitted records are absent.
    fn read(&self, requested: Vec<Record>) -> BoxFuture<'_, Result<Vec<Record>, StoreError>>;
    fn write(&self, records: Vec<Record>) -> BoxFuture<'_, Result<(), StoreError>>;
}

/// Configures an [`Engine`]. Build it with [`EngineConfig::new`] and adjust the defaults.
#[derive(Clone)]
pub struct EngineConfig {
    pub client_secret: String,
    pub encryption_key: EncryptionKey,
    pub http_client: reqwest::Client,
    pub fetcher: FetcherConfig,
    pub ingest_base_url: String,
    pub max_memory_bytes: u64,
    pub exposure: Exposure,
    /// CDN polls; default 10s.
    pub poll_interval: Duration,
    /// Timed log flushes; default 30s.
    pub flush_interval: Duration,
    /// Startup retries; default 1s.
    pub retry_interval: Duration,
    /// Called once, when the first module is installed after [`Engine::start`] returned without
    /// one.
    pub on_ready: Arc<dyn Fn() + Send + Sync>,
    /// Overrides the filter `exposure` selects (tests).
    #[doc(hidden)]
    pub apply_filter: Option<Filter>,
}

impl EngineConfig {
    pub fn new(client_secret: impl Into<String>, encryption_key: EncryptionKey) -> Self {
        Self {
            client_secret: client_secret.into(),
            encryption_key,
            http_client: reqwest::Client::new(),
            fetcher: FetcherConfig::default(),
            ingest_base_url: DEFAULT_INGEST_BASE_URL.into(),
            max_memory_bytes: crate::DEFAULT_MAX_MEMORY_BYTES,
            exposure: Exposure::default(),
            poll_interval: Duration::from_secs(10),
            flush_interval: Duration::from_secs(30),
            retry_interval: Duration::from_secs(1),
            on_ready: Arc::new(|| {}),
            apply_filter: None,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    /// No module has been installed yet.
    #[error("resolver not ready: no module loaded yet")]
    NotReady,
    #[error("resolver is closed")]
    Closed,
    #[error(transparent)]
    Host(#[from] Error),
    /// Fetching the module failed in a way worth retrying.
    #[error("{0}")]
    Fetch(String),
    #[error("materialization store: {0}")]
    Store(StoreError),
    /// A startup failure retrying won't fix: a rejected credential, an artifact that doesn't
    /// decrypt, a module this host can't run.
    #[error("{0}")]
    Terminal(String),
    /// The first module didn't arrive in time. The engine keeps polling and serves once one does.
    #[error("no resolver module within {timeout:?} (still polling): {last}")]
    StartTimeout { timeout: Duration, last: String },
    #[error("close timed out with resolves or log deliveries still in flight")]
    CloseTimeout,
}

/// Flag-log batch counts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LogDelivery {
    /// Accepted by ingestion.
    pub delivered: u64,
    /// Rejected, or retries exhausted.
    pub failed: u64,
    /// Never sent: the queue was full or closed.
    pub dropped: u64,
}

/// One installed module: its generation and the bookkeeping to retire it.
pub struct GenState {
    pub(crate) id: u64,
    pub(crate) generation: Generation,
    module: Arc<cdn::Module>,
    log_token: Arc<str>,
    /// For engine-side calls (warm, timed and final flushes, metrics), so they need no slot.
    maintenance: Mutex<Option<Instance>>,
    /// Leases in flight, with RETIRING set once the generation is replaced.
    active: AtomicU64,
    drained: Notify,
}

const RETIRING: u64 = 1 << 63;

impl GenState {
    fn try_enter(&self) -> bool {
        if self.active.fetch_add(1, Ordering::AcqRel) & RETIRING != 0 {
            self.leave();
            return false;
        }
        true
    }

    fn leave(&self) {
        if self.active.fetch_sub(1, Ordering::AcqRel) == RETIRING | 1 {
            self.drained.notify_one();
        }
    }

    /// Marks the generation retiring and waits for its leases to end. It must be unpublished
    /// first, so that new leases go elsewhere.
    async fn drain(&self) {
        self.active.fetch_or(RETIRING, Ordering::AcqRel);
        loop {
            let notified = self.drained.notified();
            if self.active.load(Ordering::Acquire) & !RETIRING == 0 {
                return;
            }
            notified.await;
        }
    }

    fn with_maintenance<R>(
        &self,
        f: impl FnOnce(&mut Instance) -> crate::Result<R>,
    ) -> crate::Result<R> {
        let mut m = self.maintenance.lock().unwrap_or_else(|e| e.into_inner());
        if m.is_none() {
            *m = Some(self.generation.instance()?);
        }
        f(m.as_mut().expect("created above"))
    }

    /// Flushes the drained generation's logs and releases its maintenance instance.
    fn close(&self) {
        if let Err(e) = self.with_maintenance(|i| i.flush_logs()) {
            tracing::warn!(error = %e, "final flush of a retired resolver module failed");
        }
        if let Some(m) = self
            .maintenance
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = m.destroy();
        }
    }
}

/// A claim on one generation. While any lease on a generation is held, it is not retired: a
/// suspended resolve resumes on the generation it started on.
pub struct Lease {
    state: Arc<GenState>,
}

impl Lease {
    pub(crate) fn state(&self) -> &Arc<GenState> {
        &self.state
    }

    pub fn generation(&self) -> &Generation {
        &self.state.generation
    }

    /// Increases with each installed generation.
    pub fn generation_id(&self) -> u64 {
        self.state.id
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.state.leave();
    }
}

/// Resolves against the current module generation. Cheap to clone.
#[derive(Clone)]
pub struct Engine {
    inner: Arc<Inner>,
}

struct Inner {
    cfg: EngineConfig,
    wasm: wasmtime::Engine,
    fetcher: Fetcher,
    shipper: Shipper,
    apply_filter: Filter,
    schema_filter: Filter,
    current: ArcSwapOption<GenState>,
    /// Orders publishing against close: nothing is published after it.
    publish: Mutex<()>,
    closed: AtomicBool,
    next_id: AtomicU64,
    /// Traps not yet reported; the next flag-log batch carries them.
    traps: AtomicU64,
    /// Rebuilds since the module last wrote logs or a new module was fetched.
    replacements: AtomicU32,
    /// on_ready is due (or done).
    notified: AtomicBool,
    runtime: tokio::runtime::Handle,
    shutdown: watch::Sender<bool>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl Engine {
    /// Creates an engine inside a tokio runtime. It doesn't touch the network; call
    /// [`Engine::start`].
    pub fn new(cfg: EngineConfig) -> Result<Self, EngineError> {
        let wasm = crate::new_engine()?;
        let dedupe = |pages| DedupeFilter::new(&wasm, pages).map(Filter::Dedupe);
        let apply_filter = match (&cfg.apply_filter, cfg.exposure) {
            (Some(f), _) => f.clone(),
            (None, Exposure::All) => Filter::NeverSeen,
            (None, Exposure::None) => Filter::AlwaysSeen,
            (None, Exposure::Deduplicated) => dedupe(APPLY_FILTER_PAGES)?,
        };
        let schema_filter = dedupe(SCHEMA_FILTER_PAGES)?;
        let fetcher = Fetcher::new(
            cfg.http_client.clone(),
            &cfg.client_secret,
            &cfg.encryption_key,
            cfg.fetcher.clone(),
        );
        let shipper = Shipper::new(
            cfg.http_client.clone(),
            ShipperConfig {
                base_url: cfg.ingest_base_url.clone(),
                report: Arc::new(|e| tracing::warn!(error = %e, "flag log delivery failed")),
                ..ShipperConfig::default()
            },
        );
        Ok(Self {
            inner: Arc::new(Inner {
                cfg,
                wasm,
                fetcher,
                shipper,
                apply_filter,
                schema_filter,
                current: ArcSwapOption::empty(),
                publish: Mutex::new(()),
                closed: AtomicBool::new(false),
                next_id: AtomicU64::new(1),
                traps: AtomicU64::new(0),
                replacements: AtomicU32::new(0),
                notified: AtomicBool::new(false),
                runtime: tokio::runtime::Handle::current(),
                shutdown: watch::channel(false).0,
                tasks: Mutex::new(Vec::new()),
            }),
        })
    }

    /// Installs the first module, retrying until init_timeout, then starts polling and timed log
    /// flushes. [`EngineError::Terminal`] means the engine won't become ready and isn't polling.
    /// [`EngineError::StartTimeout`] means it keeps polling and calls `on_ready` once a module is
    /// installed.
    pub async fn start(&self, init_timeout: Duration) -> Result<(), EngineError> {
        let deadline = Instant::now() + init_timeout;
        let mut last = String::new();
        loop {
            match tokio::time::timeout_at(deadline, self.load()).await {
                Ok(Ok(())) if self.inner.current.load().is_some() => {
                    self.inner.notified.store(true, Ordering::Release); // start reports readiness itself
                    self.start_loops();
                    return Ok(());
                }
                Ok(Ok(())) => last = "no module installed".into(),
                Ok(Err(e @ EngineError::Terminal(_))) => return Err(e),
                Ok(Err(e)) => {
                    tracing::warn!(error = %e, "loading resolver module failed; retrying");
                    last = e.to_string();
                }
                Err(_) => {}
            }
            let next = Instant::now() + self.inner.cfg.retry_interval;
            if next >= deadline {
                tokio::time::sleep_until(deadline).await;
                self.start_loops();
                return Err(EngineError::StartTimeout {
                    timeout: init_timeout,
                    last,
                });
            }
            tokio::time::sleep_until(next).await;
        }
    }

    fn start_loops(&self) {
        let poll = self.every(self.inner.cfg.poll_interval, |e| async move {
            if let Err(err) = e.load().await {
                tracing::warn!(error = %err, "updating resolver module failed; keeping the current one");
            }
        });
        let flush = self.every(
            self.inner.cfg.flush_interval,
            |e| async move { e.flush().await },
        );
        self.inner.tasks.lock().unwrap().extend([poll, flush]);
    }

    fn every<F, Fut>(&self, period: Duration, f: F) -> JoinHandle<()>
    where
        F: Fn(Engine) -> Fut + Send + 'static,
        Fut: Future<Output = ()> + Send,
    {
        let engine = self.clone();
        let mut shutdown = self.inner.shutdown.subscribe();
        self.inner.runtime.spawn(async move {
            let mut ticks = tokio::time::interval_at(Instant::now() + period, period);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = shutdown.changed() => return, // only ever set to true
                    _ = ticks.tick() => f(engine.clone()).await,
                }
            }
        })
    }

    /// Fetches the module and, if it changed, installs it.
    pub async fn load(&self) -> Result<(), EngineError> {
        match self.inner.fetcher.fetch().await {
            Ok(m) => {
                self.inner.replacements.store(0, Ordering::Relaxed); // a new module gets its own
                self.install(Arc::new(m)).await
            }
            Err(FetchError::NotModified) => Ok(()),
            Err(e @ FetchError::Terminal(_)) => Err(EngineError::Terminal(e.to_string())),
            Err(e) => Err(EngineError::Fetch(e.to_string())),
        }
    }

    /// Creates a generation for module and publishes it, retiring the one it replaces.
    async fn install(&self, module: Arc<cdn::Module>) -> Result<(), EngineError> {
        let inner = &self.inner;
        let id = inner.next_id.fetch_add(1, Ordering::Relaxed);
        let log_token: Arc<str> = module.log_token.as_str().into();
        let cfg = Config {
            max_memory_bytes: inner.cfg.max_memory_bytes,
            apply_filter: inner.apply_filter.clone(),
            schema_filter: inner.schema_filter.clone(),
            write_logs: write_logs(Arc::downgrade(inner), log_token.clone()),
            report_failure: Arc::new(
                |e| tracing::warn!(error = %e, "resolver host callback failed"),
            ),
            on_poison: on_poison(Arc::downgrade(inner), id),
        };
        let wasm = inner.wasm.clone();
        let m = module.clone();
        // Compiling and warming are CPU-bound: keep them off the async workers.
        let state = tokio::task::spawn_blocking(move || -> crate::Result<GenState> {
            let state = GenState {
                id,
                generation: Generation::new(&wasm, &m.wasm, cfg)?,
                module: m,
                log_token,
                maintenance: Mutex::new(None),
                active: AtomicU64::new(0),
                drained: Notify::new(),
            };
            state.with_maintenance(|i| i.warm())?;
            Ok(state)
        })
        .await
        .expect("install task panicked")
        .map_err(|e| match e {
            Error::InvalidModule(_) => EngineError::Terminal(e.to_string()),
            e => EngineError::Host(e),
        })?;
        let state = Arc::new(state);

        let old = {
            let _publish = inner.publish.lock().unwrap();
            if inner.closed.load(Ordering::Acquire) {
                return Ok(());
            }
            inner.current.swap(Some(state))
        };
        inner.fetcher.accept(module.etag.clone()).await;
        match old {
            None => {
                if !inner.notified.swap(true, Ordering::AcqRel) {
                    (inner.cfg.on_ready)();
                }
            }
            // Abandoned, not retired: its calls in flight may never finish.
            Some(old) if old.generation.poisoned() => {}
            Some(old) => self.retire(old),
        }
        Ok(())
    }

    /// Drains old (already unpublished) in the background, then flushes and closes it.
    fn retire(&self, old: Arc<GenState>) {
        let task = self.inner.runtime.spawn(async move {
            old.drain().await;
            let _ = tokio::task::spawn_blocking(move || old.close()).await;
        });
        let mut tasks = self.inner.tasks.lock().unwrap();
        tasks.retain(|t| !t.is_finished());
        tasks.push(task);
    }

    /// Rebuilds generation id from its module after a module call trapped, unless it has been
    /// replaced already. Gives up on a module that fails to rebuild or keeps trapping.
    async fn replace(&self, id: u64) {
        let inner = &self.inner;
        inner.traps.fetch_add(1, Ordering::AcqRel);
        tracing::error!("resolver module trapped; replacing it. Its buffered flag logs are lost");
        let Some(g) = inner.current.load_full() else {
            return;
        };
        if inner.closed.load(Ordering::Acquire) || g.id != id {
            return;
        }
        if inner.replacements.fetch_add(1, Ordering::AcqRel) + 1 > MAX_REPLACEMENTS {
            self.give_up(&g, None);
            return;
        }
        if let Err(e) = self.install(g.module.clone()).await {
            self.give_up(&g, Some(e)); // it fails before serving a call: rebuilding again won't help
        }
    }

    /// Keeps the poisoned generation g (resolves fail fast) until a new module is published, and
    /// reports its traps on their own, since it won't write logs.
    fn give_up(&self, g: &GenState, err: Option<EngineError>) {
        let inner = &self.inner;
        tracing::error!(error = ?err.map(|e| e.to_string()), "resolver module keeps failing; giving up on it until a new module is published");
        let n = inner.traps.swap(0, Ordering::AcqRel);
        if n > 0
            && !inner
                .shipper
                .enqueue(trap_telemetry(n), g.log_token.clone())
        {
            inner.traps.fetch_add(n, Ordering::AcqRel); // the next batch carries them
        }
    }

    /// A lease on the current generation.
    pub fn lease(&self) -> Result<Lease, EngineError> {
        loop {
            let Some(g) = self.inner.current.load_full() else {
                return Err(if self.inner.closed.load(Ordering::Acquire) {
                    EngineError::Closed
                } else {
                    EngineError::NotReady
                });
            };
            // Failure means g is retiring and already replaced: reloading makes progress.
            if g.try_enter() {
                return Ok(Lease { state: g });
            }
        }
    }

    /// Resolves a serialized ResolveFlagsRequest and evaluates each of evals against the result,
    /// on instances from instances. A resolve that needs materializations reads them from store;
    /// without one, the module answers such flags with an error itself. want_response also
    /// returns the serialized ResolveFlagsResponse.
    pub async fn resolve<I: Instances + ?Sized>(
        &self,
        instances: &I,
        request: &[u8],
        evals: &[EvaluateRequest],
        want_response: bool,
        store: Option<&dyn MaterializationStore>,
    ) -> Result<Resolved, EngineError> {
        let lease = self.lease()?;
        let resolved =
            match instances.with(&lease, |i| i.resolve(request, evals, want_response))?? {
                Step::Resolved(r) => r,
                Step::Suspended(mut s) => match store {
                    None => instances
                        .with(&lease, |i| i.resume_without_store(s, evals, want_response))??,
                    Some(store) => match store.read(std::mem::take(&mut s.reads)).await {
                        Ok(records) => instances
                            .with(&lease, |i| i.resume(s, records, evals, want_response))??,
                        Err(e) => {
                            let _ = instances.with(&lease, |i| i.discard(s));
                            return Err(EngineError::Store(e));
                        }
                    },
                },
            };
        drop(lease);
        if let (Some(store), false) = (store, resolved.writes.is_empty()) {
            store
                .write(resolved.writes.clone())
                .await
                .map_err(EngineError::Store)?;
        }
        Ok(resolved)
    }

    /// Forwards a serialized ApplyFlagsRequest to the current module.
    pub fn apply_flags<I: Instances + ?Sized>(
        &self,
        instances: &I,
        request: &[u8],
    ) -> Result<(), EngineError> {
        let lease = self.lease()?;
        Ok(instances.with(&lease, |i| i.apply_flags(request))??)
    }

    /// Renders the current module's telemetry: Prometheus text, or OpenMetrics. None before the
    /// first module and for modules without metrics.
    pub fn metrics(&self, open_metrics: bool) -> Result<Option<String>, EngineError> {
        let lease = match self.lease() {
            Ok(l) => l,
            Err(EngineError::NotReady) => return Ok(None),
            Err(e) => return Err(e),
        };
        Ok(lease.state.with_maintenance(|i| i.metrics(open_metrics))?)
    }

    /// Asks the current module to emit its buffered logs to the shipper.
    pub async fn flush(&self) {
        let Ok(lease) = self.lease() else { return };
        let res =
            tokio::task::spawn_blocking(move || lease.state.with_maintenance(|i| i.flush_logs()))
                .await;
        if let Ok(Err(e)) = res {
            tracing::warn!(error = %e, "flushing flag logs failed");
        }
    }

    /// Flag-log delivery so far.
    pub fn log_delivery(&self) -> LogDelivery {
        let s = &self.inner.shipper;
        LogDelivery {
            delivered: s.delivered(),
            failed: s.failed(),
            dropped: s.dropped(),
        }
    }

    /// Stops polling, retires the current module (flushing its logs) and waits for the log queue
    /// to drain, all within timeout. Retiring waits for resolves in flight, which may be in a slow
    /// store read. New calls fail with [`EngineError::Closed`].
    pub async fn close(&self, timeout: Duration) -> Result<(), EngineError> {
        let inner = &self.inner;
        if inner.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let deadline = Instant::now() + timeout;
        inner.shutdown.send_replace(true);
        let old = {
            let _publish = inner.publish.lock().unwrap();
            inner.current.swap(None)
        };
        if let Some(old) = old.filter(|g| !g.generation.poisoned()) {
            self.retire(old);
        }
        let tasks = std::mem::take(&mut *inner.tasks.lock().unwrap());
        let joined = tokio::time::timeout_at(deadline, async {
            for t in tasks {
                let _ = t.await;
            }
        })
        .await
        .is_ok();
        let remaining = deadline.saturating_duration_since(Instant::now());
        if joined && inner.shipper.close(remaining).await {
            Ok(())
        } else {
            Err(EngineError::CloseTimeout)
        }
    }
}

/// The generation's write_logs: adds unreported traps and queues the batch.
fn write_logs(engine: Weak<Inner>, token: Arc<str>) -> Arc<dyn Fn(Vec<u8>) + Send + Sync> {
    Arc::new(move |mut batch| {
        let Some(e) = engine.upgrade() else { return };
        e.replacements.store(0, Ordering::Relaxed); // the module works well enough to write logs
        let n = e.traps.swap(0, Ordering::AcqRel);
        if n > 0 {
            // Protobuf concatenation merges it into the batch's telemetry.
            batch.extend(trap_telemetry(n));
        }
        if !e.shipper.enqueue(batch, token.clone()) {
            e.traps.fetch_add(n, Ordering::AcqRel);
            tracing::warn!("flag log batch dropped: the queue is full or the shipper closed");
        }
    })
}

fn on_poison(engine: Weak<Inner>, id: u64) -> Arc<dyn Fn() + Send + Sync> {
    Arc::new(move || {
        if let Some(inner) = engine.upgrade() {
            let runtime = inner.runtime.clone();
            let e = Engine { inner };
            runtime.spawn(async move { e.replace(id).await });
        }
    })
}

/// A WriteFlagLogsRequest reporting n module traps.
fn trap_telemetry(n: u64) -> Vec<u8> {
    WriteFlagLogsRequest {
        telemetry: vec![ResolverTelemetry {
            module_traps: Some(Counter {
                points: vec![counter::Point {
                    delta: n,
                    labels: vec![ModuleTrapCause::Trap as i32],
                }],
            }),
            ..Default::default()
        }],
        ..Default::default()
    }
    .encode_to_vec()
}
