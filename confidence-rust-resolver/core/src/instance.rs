use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use prost::Message;
use wasmtime::{Caller, Extern, Func, Store, TypedFunc, WasmParams, WasmResults};

use crate::envelope::{self, Envelope};
use crate::filter::LinkedFilter;
use crate::generation::Inner;
use crate::memory;
use crate::pb::confidence::flags::wasm::v1::materialization::Record;
use crate::pb::confidence::flags::wasm::v1::resolve_process_response::error::Code;
use crate::pb::confidence::flags::wasm::v1::{
    EvaluateRequest, Materialization, ResolutionDetails, WriteLogsPayload,
};
use crate::{Error, Result};

/// One module instance: a wasmtime store linked to its generation's shared memory and its own
/// filter instances. It is `Send` but not `Sync`: use it from one thread at a time.
///
/// Calls never take a deadline or cancellation: a module call that is interrupted would leave the
/// shared state inconsistent. A call that fails poisons the generation.
pub struct Instance {
    store: Store<State>,
    f: Exports,
}

struct State {
    generation: Arc<Inner>,
}

struct Exports {
    alloc: TypedFunc<i32, i32>,
    free: TypedFunc<i32, ()>,
    start: TypedFunc<i64, i64>,
    resume: TypedFunc<(i32, i64), i64>,
    discard: TypedFunc<i32, ()>,
    apply: TypedFunc<i64, i32>,
    flush: TypedFunc<(), ()>,
    destroy: TypedFunc<(), ()>,
    evaluate: TypedFunc<(i64, i64), i64>,
    metrics_snapshot: Option<TypedFunc<i32, i64>>,
    observe_latency: Option<TypedFunc<(i32, i64), ()>>,
    unpack_bitsets: Option<TypedFunc<(), ()>>,
}

/// One step of a resolve.
pub enum Step {
    Resolved(Resolved),
    /// The module needs materializations: read `reads` from the store, then
    /// [`Instance::resume`] or [`Instance::discard`] it.
    Suspended(Suspension),
}

/// A completed resolve.
#[derive(Debug)]
pub struct Resolved {
    /// One per evaluate request, in order.
    pub details: Vec<ResolutionDetails>,
    /// The serialized ResolveFlagsResponse, when requested.
    pub response: Option<Vec<u8>>,
    /// Materializations to write to the store.
    pub writes: Vec<Record>,
}

/// A suspended resolve. It holds state in the module's shared memory until it is resumed or
/// discarded, on any instance of the same generation, exactly once.
#[must_use = "a suspension must be resumed or discarded"]
#[derive(Debug)]
pub struct Suspension {
    pub process_id: u32,
    pub reads: Vec<Record>,
}

/// apply_flags' status for a client secret that matches no client.
const APPLY_UNKNOWN_CLIENT: i32 = 4;

impl Instance {
    pub(crate) fn new(generation: Arc<Inner>) -> Result<Self> {
        let g = generation.clone();
        let mut store = Store::new(&g.engine, State { generation });
        let mut imports = Vec::new();
        for imp in g.module.imports() {
            imports.push(match (imp.module(), imp.name()) {
                ("host", "memory") => Extern::SharedMemory(g.memory.clone()),
                ("env", "write_logs") => Func::wrap(&mut store, write_logs).into(),
                ("env", "current_time") => Func::wrap(&mut store, current_time).into(),
                ("env", "random_seed") => Func::wrap(&mut store, random_seed).into(),
                ("apply_filter", "seen") => filter_seen(&mut store, &g.apply_filter)?.into(),
                ("schema_filter", "seen") => filter_seen(&mut store, &g.schema_filter)?.into(),
                (m, n) => return Err(Error::InvalidModule(format!("unknown import {m}.{n}"))),
            });
        }
        let inst =
            wasmtime::Instance::new(&mut store, &g.module, &imports).map_err(Error::Instantiate)?;
        let opt = g.info.optional;
        macro_rules! typed {
            ($name:literal) => {
                inst.get_typed_func(&mut store, $name)
                    .map_err(Error::Instantiate)?
            };
        }
        let f = Exports {
            alloc: typed!("alloc"),
            free: typed!("free"),
            start: typed!("resolve_process_start"),
            resume: typed!("resolve_process_resume"),
            discard: typed!("resolve_process_discard"),
            apply: typed!("apply_flags"),
            flush: typed!("flush_logs"),
            destroy: typed!("destroy_instance"),
            evaluate: typed!("evaluate"),
            metrics_snapshot: if opt.metrics_snapshot {
                Some(typed!("metrics_snapshot"))
            } else {
                None
            },
            observe_latency: if opt.observe_client_resolve_latency {
                Some(typed!("observe_client_resolve_latency"))
            } else {
                None
            },
            unpack_bitsets: if opt.unpack_bitsets {
                Some(typed!("unpack_bitsets"))
            } else {
                None
            },
        };
        Ok(Self { store, f })
    }

