import threading
import time

import pytest
import wasmtime
from google.protobuf import struct_pb2

from confidence._internal.host.envelope import ResolveError
from confidence._internal.host.filter import (
    APPLY_DEDUPE_PAGES,
    SCHEMA_DEDUPE_PAGES,
    TRAP_FILTER,
    dedupe_filter,
)
from confidence._internal.host.resolver import (
    AllocError,
    ClosedError,
    PoisonedError,
    Resolver,
    ResolverConfig,
)
from confidence.proto.confidence.flags.resolver.v1 import api_pb2 as resolver_api_pb
from confidence.proto.confidence.flags.types.v1 import types_pb2 as flag_types_pb
from confidence.proto.confidence.flags.wasm.v1 import api_pb2 as wasm_pb

Record = wasm_pb.Materialization.Record
STICKY_RECORD = Record(
    unit="u1",
    materialization="materializedSegments/sticky",
    rule="flags/sticky/rules/paused",
    variant="flags/sticky/variants/sticky",
)
STICKY_EVAL = wasm_pb.EvaluateRequest(
    flag_key="sticky.value", default_value=struct_pb2.Value(number_value=-1)
)
PLAIN_EVAL = wasm_pb.EvaluateRequest(
    flag_key="plain.enabled", default_value=struct_pb2.Value(bool_value=False)
)


def no_records(_reads):
    return []


class LogSink:
    """write_logs callback. list.append is atomic, so it is safe across generations."""

    def __init__(self):
        self.batches: list[bytes] = []

    def __call__(self, b: bytes) -> None:
        self.batches.append(b)

    @property
    def assigned(self) -> int:
        reqs = [wasm_pb.WriteFlagLogsRequest.FromString(b) for b in self.batches]
        return sum(len(fa.flags) for r in reqs for fa in r.flag_assigned)


@pytest.fixture
def make(st_module):
    made = []

    def make(**cfg):
        r = Resolver(st_module, ResolverConfig(**cfg))
        made.append(r)
        return r

    yield make
    for r in made:
        r.close()


def allocated_bytes(r: Resolver) -> int:
    with r._entered():
        return r._call(r._exports["allocated_bytes"])


def test_evaluate_struct(make, flag_request):
    r = make()
    default = struct_pb2.Value()
    default.struct_value.update({"enabled": False, "message": "default"})
    int_schema = flag_types_pb.FlagSchema(
        int_schema=flag_types_pb.FlagSchema.IntFlagSchema()
    )
    res = r.evaluate(
        flag_request("u1", "flags/plain"),
        [
            wasm_pb.EvaluateRequest(flag_key="plain", default_value=default),
            wasm_pb.EvaluateRequest(
                flag_key="plain.nested.label",
                default_value=struct_pb2.Value(string_value="x"),
            ),
            wasm_pb.EvaluateRequest(
                flag_key="plain.count",
                default_value=struct_pb2.Value(number_value=0),
                expected_schema=int_schema,
            ),
            wasm_pb.EvaluateRequest(
                flag_key="plain.message",
                default_value=struct_pb2.Value(bool_value=True),
            ),
        ],
        no_records,
    )
    whole, label, count, mismatch = res.details
    fields = whole.value.struct_value.fields
    assert fields["enabled"].bool_value and fields["message"].string_value == "hello"
    assert fields["count"].number_value == 42
    assert whole.variant == "flags/plain/variants/on"
    assert label.value.string_value == "inner"
    assert count.value.number_value == 42
    assert (
        mismatch.error_code == wasm_pb.ERROR_CODE_TYPE_MISMATCH
        and mismatch.value.bool_value
    )


@pytest.mark.parametrize(
    "records, value, variant",
    [([STICKY_RECORD], 99.99, "sticky"), ([], 1.0, "fresh")],
    ids=["with record", "without record"],
)
def test_sticky_suspends_and_resumes(make, flag_request, records, value, variant):
    r = make()
    reads = []

    def read(requested):
        reads.append(requested)
        return records

    (d,) = r.evaluate(flag_request("u1", "flags/sticky"), [STICKY_EVAL], read).details
    assert (
        len(reads) == 1 and reads[0][0].materialization == "materializedSegments/sticky"
    )
    assert (
        d.value.number_value == value
        and d.variant == f"flags/sticky/variants/{variant}"
    )
    assert r.discards == 0


