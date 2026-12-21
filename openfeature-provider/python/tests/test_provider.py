import dataclasses
import logging
from types import MappingProxyType
import threading

import pytest
from openfeature.evaluation_context import EvaluationContext
from openfeature.exception import ErrorCode, GeneralError, ProviderFatalError
from openfeature.flag_evaluation import Reason
from openfeature.track import TrackingEventDetails

from confidence import (
    ConfidenceProvider,
    ExposureMode,
    ProviderConfig,
)
from confidence.proto.confidence.flags.wasm.v1 import api_pb2
from tests.testutil.backend import (
    CDN_URL,
    INGEST_URL,
    REGISTER_URL,
    SECRET,
    Backend,
)
from tests.testutil.memory_store import InMemoryStore

USER = EvaluationContext(targeting_key="user-1")
STICKY_RULE = ("user-1", "materializedSegments/sticky", "flags/sticky/rules/paused")


def make_provider(b: Backend, **overrides) -> ConfidenceProvider:
    cfg = ProviderConfig(
        http_client=b.client,
        logger=logging.getLogger("confidence-test"),
        _cdn_url=CDN_URL,
        _register_url=REGISTER_URL,
        _ingest_url=INGEST_URL,
        _remote_store_url="http://gateway.test",
        _retry_interval=0.005,
        **overrides,
    )
    return ConfidenceProvider(SECRET, b.hex_key, cfg)


@pytest.fixture
def backend(basic_st_wasm: bytes) -> Backend:
    b = Backend()
    b.publish(basic_st_wasm, "log-token", '"v1"')
    return b


@pytest.fixture
def provider(backend: Backend):
    p = make_provider(backend)
    p.initialize(EvaluationContext())
    yield p
    p.shutdown()


def test_metadata_name(provider):
    assert provider.get_metadata().name == "confidence-sdk-python-local"


def test_scalar_evaluations(provider):
    b = provider.resolve_boolean_details("plain.enabled", False, USER)
    assert (b.value, b.reason) == (True, Reason.TARGETING_MATCH)
    assert b.variant == "flags/plain/variants/on"
    assert provider.resolve_string_details("plain.message", "", USER).value == "hello"
    i = provider.resolve_integer_details("plain.count", 0, USER)
    assert i.value == 42 and isinstance(i.value, int)
    assert provider.resolve_float_details("plain.ratio", 0.0, USER).value == 0.5
    assert (
        provider.resolve_string_details("plain.nested.label", "", USER).value == "inner"
    )


def test_object_evaluation_returns_the_flag_struct(provider):
    d = provider.resolve_object_details("plain", {}, USER)
    assert d.value == {
        "enabled": True,
        "message": "hello",
        "count": 42.0,
        "ratio": 0.5,
        "nested": {"label": "inner"},
    }


def test_unknown_flag_returns_default_with_flag_not_found(provider):
    d = provider.resolve_string_details("nope.message", "dflt", USER)
    assert (d.value, d.error_code, d.reason) == (
        "dflt",
        ErrorCode.FLAG_NOT_FOUND,
        Reason.ERROR,
    )


def test_type_mismatch_returns_default(provider):
    d = provider.resolve_string_details("plain.enabled", "dflt", USER)
    assert (d.value, d.error_code) == ("dflt", ErrorCode.TYPE_MISMATCH)


def test_invalid_context_returns_default(provider):
    ctx = EvaluationContext(targeting_key="u", attributes={"x": float("nan")})
    d = provider.resolve_boolean_details("plain.enabled", False, ctx)
    assert (d.value, d.error_code) == (False, ErrorCode.INVALID_CONTEXT)


def test_oversized_integer_default_is_a_type_mismatch(provider):
    d = provider.resolve_integer_details("plain.count", 2**63, USER)
    assert d.error_code == ErrorCode.TYPE_MISMATCH


def test_not_ready_before_initialize(backend):
    p = make_provider(backend)
    d = p.resolve_boolean_details("plain.enabled", True, USER)
    assert (d.value, d.error_code) == (True, ErrorCode.PROVIDER_NOT_READY)
    p.shutdown()