    fn generation(&self) -> &Inner {
        &self.store.data().generation
    }

    fn check(&self) -> Result<()> {
        if self.generation().poisoned() {
            return Err(Error::Poisoned);
        }
        Ok(())
    }

    /// Calls f. A failure is a trap (or a host-function error), which poisons the generation.
    fn call<P: WasmParams, R: WasmResults>(&mut self, f: TypedFunc<P, R>, args: P) -> Result<R> {
        f.call(&mut self.store, args).map_err(|e| {
            let g = self.generation();
            if g.poison() {
                (g.report_failure)(format!("module call trapped, generation poisoned: {e:#}"));
            }
            Error::Trap(e)
        })
    }

    /// Calls f and returns its single slice result, failing on a null slice.
    fn call_slice<P: WasmParams>(&mut self, f: TypedFunc<P, i64>, args: P) -> Result<i64> {
        match self.call(f, args)? {
            0 => Err(Error::NullSlice),
            s => Ok(s),
        }
    }

    /// Copies b into a fresh module allocation and returns it as a slice argument.
    fn write(&mut self, b: &[u8]) -> Result<i64> {
        let ptr = self.call(self.f.alloc.clone(), b.len() as i32)? as u32;
        if ptr == 0 && !b.is_empty() {
            return Err(Error::Alloc(b.len()));
        }
        memory::write(&self.generation().memory, ptr, b)?;
        Ok(memory::pack(ptr, b.len()))
    }

    fn read(&self, slice: i64) -> Result<Vec<u8>> {
        memory::read(&self.generation().memory, slice)
    }

    fn free_slice(&mut self, slice: i64) {
        let _ = self.call(self.f.free.clone(), memory::unpack(slice).0 as i32);
    }

    /// Starts a resolve of a serialized ResolveFlagsRequest and evaluates each of evals against
    /// the result. want_response also returns the serialized ResolveFlagsResponse.
    pub fn resolve(
        &mut self,
        request: &[u8],
        evals: &[EvaluateRequest],
        want_response: bool,
    ) -> Result<Step> {
        self.check()?;
        let started = Instant::now();
        let arg = self.write(request)?;
        let env = self.call_slice(self.f.start.clone(), arg)?;
        self.finish(env, evals, want_response, started)
    }

    /// Resumes a suspended resolve with the records read from the store. The suspension is
    /// consumed whatever the outcome: on failure before the module took it, it is discarded.
    pub fn resume(
        &mut self,
        s: Suspension,
        records: Vec<Record>,
        evals: &[EvaluateRequest],
        want_response: bool,
    ) -> Result<Resolved> {
        self.check()?;
        let started = Instant::now();
        let arg = match self.write(&Materialization { records }.encode_to_vec()) {
            Ok(arg) => arg,
            Err(e) => {
                self.discard(s);
                return Err(e);
            }
        };
        let env = self.call_slice(self.f.resume.clone(), (s.process_id as i32, arg))?;
        match self.finish(env, evals, want_response, started)? {
            Step::Resolved(r) => Ok(r),
            Step::Suspended(again) => {
                self.discard(again);
                Err(Error::SuspendedAfterResume)
            }
        }
    }

    /// Resumes a suspended resolve when no materialization store is configured: the module is told
    /// it has no materialization support (a null slice) and decides the outcome itself.
    pub fn resume_without_store(
        &mut self,
        s: Suspension,
        evals: &[EvaluateRequest],
        want_response: bool,
    ) -> Result<Resolved> {
        self.check()?;
        let started = Instant::now();
        let env = self.call_slice(self.f.resume.clone(), (s.process_id as i32, 0))?;
        match self.finish(env, evals, want_response, started)? {
            Step::Resolved(r) => Ok(r),
            Step::Suspended(again) => {
                self.discard(again);
                Err(Error::SuspendedAfterResume)
            }
        }
    }

    /// Discards a suspended resolve, freeing its state in the module.
    pub fn discard(&mut self, s: Suspension) {
        if !self.generation().poisoned() {
            let _ = self.call(self.f.discard.clone(), s.process_id as i32);
        }
    }

    /// Decodes the process envelope at env, evaluates against it if resolved, and frees it.
    fn finish(
        &mut self,
        env: i64,
        evals: &[EvaluateRequest],
        want_response: bool,
        started: Instant,
    ) -> Result<Step> {
        let out = self.finish_inner(env, evals, want_response, started);
        self.free_slice(env);
        out
    }

