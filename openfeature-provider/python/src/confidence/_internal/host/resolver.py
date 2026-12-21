"""Runs one module generation: one Store, one instance, guarded by a lock.

Port of Go ``resolver.go`` for the single-threaded module variant: no shared memory, no pool.
The lock is held only for module calls; a resolve that suspends for materializations releases it
for the store read and re-takes it to resume.
"""

from __future__ import annotations

import contextlib
import ctypes
import functools
import os
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, Iterator, Sequence, TypeVar

import wasmtime

from confidence.proto.confidence.flags.resolver.v1 import types_pb2 as resolver_types_pb
from confidence.proto.confidence.flags.wasm.v1 import api_pb2 as wasm_pb

from .envelope import RecordT, ResolveError, decode_envelope
from .filter import NEVER_SEEN, Filter, LinkedFilter, copy_filter_memory, link_filter
from .module import ENGINE, PAGE_SIZE, Module

DEFAULT_MAX_MEMORY_BYTES = 64 << 20

# apply_flags' and track's status for a client secret that matches no client.
_UNKNOWN_CLIENT = 4

# Track's status codes beyond 0 (ok) and _UNKNOWN_CLIENT, which maps to ResolveError.
_TRACK_STATUSES: dict[int, str] = {
    1: "invalid request",
    5: "out of memory",
    6: "too large",
}

ReadFn = Callable[[list[RecordT]], Iterable[RecordT]]
"""Answers a suspended resolve's materialization reads. Omitted records are absent."""


class HostError(Exception):
    """A failure in the host or a module call."""


class ClosedError(HostError):
    def __init__(self) -> None:
        super().__init__("resolver is closed")


class PoisonedError(HostError):
    def __init__(self) -> None:
        super().__init__("resolver module trapped; its state may be inconsistent")


class AllocError(HostError):
    """A module allocation failed: its memory is exhausted. Does not poison."""


def _noop(_: Any) -> None:
    pass


@dataclass
class ResolverConfig:
    max_memory_bytes: int = DEFAULT_MAX_MEMORY_BYTES
    # Receives each serialized WriteFlagLogsRequest, inside a module call with the lock held.
    # Must not block or call back into the Resolver.
    write_logs: Callable[[bytes], None] = _noop
    apply_filter: Filter = NEVER_SEEN
    schema_filter: Filter = NEVER_SEEN
    # Receives exceptions raised inside host callbacks.
    report_failure: Callable[[BaseException], None] = _noop
    # Called once with the error when a module call fails. Must not block.
    on_poison: Callable[[BaseException], None] = _noop


@dataclass
class Result:
    details: list[wasm_pb.ResolutionDetails] = field(default_factory=list)
    response: resolver_types_pb.ResolveFlagsResponse | None = None  # resolve() only
    writes: list[RecordT] = field(default_factory=list)  # for the caller to store


@dataclass
class _Outcome(Result):
    suspension_id: int | None = None
    reads: list[RecordT] = field(default_factory=list)


_T = TypeVar("_T", bound=Callable[..., Any])


def _reraise_interrupt(f: _T) -> _T:
    """Re-raises a KeyboardInterrupt/SystemExit a host callback swallowed, once ``f`` is done."""

    @functools.wraps(f)
    def wrapper(self: Resolver, *args: Any, **kwargs: Any) -> Any:
        try:
            return f(self, *args, **kwargs)
        finally:
            exc = getattr(self._interrupt, "exc", None)
            if exc is not None:
                self._interrupt.exc = None
                raise exc

    return wrapper  # type: ignore[return-value]


def _unpack(slice_: int) -> tuple[int, int]:
    return slice_ & 0xFFFF_FFFF, (slice_ >> 32) & 0xFFFF_FFFF


