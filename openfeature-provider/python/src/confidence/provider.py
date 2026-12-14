"""The Confidence OpenFeature provider: resolves flags locally in a state-to-wasm flag module."""

import asyncio
import concurrent.futures
import logging
import threading
from typing import Any, Callable, List, Mapping, Optional, Sequence, TypeVar

import httpx
from google.protobuf import struct_pb2
from openfeature.evaluation_context import EvaluationContext
from openfeature.event import ProviderEventDetails
from openfeature.exception import (
    ErrorCode,
    GeneralError,
    ProviderFatalError,
)
from openfeature.flag_evaluation import FlagResolutionDetails, Reason
from openfeature.hook import Hook
from openfeature.provider import AbstractProvider, Metadata
from openfeature.track import TrackingEventDetails

from confidence._internal.cdn.fetcher import parse_key
from confidence._internal.engine import engine as engine_mod
from confidence._internal.engine.engine import Engine, EngineConfig
from confidence.config import ProviderConfig
from confidence.materialization import (
    MaterializationNotSupportedError,
    MaterializationStore,
    StoreAdapter,
    UnsupportedMaterializationStore,
)
from confidence.proto.confidence.flags.resolver.v1 import types_pb2 as resolver_pb
from confidence.proto.confidence.flags.wasm.v1 import api_pb2 as wasm_pb
from confidence.remote_materialization_store import RemoteMaterializationStore
from confidence.value import (
    SKIP_APPLY_KEY,
    InvalidContextError,
    Kind,
    TypeMismatchError,
    decode,
    encode_context,
    to_value,
    encode_default,
)
from confidence.version import __version__

T = TypeVar("T")

_CLOSE_TIMEOUT = 10.0
_WRITE_DRAIN_TIMEOUT = 5.0
_MAX_PENDING_WRITES = 1024

_ResolveReason = resolver_pb.ResolveReason
_REASONS = {
    _ResolveReason.RESOLVE_REASON_MATCH: Reason.TARGETING_MATCH,
    _ResolveReason.RESOLVE_REASON_NO_SEGMENT_MATCH: Reason.DEFAULT,
    _ResolveReason.RESOLVE_REASON_FLAG_ARCHIVED: Reason.DISABLED,
    _ResolveReason.RESOLVE_REASON_TARGETING_KEY_ERROR: Reason.ERROR,
    _ResolveReason.RESOLVE_REASON_ERROR: Reason.ERROR,
    _ResolveReason.RESOLVE_REASON_UNRECOGNIZED_TARGETING_RULE: Reason.ERROR,
}

_MODULE_ERRORS = {
    wasm_pb.ERROR_CODE_FLAG_NOT_FOUND: ErrorCode.FLAG_NOT_FOUND,
    wasm_pb.ERROR_CODE_TYPE_MISMATCH: ErrorCode.TYPE_MISMATCH,
    wasm_pb.ERROR_CODE_PROVIDER_NOT_READY: ErrorCode.PROVIDER_NOT_READY,
    wasm_pb.ERROR_CODE_PROVIDER_FATAL: ErrorCode.PROVIDER_FATAL,
}


def _positive(value: float, default: float) -> float:
    """Zero and negative durations and sizes select the default, as in the Go provider."""
    return value if value > 0 else default


def _track_value(value: Any) -> Any:
    """Widens the mappings and sequences OpenFeature tracking details allow into the plain dict
    and list the context encoder accepts: a read-only mapping (MappingProxyType) or a non-list
    sequence (range) would otherwise be rejected and drop the whole event.
    """
    if isinstance(value, Mapping):
        return {k: _track_value(v) for k, v in value.items()}
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes)):
        return [_track_value(v) for v in value]
    return value


