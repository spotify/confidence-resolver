"""Compiles and validates single-threaded (OPENFEATURE_ST_1) flag modules.

The embedding contract is state-to-wasm's MEMORY.md. Go's ``module.go`` validates the threaded
variant; this host runs the single-threaded one, which defines and exports its own memory.
"""

from __future__ import annotations

from dataclasses import dataclass

import wasmtime

# One process-wide engine, default settings: no threads, no shared memory.
ENGINE = wasmtime.Engine(wasmtime.Config())

PAGE_SIZE = 64 << 10

_Sig = tuple[tuple[str, ...], tuple[str, ...]]

# Imports a module may declare. A module need not use all of them.
KNOWN_IMPORTS: dict[tuple[str, str], _Sig] = {
    ("env", "write_logs"): (("i64",), ()),
    ("env", "current_time"): ((), ("i64",)),
    ("env", "random_seed"): ((), ("i64",)),
    ("apply_filter", "seen"): (("i64",), ("i32",)),
    ("schema_filter", "seen"): (("i64",), ("i32",)),
}

REQUIRED_EXPORTS: dict[str, _Sig] = {
    "alloc": (("i32",), ("i32",)),
    "free": (("i32",), ()),
    "resolve_process_start": (("i64",), ("i64",)),
    "resolve_process_resume": (("i32", "i64"), ("i64",)),
    "resolve_process_discard": (("i32",), ()),
    "evaluate": (("i64", "i64"), ("i64",)),
    "apply_flags": (("i64",), ("i32",)),
    "track": (("i64",), ("i32",)),
    "flush_logs": ((), ()),
    "ack_logs": (("i64",), ()),
}

# Used when present. A present export with the wrong signature is rejected.
OPTIONAL_EXPORTS: dict[str, _Sig] = {
    "allocated_bytes": ((), ("i32",)),
    "metrics_snapshot": (("i32",), ("i64",)),
    "observe_client_resolve_latency": (("i32", "i64"), ()),
    "unpack_bitsets": ((), ()),
}

_MT_MESSAGE = (
    "threaded (OPENFEATURE_MT_1) module: this host runs only the single-threaded "
    "OPENFEATURE_ST_1 variant"
)


class InvalidModuleError(Exception):
    """A module this host cannot run. Terminal: retrying the same bytes won't help."""


@dataclass(frozen=True)
class Module:
    """A validated, compiled flag module. It holds no memory or instances."""

    compiled: wasmtime.Module
    min_pages: int  # declared minimum of the exported memory
    optional: frozenset[str]  # optional exports the module provides


def compile_module(wasm: bytes) -> Module:
    """Compiles and validates ``wasm``. Failures raise InvalidModuleError."""
    try:
        compiled = wasmtime.Module(ENGINE, wasm)
    except wasmtime.WasmtimeError as e:
        raise InvalidModuleError(f"invalid resolver module: {e}") from None
    try:
        return _validate(compiled)
    except InvalidModuleError as e:
        raise InvalidModuleError(f"invalid resolver module: {e}") from None


def _validate(c: wasmtime.Module) -> Module:
    imports = [(i.module, i.name or "", i.type) for i in c.imports]
    exports = {e.name: e.type for e in c.exports}
    # Treating a threaded module as single-threaded is unsafe (MEMORY.md), so name it clearly.
    if "destroy_instance" in exports or any(
        (mod, name) == ("host", "memory") for mod, name, _ in imports
    ):
        raise InvalidModuleError(_MT_MESSAGE)

    for mod, name, ty in imports:
        if isinstance(ty, wasmtime.MemoryType):
            raise InvalidModuleError(f"must not import memory ({mod}.{name})")
        want = KNOWN_IMPORTS.get((mod, name))
        if want is None:
            raise InvalidModuleError(f"unknown import {mod}.{name}")
        _check_sig(f"import {mod}.{name}", ty, want)

    mem = exports.get("memory")
    if not isinstance(mem, wasmtime.MemoryType):
        raise InvalidModuleError("missing export memory")
    if mem.is_shared:
        raise InvalidModuleError(_MT_MESSAGE)
    if mem.is_64:
        raise InvalidModuleError("memory must be 32-bit")

    for name, want in REQUIRED_EXPORTS.items():
        if name not in exports:
            raise InvalidModuleError(f"missing export {name}")
        _check_sig(f"export {name}", exports[name], want)
    optional = set()
    for name, want in OPTIONAL_EXPORTS.items():
        if name in exports:
            _check_sig(f"export {name}", exports[name], want)
            optional.add(name)
    return Module(c, mem.limits.min, frozenset(optional))


def _check_sig(what: str, ty: object, want: _Sig) -> None:
    if not isinstance(ty, wasmtime.FuncType):
        raise InvalidModuleError(f"{what} is not a function")
    got = (tuple(str(p) for p in ty.params), tuple(str(r) for r in ty.results))
    if got != want:
        raise InvalidModuleError(f"{what}: signature {_fmt(got)}, want {_fmt(want)}")


def _fmt(sig: _Sig) -> str:
    return f"({', '.join(sig[0])}) -> ({', '.join(sig[1])})"