def test_after_shutdown_is_fatal_and_shutdown_is_idempotent(backend):
    p = make_provider(backend)
    p.initialize(EvaluationContext())
    p.shutdown()
    p.shutdown()
    d = p.resolve_boolean_details("plain.enabled", True, USER)
    assert d.error_code == ErrorCode.PROVIDER_FATAL


def test_sticky_flag_without_a_store_fails_with_general(provider):
    d = provider.resolve_float_details("sticky.value", -1.0, USER)
    assert (d.value, d.error_code) == (-1.0, ErrorCode.GENERAL)
    assert "materializations" in d.error_message


def test_sticky_flag_reads_assignments_from_the_store(backend):
    store = InMemoryStore(variants={STICKY_RULE: "flags/sticky/variants/sticky"})
    p = make_provider(backend, materialization_store=store)
    p.initialize(EvaluationContext())
    try:
        assert p.resolve_float_details("sticky.value", -1.0, USER).value == 99.99
        other = EvaluationContext(targeting_key="user-2")
        assert p.resolve_float_details("sticky.value", -1.0, other).value == 1.0
    finally:
        p.shutdown()


def test_store_read_errors_become_general_errors(backend):
    class Broken:
        def read(self, ops):
            raise RuntimeError("store down")

        def write(self, ops):
            pass

    p = make_provider(backend, materialization_store=Broken())
    p.initialize(EvaluationContext())
    try:
        d = p.resolve_float_details("sticky.value", -1.0, USER)
        assert (d.value, d.error_code) == (-1.0, ErrorCode.GENERAL)
        # the suspended process was discarded, so the module still serves
        assert p.resolve_boolean_details("plain.enabled", False, USER).value is True
    finally:
        p.shutdown()


def assigned(backend: Backend) -> int:
    return sum(len(r.flag_assigned) for r in backend.logs())


def test_exposure_is_logged_unless_skipped(backend):
    p = make_provider(backend)
    p.initialize(EvaluationContext())
    skip = EvaluationContext("user-2", {"_confidence_skip_apply": True})
    p.resolve_boolean_details("plain.enabled", False, skip)
    p.shutdown()
    assert assigned(backend) == 0

    p = make_provider(backend)
    p.initialize(EvaluationContext())
    p.resolve_boolean_details("plain.enabled", False, USER)
    p.shutdown()
    assert assigned(backend) == 1


def test_exposure_mode_none_logs_no_exposure(backend):
    p = make_provider(backend, exposure_mode=ExposureMode.NONE)
    p.initialize(EvaluationContext())
    p.resolve_boolean_details("plain.enabled", False, USER)
    p.shutdown()
    assert assigned(backend) == 0


async def test_async_evaluations(provider):
    assert (
        await provider.resolve_boolean_details_async("plain.enabled", False, USER)
    ).value
    assert (
        await provider.resolve_string_details_async("plain.message", "", USER)
    ).value == "hello"
    assert (
        await provider.resolve_integer_details_async("plain.count", 0, USER)
    ).value == 42
    assert (
        await provider.resolve_float_details_async("plain.ratio", 0.0, USER)
    ).value == 0.5
    obj = await provider.resolve_object_details_async("plain", {}, USER)
    assert obj.value["nested"] == {"label": "inner"}


