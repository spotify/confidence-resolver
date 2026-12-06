use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use wasmtime::{Engine, MemoryType, Module, SharedMemory};

use crate::abi::{self, ModuleInfo};
use crate::filter::{Filter, LinkedFilter};
use crate::{Error, Instance, Optional, Result};

/// Default cap on a generation's shared memory.
pub const DEFAULT_MAX_MEMORY_BYTES: u64 = 64 << 20;

const PAGE_SIZE: u64 = 64 << 10;

/// Creates an engine for resolver modules: threads (shared memory, atomics) enabled. Use one engine
/// for the life of the process: a dedupe filter's memory can only be shared within one engine.
pub fn new_engine() -> Result<Engine> {
    let mut cfg = wasmtime::Config::new();
    cfg.wasm_threads(true).shared_memory(true);
    Engine::new(&cfg).map_err(Error::Instantiate)
}

/// Configures a [`Generation`].
#[derive(Clone)]
pub struct Config {
    /// Caps the shared memory; never above the module's declared max.
    pub max_memory_bytes: u64,
    pub apply_filter: Filter,
    pub schema_filter: Filter,
    /// Receives each serialized WriteFlagLogsRequest. It runs inside a module call: it must not
    /// block or call back into the module.
    pub write_logs: Arc<dyn Fn(Vec<u8>) + Send + Sync>,
    /// Receives errors raised inside host callbacks.
    pub report_failure: Arc<dyn Fn(String) + Send + Sync>,
    /// Called once, when the first module call fails and poisons the generation. It runs inside a
    /// module call: it must not block.
    pub on_poison: Arc<dyn Fn() + Send + Sync>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            max_memory_bytes: DEFAULT_MAX_MEMORY_BYTES,
            apply_filter: Filter::NeverSeen,
            schema_filter: Filter::NeverSeen,
            write_logs: Arc::new(|_| {}),
            report_failure: Arc::new(|_| {}),
            on_poison: Arc::new(|| {}),
        }
    }
}

/// One compiled module version and its shared memory. Cheap to clone; instances created from it
/// keep it alive.
#[derive(Clone)]
pub struct Generation {
    pub(crate) inner: Arc<Inner>,
}

pub(crate) struct Inner {
    pub engine: Engine,
    pub module: Module,
    pub info: ModuleInfo,
    pub memory: SharedMemory,
    pub apply_filter: LinkedFilter,
    pub schema_filter: LinkedFilter,
    pub write_logs: Arc<dyn Fn(Vec<u8>) + Send + Sync>,
    pub report_failure: Arc<dyn Fn(String) + Send + Sync>,
    pub on_poison: Arc<dyn Fn() + Send + Sync>,
    poisoned: AtomicBool,
}

impl Generation {
    /// Validates and compiles wasm, and creates its shared memory.
    pub fn new(engine: &Engine, wasm: &[u8], cfg: Config) -> Result<Self> {
        let module =
            Module::new(engine, wasm).map_err(|e| Error::InvalidModule(format!("{e:#}")))?;
        let info = abi::validate(&module)?;
        let max_pages = info.max_pages.min(cfg.max_memory_bytes / PAGE_SIZE);
        if max_pages < info.min_pages {
            return Err(Error::InvalidModule(format!(
                "memory cap of {} bytes is below the module's minimum of {} pages",
                cfg.max_memory_bytes, info.min_pages
            )));
        }
        let memory = SharedMemory::new(
            engine,
            MemoryType::shared(info.min_pages as u32, max_pages as u32),
        )
        .map_err(Error::Instantiate)?;
        Ok(Self {
            inner: Arc::new(Inner {
                engine: engine.clone(),
                apply_filter: LinkedFilter::new(engine, &cfg.apply_filter)?,
                schema_filter: LinkedFilter::new(engine, &cfg.schema_filter)?,
                module,
                info,
                memory,
                write_logs: cfg.write_logs,
                report_failure: cfg.report_failure,
                on_poison: cfg.on_poison,
                poisoned: AtomicBool::new(false),
            }),
        })
    }

    /// Creates an instance sharing this generation's memory.
    pub fn instance(&self) -> Result<Instance> {
        if self.poisoned() {
            return Err(Error::Poisoned);
        }
        Instance::new(self.inner.clone())
    }

    /// The optional exports the module provides.
    pub fn optional(&self) -> Optional {
        self.inner.info.optional
    }

    /// Whether a module call has trapped. A poisoned generation's shared state may be
    /// inconsistent: calls fail with [`Error::Poisoned`], and it should be abandoned without
    /// calling into it.
    pub fn poisoned(&self) -> bool {
        self.inner.poisoned()
    }

    /// The shared memory's current size in bytes.
    pub fn memory_size(&self) -> usize {
        self.inner.memory.data_size()
    }
}

impl Inner {
    pub fn poisoned(&self) -> bool {
        self.poisoned.load(Ordering::Acquire)
    }

    /// Marks the generation poisoned; returns whether this call did.
    pub fn poison(&self) -> bool {
        let first = !self.poisoned.swap(true, Ordering::AcqRel);
        if first {
            (self.on_poison)();
        }
        first
    }
}
