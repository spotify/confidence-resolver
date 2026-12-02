"""Dedup filters answering a module's ``apply_filter.seen`` / ``schema_filter.seen`` imports.

Each filter is instantiated in the flag module's own Store and linked wasm to wasm. Go shares
the filter memory across generations; an ordinary wasmtime Memory belongs to one Store, and each
generation has its own Store, so dedup history is carried over by copying the filter memory
(``copy_filter_memory``) when a new generation is published.
"""

from __future__ import annotations

import ctypes
import functools
from dataclasses import dataclass
from importlib import resources

import wasmtime

from .module import ENGINE

APPLY_DEDUPE_PAGES = 8
SCHEMA_DEDUPE_PAGES = 2


@dataclass(frozen=True)
class Filter:
    """A filter module. ``pages > 0`` means it imports an ``env.memory`` of that many pages."""

    wasm: bytes
    pages: int = 0


def _section(b: bytes, sid: int, body: bytes) -> bytes:
    assert len(body) < 0x80
    return b + bytes([sid, len(body)]) + body


def seen_module(*body: int) -> bytes:
    """A module exporting ``seen(i64) -> i32`` with the given body instructions."""
    b = b"\0asm\1\0\0\0"
    b = _section(b, 1, bytes([1, 0x60, 1, 0x7E, 1, 0x7F]))  # (i64) -> i32
    b = _section(b, 3, bytes([1, 0]))
    b = _section(b, 7, bytes([1, 4]) + b"seen" + bytes([0x00, 0]))
    code = bytes([0, *body, 0x0B])  # no locals, body, end
    return _section(b, 10, bytes([1, len(code)]) + code)


# NEVER_SEEN reports every key as new (no dedup); ALWAYS_SEEN suppresses everything it gates.
NEVER_SEEN = Filter(seen_module(0x41, 0))  # i32.const 0
ALWAYS_SEEN = Filter(seen_module(0x41, 1))
# Traps on every call. For tests of module calls that fail.
TRAP_FILTER = Filter(seen_module(0x00))  # unreachable


@functools.cache
def _dedupe_wasm() -> bytes:
    return (
        resources.files(__package__).joinpath("assets/dedupe-filter.wasm").read_bytes()
    )


def dedupe_filter(pages: int) -> Filter:
    """state-to-wasm's single-threaded dedupe filter with a fresh memory of ``pages`` pages."""
    return Filter(_dedupe_wasm(), pages)


@functools.cache
def _compiled(wasm: bytes) -> wasmtime.Module:
    return wasmtime.Module(ENGINE, wasm)


@dataclass
class LinkedFilter:
    """A filter instantiated in one Store."""

    memory: wasmtime.Memory | None


def link_filter(
    store: wasmtime.Store, linker: wasmtime.Linker, name: str, f: Filter
) -> LinkedFilter:
    """Instantiates ``f`` in ``store`` and defines its ``seen`` as ``name.seen`` in ``linker``."""
    flinker = wasmtime.Linker(ENGINE)
    mem = None
    if f.pages:
        mem = wasmtime.Memory(
            store, wasmtime.MemoryType(wasmtime.Limits(f.pages, f.pages))
        )
        flinker.define(store, "env", "memory", mem)
    inst = flinker.instantiate(store, _compiled(f.wasm))
    linker.define(store, name, "seen", inst.exports(store)["seen"])
    return LinkedFilter(mem)


def copy_filter_memory(
    src_store: wasmtime.Store,
    src: LinkedFilter,
    dst_store: wasmtime.Store,
    dst: LinkedFilter,
) -> None:
    """Copies dedup history from ``src`` to ``dst``. Filters without memory have none to copy.

    The caller must hold both Stores exclusively.
    """
    if src.memory is None or dst.memory is None:
        return
    n = src.memory.data_len(src_store)
    if dst.memory.data_len(dst_store) != n:
        raise ValueError("filter memories differ in size")
    ctypes.memmove(
        ctypes.addressof(dst.memory.data_ptr(dst_store).contents),
        ctypes.addressof(src.memory.data_ptr(src_store).contents),
        n,
    )