class ConfidenceProvider(AbstractProvider):
    """OpenFeature provider that resolves flags locally in a state-to-wasm flag module.

    Construction validates the configuration and does no network I/O; initialize() (called by
    the OpenFeature SDK) loads the first module.
    """

    PROVIDER_NAME = "confidence-sdk-python-local"

    def __init__(
        self,
        client_secret: str,
        encryption_key: str,
        config: Optional[ProviderConfig] = None,
    ) -> None:
        super().__init__()
        cfg = config or ProviderConfig()
        if not client_secret:
            raise ValueError("client_secret is required")
        key = parse_key(encryption_key)
        if (
            cfg.materialization_store is not None
            and cfg.use_remote_materialization_store
        ):
            raise ValueError(
                "set either materialization_store or use_remote_materialization_store, "
                "not both"
            )
        self._secret = client_secret
        self._init_timeout = _positive(cfg.initialization_timeout, 60.0)
        self._logger = cfg.logger or logging.getLogger("confidence")
        self._owns_http_client = cfg.http_client is None
        self._http = cfg.http_client or httpx.Client()
        self._owned_store: Optional[RemoteMaterializationStore] = None
        store: MaterializationStore
        if cfg.use_remote_materialization_store:
            self._owned_store = RemoteMaterializationStore(
                client_secret, self._http, cfg._remote_store_url
            )
            store = self._owned_store
        else:
            store = cfg.materialization_store or UnsupportedMaterializationStore()
        self._store = StoreAdapter(store)
        self._writer = concurrent.futures.ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="confidence-materialization-writes"
        )
        self._pending_writes: set["concurrent.futures.Future[None]"] = set()
        self._drop_logged = False
        self.dropped_writes = 0  # store writes dropped because the store fell behind
        self._shutdown_lock = threading.Lock()
        self._shut_down = False
        self._track_not_ready_warned = False
        self._engine = Engine(
            EngineConfig(
                client_secret=client_secret,
                encryption_key=key,
                http_client=self._http,
                cdn_url=cfg._cdn_url,
                register_url=cfg._register_url,
                ingest_url=cfg._ingest_url,
                account_id=cfg.account_id,
                max_memory_bytes=int(_positive(cfg.max_memory_bytes, 64 << 20)),
                exposure_mode=cfg.exposure_mode,
                poll_interval=_positive(cfg.state_poll_interval, 10.0),
                flush_interval=_positive(cfg._flush_interval or 0.0, 30.0),
                retry_interval=_positive(cfg._retry_interval or 0.0, 1.0),
                logger=self._logger,
                on_ready=self._on_ready,
            )
        )

    def get_metadata(self) -> Metadata:
        return Metadata(name=self.PROVIDER_NAME)

    def get_provider_hooks(self) -> List[Hook]:
        return []

    def initialize(self, evaluation_context: EvaluationContext) -> None:
        """Loads the first flag module, waiting up to initialization_timeout.

        Raises ProviderFatalError for a failure that retrying won't fix. On timeout it raises
        GeneralError but keeps trying in the background, and emits PROVIDER_READY once loaded.
        """
        try:
            self._engine.start(self._init_timeout)
        except engine_mod.TerminalError as e:
            raise ProviderFatalError(str(e)) from None
        except TimeoutError as e:
            raise GeneralError(str(e)) from None
        except engine_mod.ClosedError as e:
            raise ProviderFatalError(str(e)) from None

    def shutdown(self) -> None:
        """Flushes buffered flag logs and releases the module. Idempotent."""
        with self._shutdown_lock:
            if self._shut_down:
                return
            self._shut_down = True
        closed_in_time = True
        try:
            self._engine.close(_CLOSE_TIMEOUT)
        except TimeoutError as e:
            closed_in_time = False
            self._logger.warning("provider shutdown: %s", e)
        self._writer.shutdown(wait=False)
        _, writing = concurrent.futures.wait(
            list(self._pending_writes), _WRITE_DRAIN_TIMEOUT
        )
        # After a timeout the engine finishes closing in the background and still needs the
        # client to ship the last logs, and a running write may still use the store's client,
        # so leave it to be garbage collected.
        if closed_in_time and not writing:
            if self._owned_store is not None:
                self._owned_store.close()
            if self._owns_http_client:
                self._http.close()

    def _on_ready(self) -> None:
        self.emit_provider_ready(ProviderEventDetails(message="flag state loaded"))

    # Evaluation. Never raises: failures return the default with an error code.

    def resolve_boolean_details(
        self,
        flag_key: str,
        default_value: bool,
        evaluation_context: Optional[EvaluationContext] = None,
    ) -> FlagResolutionDetails[bool]:
        return self._evaluate(Kind.BOOLEAN, flag_key, default_value, evaluation_context)

    def resolve_string_details(
        self,
        flag_key: str,
        default_value: str,
        evaluation_context: Optional[EvaluationContext] = None,
    ) -> FlagResolutionDetails[str]:
        return self._evaluate(Kind.STRING, flag_key, default_value, evaluation_context)

    def resolve_integer_details(
        self,
        flag_key: str,
        default_value: int,
        evaluation_context: Optional[EvaluationContext] = None,
    ) -> FlagResolutionDetails[int]:
        return self._evaluate(Kind.INTEGER, flag_key, default_value, evaluation_context)

    def resolve_float_details(
        self,
        flag_key: str,
        default_value: float,
        evaluation_context: Optional[EvaluationContext] = None,
    ) -> FlagResolutionDetails[float]:
        return self._evaluate(Kind.FLOAT, flag_key, default_value, evaluation_context)

    def resolve_object_details(
        self,
        flag_key: str,
        default_value: "Sequence[Any] | Mapping[str, Any]",
        evaluation_context: Optional[EvaluationContext] = None,
    ) -> "FlagResolutionDetails[Any]":
        return self._evaluate(Kind.OBJECT, flag_key, default_value, evaluation_context)

    # Cancelling an awaiter doesn't stop the worker thread: a module call always runs to
    # completion.

    async def resolve_boolean_details_async(
        self,
        flag_key: str,
        default_value: bool,
        evaluation_context: Optional[EvaluationContext] = None,
    ) -> FlagResolutionDetails[bool]:
        return await asyncio.to_thread(
            self.resolve_boolean_details, flag_key, default_value, evaluation_context
        )

    async def resolve_string_details_async(
        self,
        flag_key: str,
        default_value: str,
        evaluation_context: Optional[EvaluationContext] = None,
    ) -> FlagResolutionDetails[str]:
        return await asyncio.to_thread(
            self.resolve_string_details, flag_key, default_value, evaluation_context
        )

    async def resolve_integer_details_async(
        self,
        flag_key: str,
        default_value: int,
        evaluation_context: Optional[EvaluationContext] = None,
    ) -> FlagResolutionDetails[int]:
        return await asyncio.to_thread(
            self.resolve_integer_details, flag_key, default_value, evaluation_context
        )

    async def resolve_float_details_async(
        self,
        flag_key: str,
        default_value: float,
        evaluation_context: Optional[EvaluationContext] = None,
    ) -> FlagResolutionDetails[float]:
        return await asyncio.to_thread(
            self.resolve_float_details, flag_key, default_value, evaluation_context
        )

    async def resolve_object_details_async(
        self,
        flag_key: str,
        default_value: "Sequence[Any] | Mapping[str, Any]",
        evaluation_context: Optional[EvaluationContext] = None,
    ) -> "FlagResolutionDetails[Any]":
        return await asyncio.to_thread(
            self.resolve_object_details, flag_key, default_value, evaluation_context
        )

    def track(
        self,
        tracking_event_name: str,
        evaluation_context: Optional[EvaluationContext] = None,
        tracking_event_details: Optional[TrackingEventDetails] = None,
    ) -> None:
        """Tracks a custom event.

        The event is stored in the flag module and delivered with its flag logs — there is
        no separate event queue or sender. Fire-and-forget: failures are logged, never raised.
        An explicit ``value`` of 0 is preserved (``TrackingEventDetails.value`` is Optional).
        """
        try:
            event = wasm_pb.TrackEvent(event_name=tracking_event_name)
            if tracking_event_details is not None:
                if tracking_event_details.value is not None:
                    event.value = tracking_event_details.value
                if tracking_event_details.attributes:
                    event.data.CopyFrom(
                        struct_pb2.Struct(
                            fields={
                                key: to_value(_track_value(value))
                                for key, value in tracking_event_details.attributes.items()
                            }
                        )
                    )
            self._engine.track(
                wasm_pb.TrackRequest(
                    client_secret=self._secret,
                    sdk=resolver_pb.Sdk(
                        id=resolver_pb.SDK_ID_PYTHON_LOCAL_PROVIDER, version=__version__
                    ),
                    context=encode_context(
                        evaluation_context.targeting_key
                        if evaluation_context
                        else None,
                        evaluation_context.attributes if evaluation_context else None,
                    ),
                    events=[event],
                ).SerializeToString()
            )
        except engine_mod.NotReadyError:
            # The first module loads asynchronously; track calls before it arrives are dropped
            # — the module is where events are stored — and the first is the only warning
            # startup tracking produces.
            if not self._track_not_ready_warned:
                self._track_not_ready_warned = True
                self._logger.warning(
                    "track() before the provider is ready; "
                    "events are dropped until the first flag module loads"
                )
        except Exception as e:  # the OpenFeature tracking API is fire-and-forget
            self._logger.warning("track failed: %s: %s", type(e).__name__, e)

    def _evaluate(
        self,
        kind: Kind,
        flag_key: str,
        default: Any,
        ctx: Optional[EvaluationContext],
    ) -> FlagResolutionDetails[Any]:
        def fail(code: ErrorCode, message: str) -> FlagResolutionDetails[Any]:
            return FlagResolutionDetails(
                value=default,
                error_code=code,
                error_message=message,
                reason=Reason.ERROR,
            )

        attributes = ctx.attributes if ctx else None
        try:
            default_value, schema = encode_default(default, kind)
        except TypeMismatchError as e:
            return fail(ErrorCode.TYPE_MISMATCH, str(e))
        try:
            request = self._request(ctx, flag_key.split(".", 1)[0])
        except InvalidContextError as e:
            return fail(ErrorCode.INVALID_CONTEXT, str(e))
        skip_apply = bool(attributes) and attributes.get(SKIP_APPLY_KEY) is True
        request.apply = not skip_apply
        evaluation = wasm_pb.EvaluateRequest(
            flag_key=flag_key, default_value=default_value
        )
        if schema is not None:
            evaluation.expected_schema.CopyFrom(schema)
        try:
            result = self._engine.evaluate(request, [evaluation], self._store.read)
        except Exception as e:
            return self._failure(flag_key, e, fail)
        self._submit_writes(result.writes)
        details = result.details[0]
        if details.error_code != wasm_pb.ERROR_CODE_UNSPECIFIED:
            code = _MODULE_ERRORS.get(details.error_code, ErrorCode.GENERAL)
            return fail(code, details.error_message)
        try:
            value = decode(details.value, kind, default)
        except TypeMismatchError as e:
            return fail(ErrorCode.TYPE_MISMATCH, str(e))
        return FlagResolutionDetails(
            value=value,
            variant=details.variant or None,
            reason=_REASONS.get(details.reason, Reason.UNKNOWN),
        )

    def _request(
        self, ctx: Optional[EvaluationContext], flag_name: str
    ) -> resolver_pb.ResolveFlagsRequest:
        return resolver_pb.ResolveFlagsRequest(
            flags=[f"flags/{flag_name}"],
            evaluation_context=encode_context(
                ctx.targeting_key if ctx else None, ctx.attributes if ctx else None
            ),
            client_secret=self._secret,
            sdk=resolver_pb.Sdk(
                id=resolver_pb.SDK_ID_PYTHON_LOCAL_PROVIDER, version=__version__
            ),
        )

    def _failure(
        self,
        flag_key: str,
        error: Exception,
        fail: Callable[[ErrorCode, str], FlagResolutionDetails[Any]],
    ) -> FlagResolutionDetails[Any]:
        if isinstance(error, engine_mod.NotReadyError):
            return fail(ErrorCode.PROVIDER_NOT_READY, str(error))
        if isinstance(error, engine_mod.ClosedError):
            return fail(ErrorCode.PROVIDER_FATAL, str(error))
        if isinstance(error, MaterializationNotSupportedError):
            flag = flag_key.split(".", 1)[0]
            self._logger.warning(
                "flag %r needs materializations, but no MaterializationStore is configured",
                flag,
            )
            return fail(
                ErrorCode.GENERAL,
                f"flag {flag!r} requires materializations; configure a MaterializationStore",
            )
        self._logger.error("flag resolve failed: %s: %s", type(error).__name__, error)
        return fail(ErrorCode.GENERAL, str(error))

    # Materialization store access.

    def _submit_writes(self, writes: Sequence[Any]) -> None:
        """Writes are fire-and-forget: a slow or failing store never fails or delays a resolve."""
        if not writes:
            return
        if len(self._pending_writes) >= _MAX_PENDING_WRITES:
            self.dropped_writes += 1
            if not self._drop_logged:  # once per burst, not once per write
                self._drop_logged = True
                self._logger.warning(
                    "materialization write dropped: the store is too slow, so sticky "
                    "assignments may be lost (see ConfidenceProvider.dropped_writes)"
                )
            return
        batch = list(writes)
        try:
            future = self._writer.submit(self._write, batch)
        except RuntimeError:  # executor already shut down
            return
        self._pending_writes.add(future)
        future.add_done_callback(self._write_done)

    def _write_done(self, future: "concurrent.futures.Future[None]") -> None:
        self._pending_writes.discard(future)
        if not self._pending_writes:
            self._drop_logged = False

    def _write(self, batch: List[Any]) -> None:
        try:
            self._store.write(batch)
        except MaterializationNotSupportedError:
            pass
        except Exception as e:
            self._logger.warning(
                "materialization write failed: %s: %s", type(e).__name__, e
            )
