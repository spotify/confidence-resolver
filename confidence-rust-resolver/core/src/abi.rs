//! Validates a module against the host ABI before it is instantiated.

use wasmtime::{ExternType, FuncType, Module, ValType};

use crate::{Error, Result};

#[derive(Clone, Copy, PartialEq, Debug)]
enum T {
    I32,
    I64,
}

type Sig = (&'static [T], &'static [T]);

const I32: T = T::I32;
const I64: T = T::I64;

/// Imports a module may declare besides host.memory. A module need not use all of them.
const KNOWN_IMPORTS: &[(&str, &str, Sig)] = &[
    ("env", "write_logs", (&[I64], &[])),
    ("env", "current_time", (&[], &[I64])),
    ("env", "random_seed", (&[], &[I64])),
    ("apply_filter", "seen", (&[I64], &[I32])),
    ("schema_filter", "seen", (&[I64], &[I32])),
];

const REQUIRED_EXPORTS: &[(&str, Sig)] = &[
    ("alloc", (&[I32], &[I32])),
    ("free", (&[I32], &[])),
    ("resolve_process_start", (&[I64], &[I64])),
    ("resolve_process_resume", (&[I32, I64], &[I64])),
    ("resolve_process_discard", (&[I32], &[])),
    ("apply_flags", (&[I64], &[I32])),
    ("flush_logs", (&[], &[])),
    ("ack_logs", (&[I64], &[])),
    ("destroy_instance", (&[], &[])),
    ("evaluate", (&[I64, I64], &[I64])),
];

const ALLOCATED_BYTES: Sig = (&[], &[I32]);
const METRICS_SNAPSHOT: Sig = (&[I32], &[I64]);
const OBSERVE_LATENCY: Sig = (&[I32, I64], &[]);
const UNPACK_BITSETS: Sig = (&[], &[]);

/// The optional exports a module provides. A present export with the wrong signature is rejected.
#[derive(Clone, Copy, Debug, Default)]
pub struct Optional {
    pub allocated_bytes: bool,
    pub metrics_snapshot: bool,
    pub observe_client_resolve_latency: bool,
    pub unpack_bitsets: bool,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct ModuleInfo {
    /// Declared limits of the host.memory import, in 64 KiB pages.
    pub min_pages: u64,
    pub max_pages: u64,
    pub optional: Optional,
}

pub(crate) fn validate(module: &Module) -> Result<ModuleInfo> {
    let invalid = |msg: String| Error::InvalidModule(msg);
    let mut memory = None;
    for imp in module.imports() {
        let (m, n) = (imp.module(), imp.name());
        match imp.ty() {
            ExternType::Memory(ty) => {
                if (m, n) != ("host", "memory") {
                    return Err(invalid(format!(
                        "memory must be imported as host.memory, got {m}.{n}"
                    )));
                }
                if memory.is_some() {
                    return Err(invalid("more than one imported memory".into()));
                }
                if !ty.is_shared() {
                    return Err(invalid(
                        "host.memory must be shared (threaded module variant)".into(),
                    ));
                }
                let max = ty
                    .maximum()
                    .ok_or_else(|| invalid("host.memory must declare a maximum".into()))?;
                memory = Some((ty.minimum(), max));
            }
            ExternType::Func(ty) => {
                let want = KNOWN_IMPORTS
                    .iter()
                    .find(|(km, kn, _)| (*km, *kn) == (m, n))
                    .ok_or_else(|| invalid(format!("unknown import {m}.{n}")))?;
                check(&ty, want.2).map_err(|e| invalid(format!("import {m}.{n}: {e}")))?;
            }
            _ => return Err(invalid(format!("unsupported import {m}.{n}"))),
        }
    }
    let (min_pages, max_pages) =
        memory.ok_or_else(|| invalid("missing host.memory import".into()))?;

    for (name, sig) in REQUIRED_EXPORTS {
        match module.get_export(name) {
            Some(ExternType::Func(ty)) => {
                check(&ty, *sig).map_err(|e| invalid(format!("export {name}: {e}")))?
            }
            _ => return Err(invalid(format!("missing export {name}"))),
        }
    }
    let optional = |name: &str, sig: Sig| -> Result<bool> {
        match module.get_export(name) {
            None => Ok(false),
            Some(ExternType::Func(ty)) => check(&ty, sig)
                .map(|_| true)
                .map_err(|e| invalid(format!("export {name}: {e}"))),
            Some(_) => Err(invalid(format!("export {name} is not a function"))),
        }
    };
    Ok(ModuleInfo {
        min_pages,
        max_pages,
        optional: Optional {
            allocated_bytes: optional("allocated_bytes", ALLOCATED_BYTES)?,
            metrics_snapshot: optional("metrics_snapshot", METRICS_SNAPSHOT)?,
            observe_client_resolve_latency: optional(
                "observe_client_resolve_latency",
                OBSERVE_LATENCY,
            )?,
            unpack_bitsets: optional("unpack_bitsets", UNPACK_BITSETS)?,
        },
    })
}

fn check(ty: &FuncType, (params, results): Sig) -> std::result::Result<(), String> {
    let conv = |v: ValType| match v {
        ValType::I32 => Some(T::I32),
        ValType::I64 => Some(T::I64),
        _ => None,
    };
    let got_p: Vec<_> = ty.params().map(conv).collect();
    let got_r: Vec<_> = ty.results().map(conv).collect();
    let want_p: Vec<_> = params.iter().copied().map(Some).collect();
    let want_r: Vec<_> = results.iter().copied().map(Some).collect();
    if got_p != want_p || got_r != want_r {
        return Err(format!(
            "signature {got_p:?} -> {got_r:?}, want {params:?} -> {results:?}"
        ));
    }
    Ok(())
}
