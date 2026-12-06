//! The module's dedup imports, apply_filter.seen and schema_filter.seen. Each instance links to
//! filter instances of its own, in its own store.

use wasmtime::{Engine, Extern, ExternType, MemoryType, Module, SharedMemory};

use crate::{Error, Result};

/// state-to-wasm's threaded dedupe filter. It exports seen(i64) -> i32 and imports a shared
/// env.memory.
const DEDUPE_FILTER_WASM: &[u8] = include_bytes!("../assets/dedupe-filter-threaded.wasm");

/// Answers one of the module's dedup imports.
#[derive(Clone)]
pub enum Filter {
    /// Every key is new: no dedup.
    NeverSeen,
    /// Every key is seen, suppressing everything the filter gates.
    AlwaysSeen,
    /// Remembers keys in a shared memory that outlives generations.
    Dedupe(DedupeFilter),
    /// Traps on every call. For tests of module calls that fail.
    #[doc(hidden)]
    Trap,
}

/// A fixed-size filter memory. Pass the same one to every generation to keep dedup history across
/// module swaps. It must belong to the generations' engine.
#[derive(Clone)]
pub struct DedupeFilter {
    module: Module,
    memory: SharedMemory,
}

impl DedupeFilter {
    pub fn new(engine: &Engine, pages: u32) -> Result<Self> {
        let module = Module::new(engine, DEDUPE_FILTER_WASM)
            .map_err(|e| Error::InvalidModule(format!("{e:#}")))?;
        let memory = SharedMemory::new(engine, MemoryType::shared(pages, pages))
            .map_err(Error::Instantiate)?;
        Ok(Self { module, memory })
    }
}

/// A filter compiled for one generation's engine.
#[derive(Clone)]
pub(crate) struct LinkedFilter {
    pub module: Module,
    pub memory: Option<SharedMemory>,
}

impl LinkedFilter {
    pub fn new(engine: &Engine, f: &Filter) -> Result<Self> {
        let compile = |wasm: &[u8]| {
            Module::new(engine, wasm).map_err(|e| Error::InvalidModule(format!("filter: {e:#}")))
        };
        Ok(match f {
            Filter::NeverSeen => Self {
                module: compile(&const_seen_module(0))?,
                memory: None,
            },
            Filter::AlwaysSeen => Self {
                module: compile(&const_seen_module(1))?,
                memory: None,
            },
            Filter::Trap => Self {
                module: compile(&seen_module(&[0x00]))?, // unreachable
                memory: None,
            },
            Filter::Dedupe(d) => {
                if !Engine::same(d.module.engine(), engine) {
                    return Err(Error::InvalidModule(
                        "dedupe filter belongs to another engine".into(),
                    ));
                }
                Self {
                    module: d.module.clone(),
                    memory: Some(d.memory.clone()),
                }
            }
        })
    }

    /// The filter's imports: a memory import is answered by the filter memory.
    pub fn imports(&self) -> Result<Vec<Extern>> {
        self.module
            .imports()
            .map(|imp| match (imp.ty(), &self.memory) {
                (ExternType::Memory(_), Some(m)) => Ok(Extern::SharedMemory(m.clone())),
                _ => Err(Error::InvalidModule(format!(
                    "filter import {}.{}",
                    imp.module(),
                    imp.name()
                ))),
            })
            .collect()
    }
}

/// A module exporting seen(i64) -> i32 that returns v.
fn const_seen_module(v: u8) -> Vec<u8> {
    seen_module(&[0x41, v]) // i32.const v
}

/// A module exporting seen(i64) -> i32 with the given body instructions.
fn seen_module(body: &[u8]) -> Vec<u8> {
    fn section(mut b: Vec<u8>, id: u8, body: &[u8]) -> Vec<u8> {
        b.push(id);
        b.push(body.len() as u8);
        b.extend_from_slice(body);
        b
    }
    let mut b = vec![0, b'a', b's', b'm', 1, 0, 0, 0];
    b = section(b, 1, &[1, 0x60, 1, 0x7e, 1, 0x7f]); // type (i64) -> i32
    b = section(b, 3, &[1, 0]); // one function of type 0
    b = section(b, 7, &[1, 4, b's', b'e', b'e', b'n', 0x00, 0]); // export "seen"
    let code = [&[0], body, &[0x0b]].concat(); // no locals, body, end
    section(b, 10, &[&[1, code.len() as u8][..], &code].concat())
}
