"""The long-lived parts of a provider: the module fetcher, the log shipper, the dedupe filters and
the current module generation. Swaps generations as new modules are published.

Port of Go ``engine.go``. Python can't cancel an HTTP request, so ``start`` runs its first fetches
on the poll thread and waits for it, which keeps the startup deadline even during a slow fetch.
"""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field

import httpx

from confidence.config import ExposureMode
from confidence.proto.confidence.flags.resolver.v1 import types_pb2 as resolver_types_pb
from confidence.proto.confidence.flags.wasm.v1 import api_pb2 as wasm_pb
from confidence.proto.confidence.flags.wasm.v1 import telemetry_pb2 as telemetry_pb

from ..cdn import fetcher as cdn
from ..host.filter import (
    ALWAYS_SEEN,
    APPLY_DEDUPE_PAGES,
    NEVER_SEEN,
    SCHEMA_DEDUPE_PAGES,
    Filter,
    dedupe_filter,
)
from ..host.module import InvalidModuleError, Module, compile_module
from ..host.resolver import (
    DEFAULT_MAX_MEMORY_BYTES,
    PoisonedError,
    ReadFn,
    Resolver,
    ResolverConfig,
    Result,
)
from ..ingest.shipper import Shipper

# Identifies the OpenFeature resolver module variant this host runs.
MODULE_PROFILE = "OPENFEATURE_ST_1"

# Replacements of a trapping module since it last wrote logs. Past this it is given up until a
# new module is published.
MAX_REPLACEMENTS = 3


class NotReadyError(Exception):
    def __init__(self) -> None:
        super().__init__("provider not ready: no resolver module loaded yet")


class ClosedError(Exception):
    def __init__(self) -> None:
        super().__init__("provider is closed")


class TerminalError(Exception):
    """A startup failure that retrying won't fix."""


@dataclass(frozen=True)
class EngineConfig:
    client_secret: str = field(repr=False)
    encryption_key: bytes = field(repr=False)  # 32 bytes; see cdn.parse_key
    http_client: httpx.Client
    cdn_url: str | None = None
    register_url: str | None = None
    ingest_url: str | None = None
    # Enables the Cloudflare ingestor fallback for flag logs: a batch the primary ingestion
    # endpoint gives up on is re-wrapped with the account id and retried there. Empty disables it.
    account_id: str | None = None
    max_memory_bytes: int = DEFAULT_MAX_MEMORY_BYTES
    exposure_mode: ExposureMode = ExposureMode.DEDUPLICATED
    poll_interval: float = 10.0
    flush_interval: float = 30.0
    retry_interval: float = 1.0  # between startup attempts
    logger: logging.Logger | None = None
    # Called once, when the first module is installed after start() returned without one.
    on_ready: Callable[[], None] | None = None


class _Generation:
    """One installed module. Evaluations pin it; retiring waits for the pins to drain, and once
    retiring it can't be pinned, so a reader reloads the engine's current generation."""

    resolver: Resolver

    def __init__(self, module: Module, log_token: str) -> None:
        self.module = module  # kept to rebuild the generation if its module traps
        self.log_token = log_token
        self._cond = threading.Condition()
        self._pins = 0
        self._retiring = False

    def pin(self) -> bool:
        with self._cond:
            if self._retiring:
                return False
            self._pins += 1
            return True

    def unpin(self) -> None:
        with self._cond:
            self._pins -= 1
            if self._pins == 0:
                self._cond.notify_all()

    def drain(self) -> None:
        with self._cond:
            self._retiring = True
            self._cond.wait_for(lambda: self._pins == 0)


def _trap_telemetry(n: int) -> bytes:
    """A WriteFlagLogsRequest reporting ``n`` module traps. Appended to a module's write_logs
    payload, protobuf concatenation adds it to the payload's telemetry."""
    point = telemetry_pb.Counter.Point(
        delta=n, labels=[telemetry_pb.MODULE_TRAP_CAUSE_TRAP]
    )
    return wasm_pb.WriteFlagLogsRequest(
        telemetry=[
            telemetry_pb.ResolverTelemetry(
                module_traps=telemetry_pb.Counter(points=[point])
            )
        ]
    ).SerializeToString()