    fn finish_inner(
        &mut self,
        env: i64,
        evals: &[EvaluateRequest],
        want_response: bool,
        started: Instant,
    ) -> Result<Step> {
        let (response, writes, client_index) = match envelope::decode(&self.read(env)?)? {
            Envelope::Error(e) => {
                return Err(Error::Rejected {
                    code: e.code(),
                    message: e.message,
                });
            }
            Envelope::Suspended { process_id, reads } => {
                return Ok(Step::Suspended(Suspension { process_id, reads }));
            }
            Envelope::Resolved {
                response,
                writes,
                client_index,
            } => (response, writes, client_index),
        };
        if let Some(f) = self.f.observe_latency.clone() {
            let micros = started.elapsed().as_micros() as i64;
            let _ = self.call(f, (client_index as i32, micros));
        }
        let mut details = Vec::with_capacity(evals.len());
        for ev in evals {
            let arg = self.write(&ev.encode_to_vec())?;
            let out = self.call_slice(self.f.evaluate.clone(), (env, arg))?;
            let decoded = self
                .read(out)
                .and_then(|b| Ok(ResolutionDetails::decode(b.as_slice())?));
            self.free_slice(out);
            details.push(decoded?);
        }
        Ok(Step::Resolved(Resolved {
            details,
            response: want_response.then_some(response),
            writes,
        }))
    }

    /// Forwards a serialized ApplyFlagsRequest.
    pub fn apply_flags(&mut self, request: &[u8]) -> Result<()> {
        self.check()?;
        let arg = self.write(request)?;
        match self.call(self.f.apply.clone(), arg)? {
            0 => Ok(()),
            APPLY_UNKNOWN_CLIENT => Err(Error::Rejected {
                code: Code::Unauthenticated,
                message: "client secret matches no client".into(),
            }),
            status => Err(Error::Apply(status)),
        }
    }

    /// Asks the module to emit buffered logs through the generation's write_logs. Logs live in
    /// shared memory: one flush on any instance flushes the whole generation.
    pub fn flush_logs(&mut self) -> Result<()> {
        self.check()?;
        self.call(self.f.flush.clone(), ())
    }

    /// Unpacks every segment bitset up front, if the module supports it, so the first resolves
    /// don't pay for it. Bitsets live in shared memory: one instance warms the generation.
    pub fn warm(&mut self) -> Result<()> {
        self.check()?;
        match self.f.unpack_bitsets.clone() {
            Some(f) => self.call(f, ()),
            None => Ok(()),
        }
    }

    /// Renders the module's cumulative telemetry as Prometheus text, or OpenMetrics. None for
    /// modules without metrics_snapshot.
    pub fn metrics(&mut self, open_metrics: bool) -> Result<Option<String>> {
        self.check()?;
        let Some(f) = self.f.metrics_snapshot.clone() else {
            return Ok(None);
        };
        let slice = self.call_slice(f, open_metrics as i32)?;
        let text = self.read(slice);
        self.free_slice(slice);
        Ok(Some(String::from_utf8_lossy(&text?).into_owned()))
    }

    /// Releases the instance's module-side state. Skipped on a poisoned generation.
    pub fn destroy(mut self) -> Result<()> {
        self.check()?;
        self.call(self.f.destroy.clone(), ())
    }
}

/// env.write_logs: copy the payload's parts into one owned buffer, hand it off, then ack on the
/// calling instance.
fn write_logs(mut caller: Caller<'_, State>, payload: i64) {
    let g = caller.data().generation.clone();
    let buf = (|| -> std::result::Result<Vec<u8>, String> {
        let env =
            memory::read(&g.memory, payload).map_err(|e| format!("write_logs payload: {e}"))?;
        let parts = WriteLogsPayload::decode(env.as_slice())
            .map_err(|e| format!("write_logs payload: {e}"))?
            .parts;
        let mut buf = Vec::with_capacity(parts.iter().map(|p| (p >> 32) as usize).sum());
        for p in parts {
            buf.extend(
                memory::read(&g.memory, p as i64).map_err(|e| format!("write_logs part: {e}"))?,
            );
        }
        Ok(buf)
    })();
    match buf {
        Ok(buf) => {
            if catch_unwind(AssertUnwindSafe(|| (g.write_logs)(buf))).is_err() {
                (g.report_failure)("write_logs panicked".into());
            }
        }
        Err(e) => (g.report_failure)(e),
    }
    let ack = caller
        .get_export("ack_logs")
        .and_then(Extern::into_func)
        .ok_or_else(|| wasmtime::Error::msg("missing ack_logs"))
        .and_then(|f| f.typed::<i64, ()>(&caller))
        .and_then(|f| f.call(&mut caller, payload));
    if let Err(e) = ack {
        if g.poison() {
            (g.report_failure)(format!("ack_logs failed, generation poisoned: {e:#}"));
        }
    }
}

fn current_time() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

fn random_seed() -> i64 {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).expect("system randomness");
    i64::from_le_bytes(b)
}

/// Instantiates a filter in the store and returns its seen export.
fn filter_seen(store: &mut Store<State>, f: &LinkedFilter) -> Result<Func> {
    let inst = wasmtime::Instance::new(&mut *store, &f.module, &f.imports()?)
        .map_err(Error::Instantiate)?;
    inst.get_func(&mut *store, "seen")
        .ok_or_else(|| Error::InvalidModule("filter has no seen export".into()))
}