class Resolver:
    """One module generation. Thread-safe; calls into the module are serialized."""

    def __init__(self, module: Module, config: ResolverConfig | None = None) -> None:
        cfg = self._cfg = config or ResolverConfig()
        if module.min_pages * PAGE_SIZE > cfg.max_memory_bytes:
            raise ValueError(
                f"memory cap of {cfg.max_memory_bytes} bytes is below the module's "
                f"minimum of {module.min_pages} pages"
            )
        self._module = module
        self._lock = threading.Lock()
        self._closed = False
        self._poisoned = False
        # Callbacks run on the calling thread, so a swallowed interrupt belongs to that thread.
        self._interrupt = threading.local()
        self.discards = 0  # resolve_process_discard calls, for tests

        store = self._store = wasmtime.Store(ENGINE)
        store.set_limits(memory_size=cfg.max_memory_bytes)
        linker = wasmtime.Linker(ENGINE)
        i64 = wasmtime.ValType.i64()
        linker.define_func(
            "env",
            "write_logs",
            wasmtime.FuncType([i64], []),
            self._write_logs,
            access_caller=True,
        )
        linker.define_func(
            "env", "current_time", wasmtime.FuncType([], [i64]), self._current_time
        )
        linker.define_func(
            "env", "random_seed", wasmtime.FuncType([], [i64]), self._random_seed
        )
        self._filters: dict[str, LinkedFilter] = {
            name: link_filter(store, linker, name, f)
            for name, f in (
                ("apply_filter", cfg.apply_filter),
                ("schema_filter", cfg.schema_filter),
            )
        }
        ex = self._exports = linker.instantiate(store, module.compiled).exports(store)
        memory = ex["memory"]
        assert isinstance(memory, wasmtime.Memory)
        self._memory = memory
        self._base, self._len = 0, -1

        def func(name: str) -> wasmtime.Func:
            f = ex[name]
            assert isinstance(f, wasmtime.Func)  # module.py validated the export
            return f

        def optional(name: str) -> wasmtime.Func | None:
            return func(name) if name in module.optional else None

        self._alloc = func("alloc")
        self._free_fn = func("free")
        self._start = func("resolve_process_start")
        self._resume = func("resolve_process_resume")
        self._discard_fn = func("resolve_process_discard")
        self._eval = func("evaluate")
        self._apply = func("apply_flags")
        self._track = func("track")
        self._flush = func("flush_logs")
        self._unpack_bitsets = optional("unpack_bitsets")
        self._latency = optional("observe_client_resolve_latency")

    @property
    def poisoned(self) -> bool:
        return self._poisoned

    # Public operations.

    @_reraise_interrupt
    def evaluate(
        self,
        request: resolver_types_pb.ResolveFlagsRequest,
        evals: Sequence[wasm_pb.EvaluateRequest],
        read: ReadFn,
    ) -> Result:
        """Resolves ``request`` and evaluates each of ``evals`` against the result."""
        return self._process(request, evals, False, read)

    @_reraise_interrupt
    def resolve(
        self, request: resolver_types_pb.ResolveFlagsRequest, read: ReadFn
    ) -> Result:
        """Resolves ``request`` and returns the module's full response (for deferred apply)."""
        return self._process(request, (), True, read)

    @_reraise_interrupt
    def apply_flags(self, request: bytes) -> None:
        """Forwards a serialized ApplyFlagsRequest."""
        with self._entered():
            status = self._call(self._apply, self._write(request))
        if status == _UNKNOWN_CLIENT:
            raise ResolveError(
                wasm_pb.ResolveProcessResponse.Error.UNAUTHENTICATED,
                "client secret matches no client",
            )
        if status != 0:
            raise HostError(f"apply_flags failed with status {status}")

    @_reraise_interrupt
    def track(self, request: bytes) -> None:
        """Forwards a serialized TrackRequest.

        The module stores the events in its log region, and they are delivered with the
        flag logs through ``write_logs``, sharing its high-water flush. A request without
        events is a no-op.
        """
        with self._entered():
            status = self._call(self._track, self._write(request))
        if status == _UNKNOWN_CLIENT:
            raise ResolveError(
                wasm_pb.ResolveProcessResponse.Error.UNAUTHENTICATED,
                "client secret matches no client",
            )
        if status != 0:
            raise HostError(
                f"track failed with status {status} ({_TRACK_STATUSES.get(status, 'unknown')})"
            )

    @_reraise_interrupt
    def flush_logs(self) -> None:
        """Asks the module to emit buffered logs through ``write_logs``."""
        with self._entered():
            self._call(self._flush)

    @_reraise_interrupt
    def warm(self) -> None:
        """Loads every segment bitset up front, if the module supports it."""
        if self._unpack_bitsets is None:
            return
        with self._entered():
            self._call(self._unpack_bitsets)

    @_reraise_interrupt
    def close(self) -> None:
        """Flushes logs and releases the Store. Idempotent.

        A poisoned module is abandoned without calling into it. The caller ensures nothing is in
        flight; a suspended resolve that resumes later fails with ClosedError.
        """
        with self._lock:
            if self._closed:
                return
            self._closed = True
            try:
                if not self._poisoned:
                    self._call(self._flush)
            finally:
                self._drop()

    def copy_filters_from(self, source: Resolver) -> None:
        """Copies ``source``'s dedup filter history into this resolver's filters.

        Holds both locks. Raises PoisonedError for a poisoned source: its filter memory may be
        mid-write, so a rebuilt generation starts with fresh filters instead.
        """
        with source._entered(), self._entered():
            for name, dst in self._filters.items():
                copy_filter_memory(
                    source._store, source._filters[name], self._store, dst
                )

    # Resolve process.

    def _process(
        self,
        request: resolver_types_pb.ResolveFlagsRequest,
        evals: Sequence[wasm_pb.EvaluateRequest],
        want_response: bool,
        read: ReadFn,
    ) -> Result:
        started = time.perf_counter_ns()
        req = request.SerializeToString()
        # From the moment the module reports a suspension, this call owns the process: every
        # path that doesn't resume it discards it, exactly once, or its context stays allocated
        # in module memory. ``owned`` is set by _finish as soon as the process id is known, so
        # an exception anywhere after that is covered by the finally below.
        owned: list[int] = []
        resumed = False
        try:
            with self._entered():
                env = self._call_slice(self._start, self._write(req))
                out = self._finish(env, evals, want_response, started, owned)
            if out.suspension_id is None:
                return out
            records = list(read(out.reads))
            mat = wasm_pb.Materialization(records=records).SerializeToString()
            with self._entered():
                arg = self._write(mat)
                resumed = True
                env = self._call_slice(self._resume, owned[0], arg)
                out = self._finish(env, evals, want_response, started, owned)
                if out.suspension_id is not None:
                    self._discard_locked(out.suspension_id)
                    raise HostError("resolve suspended after resume")
            return out
        finally:
            if owned and not resumed:
                self._discard(owned[0])

    def _finish(
        self,
        env: int,
        evals: Sequence[wasm_pb.EvaluateRequest],
        want_response: bool,
        started: int,
        owned: list[int],
    ) -> _Outcome:
        """Decodes the process envelope at ``env`` and frees it. If resolved, reports latency
        and evaluates in place against the envelope."""
        try:
            e = decode_envelope(self._read(env))
            if e.error is not None:
                raise e.error
            if e.suspended is not None:
                if not owned:
                    owned.append(e.suspended.process_id)
                return _Outcome(
                    suspension_id=e.suspended.process_id, reads=e.suspended.reads
                )
            response = None
            if want_response:
                response = resolver_types_pb.ResolveFlagsResponse.FromString(e.response)
            # Go ignores a failure here; either way the call poisoned the instance.
            if self._latency is not None:
                micros = (time.perf_counter_ns() - started) // 1000
                self._call(self._latency, e.client_index, micros)
            details = []
            for ev in evals:
                out = self._call_slice(
                    self._eval, env, self._write(ev.SerializeToString())
                )
                try:
                    details.append(
                        wasm_pb.ResolutionDetails.FromString(self._read(out))
                    )
                finally:
                    self._free(out)
            return _Outcome(details=details, response=response, writes=e.writes)
        finally:
            self._free(env)

    def _discard(self, pid: int) -> None:
        """Discards a suspended process. Skipped once closed (the Store freed it) or poisoned
        (calling in is unsafe)."""
        with self._lock:
            if not self._closed and not self._poisoned:
                self._discard_locked(pid)

    def _discard_locked(self, pid: int) -> None:
        self.discards += 1
        self._call(self._discard_fn, pid)

    # Module calls and memory. All run with the lock held.

    @contextlib.contextmanager
    def _entered(self) -> Iterator[None]:
        with self._lock:
            if self._closed:
                raise ClosedError()
            if self._poisoned:
                raise PoisonedError()
            yield

    def _call(self, f: Callable[..., Any], *args: int) -> Any:
        try:
            return f(self._store, *args)
        except BaseException as e:
            # The call didn't run to completion (a trap, or an exception in the glue), so the
            # module's state may be inconsistent.
            self._poison(e)
            raise

    def _call_slice(self, f: Callable[..., Any], *args: int) -> int:
        res = self._call(f, *args)
        if res == 0:
            raise HostError("module returned a null slice")
        return res

    def _poison(self, err: BaseException) -> None:
        if self._poisoned:
            return
        self._poisoned = True
        try:
            self._cfg.on_poison(err)
        except Exception:
            pass

    def _write(self, b: bytes) -> int:
        """Copies ``b`` into a fresh module allocation and returns it as a packed slice."""
        n = len(b)
        ptr = self._call(self._alloc, n) & 0xFFFF_FFFF
        if ptr == 0 and n > 0:
            raise AllocError(f"module allocation failed ({n} bytes)")
        if n:
            ctypes.memmove(self._addr(ptr, n, self._store), b, n)
        return ptr | n << 32

    def _read(self, slice_: int, store: Any = None) -> bytes:
        ptr, n = _unpack(slice_)
        return ctypes.string_at(self._addr(ptr, n, store or self._store), n)

    def _addr(self, ptr: int, n: int, store: Any) -> int:
        # ST memory grows, and growing may move it, so re-read the base when the size changes.
        size = self._memory.data_len(store)
        if size != self._len:
            self._base = ctypes.addressof(self._memory.data_ptr(store).contents)
            self._len = size
        if ptr + n > size:
            raise HostError("slice out of bounds")
        return self._base + ptr

    def _free(self, slice_: int) -> None:
        if not self._poisoned:
            self._call(self._free_fn, slice_ & 0xFFFF_FFFF)

    def _drop(self) -> None:
        # Dropping the last reference to the Store frees the instance, memory and filters.
        del self._store, self._memory, self._filters, self._exports

    # Host callbacks. A Python exception here would become a trap and poison the instance, so
    # they catch BaseException, report it out of band and return a safe value.

    def _report(self, e: BaseException) -> None:
        if isinstance(e, (KeyboardInterrupt, SystemExit)):
            self._interrupt.exc = e
        try:
            self._cfg.report_failure(e)
        except Exception:
            pass

    def _write_logs(self, caller: wasmtime.Caller, payload: int) -> None:
        try:
            parts = wasm_pb.WriteLogsPayload.FromString(
                self._read(payload, caller)
            ).parts
            buf = b"".join(self._read(p, caller) for p in parts)
            self._cfg.write_logs(buf)
        except BaseException as e:
            self._report(e)
        finally:
            try:
                caller["ack_logs"](caller, payload)  # type: ignore[operator]
            except BaseException as e:
                self._poison(e)
                self._report(e)

    def _current_time(self) -> int:
        try:
            return time.time_ns() // 1_000_000
        except BaseException as e:
            self._report(e)
            return 0

    def _random_seed(self) -> int:
        try:
            return int.from_bytes(os.urandom(8), "little", signed=True)
        except BaseException as e:
            self._report(e)
            return 0