def test_lock_released_during_store_read(make, flag_request):
    r = make()
    inner = []

    def read(_):
        # Same thread: this would deadlock if the lock were still held.
        inner.extend(
            r.evaluate(
                flag_request("u2", "flags/plain"), [PLAIN_EVAL], no_records
            ).details
        )
        return [STICKY_RECORD]

    (d,) = r.evaluate(flag_request("u1", "flags/sticky"), [STICKY_EVAL], read).details
    assert d.value.number_value == 99.99 and inner[0].value.bool_value


def test_unknown_client(make, flag_request):
    r = make()
    with pytest.raises(ResolveError) as e:
        r.evaluate(flag_request("u1", "flags/plain", secret="nope"), [], no_records)
    assert e.value.code == wasm_pb.ResolveProcessResponse.Error.UNAUTHENTICATED


def test_resolve_and_deferred_apply(make, flag_request):
    sink = LogSink()
    r = make(write_logs=sink)
    resp = r.resolve(
        flag_request("u1", "flags/plain", apply=False), no_records
    ).response
    assert resp is not None and resp.resolve_token
    assert [f.variant for f in resp.resolved_flags] == ["flags/plain/variants/on"]
    r.apply_flags(
        resolver_api_pb.ApplyFlagsRequest(
            client_secret="test-secret",
            resolve_token=resp.resolve_token,
            flags=[resolver_api_pb.AppliedFlag(flag="flags/plain")],
        ).SerializeToString()
    )
    r.flush_logs()
    assert sink.assigned == 1


def test_apply_unknown_client(make):
    r = make()
    req = resolver_api_pb.ApplyFlagsRequest(client_secret="nope", resolve_token=b"x")
    with pytest.raises(ResolveError) as e:
        r.apply_flags(req.SerializeToString())
    assert e.value.code == wasm_pb.ResolveProcessResponse.Error.UNAUTHENTICATED


def test_reports_latency(make, flag_request):
    r = make()
    calls = []
    real = r._latency

    def latency(store, client_index, micros):
        calls.append((client_index, micros))
        return real(store, client_index, micros)

    r._latency = latency
    r.evaluate(flag_request("u1", "flags/sticky"), [STICKY_EVAL], no_records)
    assert len(calls) == 1 and calls[0][1] >= 0


def test_warm_unpacks_bitsets(make, flag_request):
    r = make()
    r.warm()
    r.warm()  # idempotent
    assert (
        r.evaluate(flag_request("u1", "flags/plain"), [PLAIN_EVAL], no_records)
        .details[0]
        .value.bool_value
    )


# Suspension paths: every one that doesn't resume discards the process exactly once.


def test_read_failure_discards_once(make, flag_request):
    r = make()
    r.evaluate(flag_request("u1", "flags/sticky"), [STICKY_EVAL], no_records)
    before = allocated_bytes(r)

    def read(_):
        raise OSError("store down")

    for _ in range(3):
        with pytest.raises(OSError, match="store down"):
            r.evaluate(flag_request("u1", "flags/sticky"), [STICKY_EVAL], read)
    assert r.discards == 3
    assert allocated_bytes(r) == before
    assert not r.poisoned


def test_interrupt_during_read_discards_once(make, flag_request):
    r = make()

    def read(_):
        raise KeyboardInterrupt

    with pytest.raises(KeyboardInterrupt):
        r.evaluate(flag_request("u1", "flags/sticky"), [STICKY_EVAL], read)
    assert r.discards == 1 and not r.poisoned


def test_interrupt_after_suspension_is_known_discards_once(make, flag_request):
    r = make()
    real_free, raised = r._free, []

    def free(slice_):
        if not raised:
            raised.append(1)
            raise KeyboardInterrupt
        real_free(slice_)

    r._free = (
        free  # the first free is the suspended envelope, after its process id is known
    )
    with pytest.raises(KeyboardInterrupt):
        r.evaluate(flag_request("u1", "flags/sticky"), [STICKY_EVAL], no_records)
    assert r.discards == 1 and not r.poisoned