class Engine:
    """Evaluates against the current module generation. Thread-safe."""

    def __init__(self, config: EngineConfig) -> None:
        self._cfg = config
        self._log = config.logger or logging.getLogger("confidence")
        self._fetcher = cdn.Fetcher(
            config.client_secret,
            config.encryption_key,
            MODULE_PROFILE,
            config.http_client,
            config.cdn_url,
            config.register_url,
        )
        self._apply_filter: Filter
        if config.exposure_mode is ExposureMode.ALL:
            self._apply_filter = NEVER_SEEN
        elif config.exposure_mode is ExposureMode.NONE:
            self._apply_filter = ALWAYS_SEEN
        else:
            self._apply_filter = dedupe_filter(APPLY_DEDUPE_PAGES)
        self._schema_filter = dedupe_filter(SCHEMA_DEDUPE_PAGES)
        self._shipper = Shipper(
            config.http_client,
            config.ingest_url,
            account_id=config.account_id,
            client_secret=config.client_secret,
            report=lambda msg: self._log.warning("flag log delivery failed: %s", msg),
        )

        # Orders publishing against close: nothing is published after it.
        self._lock = threading.Lock()
        self._current: _Generation | None = None
        self._closed = False
        self._stop = threading.Event()
        self._loops: list[threading.Thread] = []
        self._starting = False  # start() is waiting for the first module
        self._ready = False  # a module has been installed
        self._start_done = threading.Event()
        self._start_error: TerminalError | None = None
        self._last_error: Exception | None = None

        self._counts = threading.Lock()
        # Replaced generations not yet reported; the next flag-log batch carries them.
        self._traps = 0
        self._replacements = 0
        self._retiring = threading.Condition()
        self._retirements = 0

    # Lifecycle.

    def start(self, timeout: float) -> None:
        """Installs the first module, retrying until ``timeout``, then polls and flushes.

        Raises TerminalError if the engine won't become ready; it is then not polling. Raises
        TimeoutError if no module arrived in time; it keeps polling and calls ``on_ready`` once
        one is installed.
        """
        with self._lock:
            if self._closed:
                raise ClosedError()
            if self._loops:
                raise RuntimeError("engine already started")
            self._starting = True
            self._loops = [
                self._thread(self._poll_loop, "confidence-module-poller"),
                self._thread(self._flush_loop, "confidence-flag-log-flusher"),
            ]
        self._start_done.wait(timeout)
        with self._lock:
            self._starting = False
            if self._start_error is not None:
                raise self._start_error
            if self._ready:
                return
            if self._closed:
                raise ClosedError()
            last = self._last_error
        raise TimeoutError(
            f"no resolver module within {timeout}s (serving defaults, still polling): {last}"
        )

    def close(self, timeout: float = 10.0) -> None:
        """Stops polling, retires the current generation (flushing its logs) and drains the log
        queue, bounded by ``timeout``. Idempotent.

        Retiring waits for in-flight evaluations, which may be in a slow materialization read. If
        the deadline passes first, raises TimeoutError and finishes the cleanup in the background
        once they complete. New evaluations fail with ClosedError either way.
        """
        deadline = time.monotonic() + timeout

        def remaining() -> float:
            return max(0.0, deadline - time.monotonic())

        with self._lock:
            if self._closed:
                return
            self._closed = True
            g, self._current = self._current, None
        self._stop.set()
        self._start_done.set()
        # Retire first: a poll stuck in a slow fetch must not eat the deadline the final flush
        # needs. The loops can't publish anymore, because _closed is set.
        if g is not None:
            self._retire(g)
        if not self._wait_retired(remaining()):
            self._thread(self._finish_close, "confidence-close", timeout)
            raise TimeoutError("closing: evaluations still in flight")
        # The shipper outlives every generation: retiring ones flush their logs into it.
        delivered = self._shipper.close(remaining())
        for t in self._loops:  # best effort: a poll in a slow fetch is a daemon thread
            t.join(remaining())
        if not delivered:
            raise TimeoutError("closing: flag logs not delivered before the deadline")

    def _finish_close(self, timeout: float) -> None:
        self._wait_retired(None)
        if not self._shipper.close(timeout):
            self._log.warning(
                "closing after in-flight evaluations finished: flag logs not delivered"
            )

    # Evaluation.

    def evaluate(
        self,
        request: resolver_types_pb.ResolveFlagsRequest,
        evals: Sequence[wasm_pb.EvaluateRequest],
        read: ReadFn,
    ) -> Result:
        """Resolves ``request`` and evaluates ``evals`` against the current module."""
        g = self._acquire()
        try:
            return g.resolver.evaluate(request, evals, read)
        finally:
            g.unpin()

    def resolve(
        self, request: resolver_types_pb.ResolveFlagsRequest, read: ReadFn
    ) -> Result:
        """Resolves ``request`` against the current module and returns its full response."""
        g = self._acquire()
        try:
            return g.resolver.resolve(request, read)
        finally:
            g.unpin()

    def apply_flags(self, request: bytes) -> None:
        """Forwards a serialized ApplyFlagsRequest to the current module."""
        g = self._acquire()
        try:
            g.resolver.apply_flags(request)
        finally:
            g.unpin()

    def track(self, request: bytes) -> None:
        """Forwards a serialized TrackRequest to the current module; its events are
        delivered with the module's flag logs."""
        g = self._acquire()
        try:
            g.resolver.track(request)
        finally:
            g.unpin()

    def _acquire(self) -> _Generation:
        """Returns the current generation, pinned. The caller must unpin it."""
        while True:
            g = self._current
            if g is None:
                raise ClosedError() if self._closed else NotReadyError()
            # Failure means g is retiring and already unpublished, so reloading makes progress.
            if g.pin():
                return g

    # Background loops.

    def _thread(
        self, target: Callable[..., None], name: str, *args: object
    ) -> threading.Thread:
        t = threading.Thread(target=target, name=name, args=args, daemon=True)
        t.start()
        return t

    def _poll_loop(self) -> None:
        while True:
            try:
                self._load()
            except TerminalError as e:
                with self._lock:
                    starting = self._starting
                    if starting:
                        self._start_error = e
                if starting:
                    self._stop.set()
                    self._start_done.set()
                    return
                self._warn_load(e)
            except Exception as e:
                self._last_error = e
                self._warn_load(e)
            interval = (
                self._cfg.retry_interval
                if self._starting and not self._ready
                else self._cfg.poll_interval
            )
            if self._stop.wait(interval):
                return

    def _warn_load(self, e: Exception) -> None:
        if self._ready:
            msg = "updating resolver module failed; keeping the current one: %s"
        else:
            msg = "loading resolver module failed; retrying: %s"
        self._log.warning(msg, e)

    def _flush_loop(self) -> None:
        while not self._stop.wait(self._cfg.flush_interval):
            self._flush()

    def _flush(self) -> None:
        try:
            g = self._acquire()
        except (NotReadyError, ClosedError):
            return
        try:
            g.resolver.flush_logs()
        except Exception as e:
            self._log.warning("flushing flag logs: %s", e)
        finally:
            g.unpin()

    # Installing and retiring generations.

    def _load(self) -> None:
        """Fetches the module and, if it changed, installs it as a new generation."""
        try:
            m = self._fetcher.fetch()
        except cdn.NotModifiedError:
            return
        except cdn.TerminalError as e:
            raise TerminalError(str(e)) from e
        try:
            module = compile_module(m.wasm)
        except InvalidModuleError as e:
            raise TerminalError(str(e)) from e
        with self._counts:
            self._replacements = 0  # a new module gets its own replacements
        self._install(module, m.log_token, m.etag)

    def _install(
        self,
        module: Module,
        log_token: str,
        etag: str | None,
        replacing: _Generation | None = None,
    ) -> None:
        """Builds a generation and publishes it, retiring the one it replaces. ``etag`` is
        accepted once published. A rebuild publishes only if ``replacing`` is still current, so
        it never overwrites a newer module."""
        g = _Generation(module, log_token)
        try:
            r = Resolver(
                module,
                ResolverConfig(
                    max_memory_bytes=self._cfg.max_memory_bytes,
                    write_logs=self._log_writer(log_token),
                    apply_filter=self._apply_filter,
                    schema_filter=self._schema_filter,
                    report_failure=self._report_failure,
                    on_poison=lambda err: self._on_poison(g, err),
                ),
            )
        except ValueError as e:  # the memory cap is below the module's minimum
            raise TerminalError(str(e)) from e
        g.resolver = r
        try:
            r.warm()
        except Exception:
            r.close()
            raise

        notify = False
        with self._lock:
            old = self._current
            publish = not self._closed and (replacing is None or old is replacing)
            if publish:
                # Not from a poisoned generation: its filter memory may be mid-write.
                if old is not None and not old.resolver.poisoned:
                    try:
                        r.copy_filters_from(old.resolver)
                    except PoisonedError:
                        pass
                self._current = g
                if old is not None:
                    # Counted under the lock, so a close() that follows waits for this
                    # retirement instead of closing the shipper under its final flush.
                    self._count_retirement()
                if not self._ready:
                    self._ready = True
                    notify = not self._starting
        if not publish:
            r.close()
            return
        if etag is not None:
            self._fetcher.accept(etag)
        self._start_done.set()
        if notify and self._cfg.on_ready is not None:
            try:
                self._cfg.on_ready()
            except Exception as e:
                self._log.warning("on_ready callback failed: %s", e)
        if old is not None:
            self._thread(self._retire_now, "confidence-retire", old)

    def _count_retirement(self) -> None:
        with self._retiring:
            self._retirements += 1

    def _retire(self, g: _Generation) -> None:
        """Drains g (already unpublished) on a provider-owned thread, then closes it, which
        flushes its logs unless it is poisoned."""
        self._count_retirement()
        self._thread(self._retire_now, "confidence-retire", g)

    def _retire_now(self, g: _Generation) -> None:
        try:
            g.drain()
            g.resolver.close()
        except Exception as e:
            self._log.warning("closing retired resolver module: %s", e)
        finally:
            with self._retiring:
                self._retirements -= 1
                self._retiring.notify_all()

    def _wait_retired(self, timeout: float | None) -> bool:
        with self._retiring:
            return self._retiring.wait_for(lambda: self._retirements == 0, timeout)

    # Host callbacks. They run inside module calls, so they must not block.

    def _log_writer(self, log_token: str) -> Callable[[bytes], None]:
        def write_logs(b: bytes) -> None:
            with self._counts:
                self._replacements = 0  # the module works well enough to write logs
                n, self._traps = self._traps, 0
            if n:
                b += _trap_telemetry(n)
            if not self._shipper.enqueue(b, log_token):
                with self._counts:
                    self._traps += n  # the next batch carries them
                self._log.warning(
                    "flag log batch dropped: the queue is full or the shipper closed"
                )

        return write_logs

    def _report_failure(self, e: BaseException) -> None:
        self._log.warning("resolver host callback failed: %s", e)

    def _on_poison(self, g: _Generation, err: BaseException) -> None:
        self._thread(self._replace, "confidence-replace", g, err)

    def _replace(self, g: _Generation, err: BaseException) -> None:
        """Rebuilds g from its module after a module call failed, unless g has been replaced
        already. Gives up on a module that fails to rebuild or keeps trapping."""
        with self._counts:
            self._traps += 1
        self._log.error(
            "resolver module trapped; replacing it. Its buffered flag logs are lost: %s",
            err,
        )
        if self._closed or self._current is not g:
            return
        with self._counts:
            self._replacements += 1
            give_up = self._replacements > MAX_REPLACEMENTS
        if give_up:
            self._give_up(g, None)
            return
        try:
            self._install(g.module, g.log_token, None, replacing=g)
        except Exception as e:
            # It failed before serving a call: rebuilding it again won't help.
            self._give_up(g, e)

    def _give_up(self, g: _Generation, err: Exception | None) -> None:
        """Keeps the poisoned g (evaluations fail fast) until a new module is published, and
        reports its traps on their own, since it won't write logs."""
        self._log.error(
            "resolver module keeps failing; giving up on it until a new module is "
            "published: %s",
            err,
        )
        with self._counts:
            n, self._traps = self._traps, 0
        if n and not self._shipper.enqueue(_trap_telemetry(n), g.log_token):
            with self._counts:
                self._traps += n
            self._log.warning(
                "trap report dropped: the queue is full or the shipper closed"
            )