def test_track_delivers_events_with_the_flag_logs(backend):
    p = make_provider(backend)
    p.initialize(EvaluationContext())
    # Read-only mappings and non-list sequences (range) are valid OpenFeature tracking values;
    # they must convert, not drop the event.
    p.track(
        "purchased",
        EvaluationContext("user-1", {"email": "user@example.com"}),
        TrackingEventDetails(
            9.99,
            MappingProxyType(
                {"sku": "abc", "counts": range(3), "nested": MappingProxyType({"a": 1})}
            ),
        ),
    )
    # An explicit 0 stays a value; a value-less event goes out without one.
    p.track("seen-page", EvaluationContext("user-2"), TrackingEventDetails(0))
    p.track("background-tick")
    p.shutdown()
    records = [r for req in backend.logs() for r in req.tracked_events]
    assert len(records) == 3

    first = records[0]
    assert first.context.fields["targeting_key"].string_value == "user-1"
    assert first.context.fields["email"].string_value == "user@example.com"
    event = first.events[0]
    assert event.event_definition == "eventDefinitions/purchased"
    assert event.payload.fields["value"].number_value == 9.99
    assert event.payload.fields["sku"].string_value == "abc"
    assert [
        v.number_value for v in event.payload.fields["counts"].list_value.values
    ] == [0, 1, 2]
    assert event.payload.fields["nested"].struct_value.fields["a"].number_value == 1
    assert event.event_time.seconds > 0  # the module stamps its current time

    second = records[1]
    assert second.context.fields["targeting_key"].string_value == "user-2"
    # WhichOneof first: indexing a missing map key would yield an empty Value whose
    # number_value is 0, and the assertion would pass even with the value dropped.
    value_field = second.events[0].payload.fields["value"]
    assert value_field.WhichOneof("kind") == "number_value"
    assert value_field.number_value == 0

    third = records[2]
    assert third.events[0].event_definition == "eventDefinitions/background-tick"
    # Not "in" fields: indexing a protobuf message map inserts an empty entry, and a present
    # but empty Value also answers WhichOneof with None.
    assert "value" not in third.events[0].payload.fields


def test_track_before_the_first_module_loads_warns_once_and_drops(caplog):
    b = Backend()  # nothing published: the first module never loads
    p = make_provider(b)
    with caplog.at_level(logging.WARNING, logger="confidence-test"):
        p.track("app-open")
        p.track("page-view")
    assert [r.getMessage() for r in caplog.records].count(
        "track() before the provider is ready; events are dropped until the first flag module loads"
    ) == 1
    p.shutdown()


def test_track_failure_is_logged_not_raised(provider, caplog):
    with caplog.at_level(logging.WARNING, logger="confidence-test"):
        provider.track("event", None, TrackingEventDetails("not-a-number", {}))
    assert any("track failed" in r.getMessage() for r in caplog.records)


def test_initialize_raises_fatal_for_a_terminal_error(backend):
    backend.set_status(403)
    p = make_provider(backend)
    with pytest.raises(ProviderFatalError):
        p.initialize(EvaluationContext())
    p.shutdown()


def test_initialize_timeout_raises_general_then_ready_when_published(basic_st_wasm):
    b = Backend()  # nothing published: 404
    p = make_provider(b, initialization_timeout=0.1, state_poll_interval=0.01)
    ready = threading.Event()
    p.emit_provider_ready = lambda details: ready.set()  # type: ignore[method-assign]
    with pytest.raises(GeneralError):
        p.initialize(EvaluationContext())
    assert p.resolve_boolean_details("plain.enabled", True, USER).error_code == (
        ErrorCode.PROVIDER_NOT_READY
    )
    b.publish(basic_st_wasm, "log-token", '"v1"')
    assert ready.wait(5)
    assert p.resolve_boolean_details("plain.enabled", False, USER).value is True
    p.shutdown()


def test_failed_store_writes_are_logged_not_raised(backend, caplog):
    class FailingWrites(InMemoryStore):
        def write(self, ops):
            raise RuntimeError("boom")

    p = make_provider(backend, materialization_store=FailingWrites())
    with caplog.at_level(logging.WARNING, logger="confidence-test"):
        p._submit_writes(
            [
                api_pb2.Materialization.Record(
                    unit="u", materialization="m", rule="r", variant="v"
                )
            ]
        )
        p.shutdown()
    assert any("materialization write failed" in r.getMessage() for r in caplog.records)


def test_unsupported_store_write_is_silent(backend, caplog):
    p = make_provider(backend)
    with caplog.at_level(logging.WARNING, logger="confidence-test"):
        p._submit_writes([api_pb2.Materialization.Record(unit="u")])
        p.shutdown()
    assert not caplog.records


def test_constructor_validation(backend):
    ok = ProviderConfig()
    with pytest.raises(ValueError, match="client_secret"):
        ConfidenceProvider("", backend.hex_key, ok)
    with pytest.raises(ValueError, match="64 hexadecimal"):
        ConfidenceProvider(SECRET, "abc", ok)
    both = dataclasses.replace(
        ok, materialization_store=InMemoryStore(), use_remote_materialization_store=True
    )
    with pytest.raises(ValueError, match="not both"):
        ConfidenceProvider(SECRET, backend.hex_key, both)


