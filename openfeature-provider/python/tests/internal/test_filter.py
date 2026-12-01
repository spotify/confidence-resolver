import pytest
import wasmtime

from confidence._internal.host.filter import (
    ALWAYS_SEEN,
    APPLY_DEDUPE_PAGES,
    NEVER_SEEN,
    SCHEMA_DEDUPE_PAGES,
    TRAP_FILTER,
    copy_filter_memory,
    dedupe_filter,
    link_filter,
)
from confidence._internal.host.module import ENGINE
from confidence._internal.host.resolver import PoisonedError, Resolver, ResolverConfig
from confidence.proto.confidence.flags.wasm.v1 import api_pb2 as wasm_pb


def linked(f):
    """Instantiates f in a fresh Store; returns (store, linked filter, seen)."""
    store = wasmtime.Store(ENGINE)
    linker = wasmtime.Linker(ENGINE)
    lf = link_filter(store, linker, "apply_filter", f)
    seen = linker.get(store, "apply_filter", "seen")
    return store, lf, lambda key: seen(store, key)


@pytest.mark.parametrize("f, want", [(NEVER_SEEN, 0), (ALWAYS_SEEN, 1)])
def test_constant_filters(f, want):
    _, lf, seen = linked(f)
    assert lf.memory is None
    assert seen(1) == want and seen(1) == want


def test_trap_filter_traps():
    _, _, seen = linked(TRAP_FILTER)
    with pytest.raises(wasmtime.Trap):
        seen(1)


def test_dedupe_filter():
    _, lf, seen = linked(dedupe_filter(APPLY_DEDUPE_PAGES))
    assert lf.memory is not None
    assert [seen(42), seen(42), seen(0), seen(0), seen(-1)] == [0, 1, 0, 1, 0]


def test_copy_carries_history_to_another_store():
    src_store, src, src_seen = linked(dedupe_filter(SCHEMA_DEDUPE_PAGES))
    assert src_seen(7) == 0
    dst_store, dst, dst_seen = linked(dedupe_filter(SCHEMA_DEDUPE_PAGES))
    copy_filter_memory(src_store, src, dst_store, dst)
    assert dst_seen(7) == 1
    assert dst_seen(8) == 0


def test_copy_rejects_size_mismatch():
    src_store, src, _ = linked(dedupe_filter(SCHEMA_DEDUPE_PAGES))
    dst_store, dst, _ = linked(dedupe_filter(APPLY_DEDUPE_PAGES))
    with pytest.raises(ValueError):
        copy_filter_memory(src_store, src, dst_store, dst)


class LogSink:
    def __init__(self):
        self.assigned = 0

    def __call__(self, b: bytes) -> None:
        req = wasm_pb.WriteFlagLogsRequest.FromString(b)
        self.assigned += sum(len(fa.flags) for fa in req.flag_assigned)


def generation(st_module):
    sink = LogSink()
    cfg = ResolverConfig(
        write_logs=sink,
        apply_filter=dedupe_filter(APPLY_DEDUPE_PAGES),
        schema_filter=dedupe_filter(SCHEMA_DEDUPE_PAGES),
    )
    return Resolver(st_module, cfg), sink


def assigned(r, sink, req) -> int:
    before = sink.assigned
    r.evaluate(req, [], lambda _: [])
    r.flush_logs()
    return sink.assigned - before


def test_resolver_copy_keeps_dedupe_across_generations(st_module, flag_request):
    old, old_sink = generation(st_module)
    assert assigned(old, old_sink, flag_request("u1", "flags/plain")) == 1

    fresh, fresh_sink = generation(st_module)
    assert (
        assigned(fresh, fresh_sink, flag_request("u1", "flags/plain")) == 1
    )  # no copy, no history

    new, new_sink = generation(st_module)
    new.copy_filters_from(old)
    old.close()
    assert assigned(new, new_sink, flag_request("u1", "flags/plain")) == 0
    assert assigned(new, new_sink, flag_request("u2", "flags/plain")) == 1


def test_copy_from_poisoned_generation_refused(st_module):
    old, _ = generation(st_module)
    old._poison(RuntimeError("trap"))
    new, _ = generation(st_module)
    with pytest.raises(PoisonedError):
        new.copy_filters_from(old)