def test_resume_alloc_failure_discards_once(make, flag_request):
    r = make(max_memory_bytes=2 << 20)
    req = flag_request("u1", "flags/sticky")
    r.evaluate(req, [STICKY_EVAL], no_records)
    before = allocated_bytes(r)
    huge = Record()
    huge.CopyFrom(STICKY_RECORD)
    huge.variant = "x" * (4 << 20)
    with pytest.raises(AllocError):
        r.evaluate(req, [STICKY_EVAL], lambda _: [huge])
    assert r.discards == 1
    assert allocated_bytes(r) == before
    assert not r.poisoned
    (d,) = r.evaluate(req, [STICKY_EVAL], lambda _: [STICKY_RECORD]).details
    assert d.variant == "flags/sticky/variants/sticky"


def test_start_alloc_failure(make, flag_request):
    r = make(max_memory_bytes=2 << 20)
    req = flag_request("u1", "flags/plain")
    req.evaluation_context.update({"big": "x" * (4 << 20)})
    with pytest.raises(AllocError):
        r.evaluate(req, [], no_records)
    assert not r.poisoned and r.discards == 0
    assert r.evaluate(
        flag_request("u1", "flags/plain"), [PLAIN_EVAL], no_records
    ).details


@pytest.mark.parametrize(
    "end, error", [("close", ClosedError), ("poison", PoisonedError)]
)
def test_no_discard_into_closed_or_poisoned(make, flag_request, end, error):
    r = make()

    def read(_):
        r.close() if end == "close" else r._poison(RuntimeError("trap elsewhere"))
        return [STICKY_RECORD]

    with pytest.raises(error):
        r.evaluate(flag_request("u1", "flags/sticky"), [STICKY_EVAL], read)
    assert r.discards == 0


# Traps, callbacks and logs.


def test_trap_poisons(make, flag_request):
    reports = []
    sink = LogSink()
    r = make(apply_filter=TRAP_FILTER, write_logs=sink, on_poison=reports.append)
    with pytest.raises(wasmtime.Trap):
        r.evaluate(flag_request("u1", "flags/plain"), [], no_records)
    assert r.poisoned and len(reports) == 1
    with pytest.raises(PoisonedError):
        r.evaluate(flag_request("u1", "flags/plain"), [], no_records)
    with pytest.raises(PoisonedError):
        r.flush_logs()
    r.close()
    assert len(reports) == 1 and sink.batches == []


def test_write_logs_payload_and_ack(make, flag_request):
    sink = LogSink()
    r = make(write_logs=sink)
    r.evaluate(flag_request("warm", "flags/plain"), [], no_records)
    r.flush_logs()
    sink.batches.clear()
    before = allocated_bytes(r)
    for i in range(200):
        r.evaluate(flag_request(f"u{i}", "flags/plain"), [], no_records)
    r.flush_logs()
    assert sink.assigned == 200
    # Each payload was acked, so the module freed its log buffers.
    assert allocated_bytes(r) == before


def test_write_logs_failure_is_reported_and_acked(make, flag_request):
    failures = []

    def write_logs(_):
        raise RuntimeError("queue gone")

    r = make(write_logs=write_logs, report_failure=failures.append)
    # Warm up first: the module allocates its log region lazily on the first event written
    # (retained, unlike the per-payload buffers), so the baseline must follow it.
    r.evaluate(flag_request("warm", "flags/plain"), [], no_records)
    r.flush_logs()
    failures.clear()
    before = allocated_bytes(r)
    r.evaluate(flag_request("u1", "flags/plain"), [], no_records)
    r.flush_logs()
    assert [str(f) for f in failures] == ["queue gone"]
    assert not r.poisoned and allocated_bytes(r) == before