def test_constructor_does_no_network(backend):
    make_provider(backend).shutdown()
    assert backend.if_none_match() == []


def test_public_api_is_exactly_the_documented_surface():
    import confidence

    assert sorted(confidence.__all__) == sorted(
        [
            "__version__",
            "ConfidenceProvider",
            "ProviderConfig",
            "ExposureMode",
            "MaterializationStore",
            "MaterializationNotSupportedError",
            "UnsupportedMaterializationStore",
            "RemoteMaterializationStore",
            "ReadOp",
            "ReadOpVariant",
            "ReadOpInclusion",
            "ReadResult",
            "ReadResultVariant",
            "ReadResultInclusion",
            "WriteOpVariant",
        ]
    )


def test_non_positive_options_select_defaults(backend):
    p = make_provider(
        backend, state_poll_interval=0, initialization_timeout=-1, max_memory_bytes=0
    )
    assert p._init_timeout == 60.0
    p.initialize(
        EvaluationContext()
    )  # a zero poll interval would spin, a zero cap would fail
    assert p.resolve_boolean_details("plain.enabled", False, USER).value is True
    p.shutdown()


def test_wrong_typed_default_returns_type_mismatch_without_raising(provider):
    d = provider.resolve_integer_details("plain.count", "abc", USER)  # type: ignore[arg-type]
    assert (d.value, d.error_code) == ("abc", ErrorCode.TYPE_MISMATCH)


async def test_async_evaluation_runs_off_the_event_loop_thread(provider):
    import asyncio

    loop_thread = threading.get_ident()
    seen = []
    real = provider.resolve_boolean_details

    def spy(*args):
        seen.append(threading.get_ident())
        return real(*args)

    provider.resolve_boolean_details = spy  # type: ignore[method-assign]
    await asyncio.gather(
        provider.resolve_boolean_details_async("plain.enabled", False, USER),
        asyncio.sleep(0),
    )
    assert seen and seen[0] != loop_thread


def test_object_default_schema_lets_the_module_type_check_fields(provider):
    default = {"enabled": False, "message": "", "count": 0, "ratio": 0.0}
    d = provider.resolve_object_details("plain", default, USER)
    assert d.error_code is None and d.value["count"] == 42.0
    # ints and floats are interchangeable in a dict: the schema doesn't pin them
    for mixed in ({"ratio": 0}, {"count": 0.0}, {"count": 0, "ratio": 0}):
        d = provider.resolve_object_details("plain", mixed, USER)
        assert d.error_code is None, mixed
    wrong = {"enabled": "no"}  # the flag's field is a bool
    d = provider.resolve_object_details("plain", wrong, USER)
    assert d.error_code == ErrorCode.TYPE_MISMATCH and d.value == wrong


def test_list_default_for_an_object_is_a_type_mismatch(provider):
    d = provider.resolve_object_details("plain", [1], USER)  # type: ignore[arg-type]
    assert d.error_code == ErrorCode.TYPE_MISMATCH


def test_pending_store_writes_are_bounded(backend, caplog):
    release = threading.Event()

    class Slow(InMemoryStore):
        def write(self, ops):
            release.wait(10)

    p = make_provider(backend, materialization_store=Slow())
    rec = api_pb2.Materialization.Record(
        unit="u", materialization="m", rule="r", variant="v"
    )
    try:
        with caplog.at_level(logging.WARNING, logger="confidence-test"):
            for _ in range(1030):
                p._submit_writes([rec])
        assert len(p._pending_writes) == 1024
        assert p.dropped_writes == 6
        drops = [r for r in caplog.records if "write dropped" in r.getMessage()]
        assert len(drops) == 1  # logged once per burst
    finally:
        release.set()
        p.shutdown()


def test_initialize_after_shutdown_is_fatal(backend):
    p = make_provider(backend)
    p.shutdown()
    with pytest.raises(ProviderFatalError):
        p.initialize(EvaluationContext())