def test_interrupt_in_callback_reraised_after_call(make, flag_request):
    calls = []

    def write_logs(b):
        calls.append(b)
        if len(calls) == 1:
            raise KeyboardInterrupt

    r = make(write_logs=write_logs)
    r.evaluate(flag_request("u1", "flags/plain"), [], no_records)
    with pytest.raises(KeyboardInterrupt):
        r.flush_logs()
    assert len(calls) == 1 and not r.poisoned
    r.flush_logs()  # recorded once, not re-raised again
    assert r.evaluate(
        flag_request("u2", "flags/plain"), [PLAIN_EVAL], no_records
    ).details


def test_current_time_failure_does_not_trap(make, flag_request, monkeypatch):
    failures = []
    r = make(report_failure=failures.append)

    def boom():
        raise RuntimeError("clock")

    monkeypatch.setattr(time, "time_ns", boom)
    (d,) = r.evaluate(
        flag_request("u1", "flags/plain"), [PLAIN_EVAL], no_records
    ).details
    monkeypatch.undo()
    assert d.value.bool_value and failures and not r.poisoned


# Memory.


def test_memory_cap_below_minimum(st_module):
    with pytest.raises(ValueError, match="below the module's minimum"):
        Resolver(st_module, ResolverConfig(max_memory_bytes=1))


def test_evaluate_across_memory_growth(make, flag_request):
    r = make()
    pages = r._memory.size(r._store)
    req = flag_request("u1", "flags/plain")
    req.evaluation_context.update({"big": "x" * (8 << 20)})
    (d,) = r.evaluate(req, [PLAIN_EVAL], no_records).details
    assert r._memory.size(r._store) > pages
    assert d.value.bool_value
    (d,) = r.evaluate(
        flag_request("u2", "flags/plain"), [PLAIN_EVAL], no_records
    ).details
    assert d.value.bool_value


def test_close_flushes_then_rejects(st_module, flag_request):
    sink = LogSink()
    r = Resolver(st_module, ResolverConfig(write_logs=sink))
    r.evaluate(flag_request("u1", "flags/plain"), [], no_records)
    r.close()
    r.close()
    assert sink.assigned == 1
    with pytest.raises(ClosedError):
        r.evaluate(flag_request("u1", "flags/plain"), [], no_records)


# Stress: 16 threads evaluating (plain and suspending) while generations are swapped.


def test_stress_concurrent_evaluate_and_swap(st_module, flag_request):
    threads, each = 16, 40
    sink = LogSink()

    def generation():
        return Resolver(
            st_module,
            ResolverConfig(
                write_logs=sink,
                apply_filter=dedupe_filter(APPLY_DEDUPE_PAGES),
                schema_filter=dedupe_filter(SCHEMA_DEDUPE_PAGES),
            ),
        )

    gens = [generation()]
    errors: list[BaseException] = []
    done = threading.Event()

    def worker(t: int) -> None:
        try:
            for i in range(each):
                r = gens[
                    -1
                ]  # retired generations stay open until the end, as the engine pins them
                if i % 2:
                    (d,) = r.evaluate(
                        flag_request(f"u-{t}-{i}", "flags/plain"),
                        [PLAIN_EVAL],
                        no_records,
                    ).details
                    assert d.value.bool_value
                else:
                    (d,) = r.evaluate(
                        flag_request(f"u-{t}-{i}", "flags/sticky"),
                        [STICKY_EVAL],
                        no_records,
                    ).details
                    assert d.variant == "flags/sticky/variants/fresh"
                if i % 10 == 0:
                    r.flush_logs()
        except BaseException as e:
            errors.append(e)

    def swapper() -> None:
        try:
            while not done.wait(0.01):
                new = generation()
                new.copy_filters_from(gens[-1])
                gens.append(new)
        except BaseException as e:
            errors.append(e)

    s = threading.Thread(target=swapper)
    s.start()
    workers = [threading.Thread(target=worker, args=(t,)) for t in range(threads)]
    for w in workers:
        w.start()
    for w in workers:
        w.join()
    done.set()
    s.join()
    for g in gens:
        assert g.discards == 0 and not g.poisoned
        g.close()
    assert errors == []
    assert len(gens) > 1
    assert sink.assigned == threads * each
