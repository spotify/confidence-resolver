import logging
import threading
import time

import pytest
import wasmtime
from google.protobuf import struct_pb2

from confidence._internal.engine.engine import (
    MAX_REPLACEMENTS,
    ClosedError,
    Engine,
    EngineConfig,
    NotReadyError,
    TerminalError,
)
from confidence._internal.host.filter import NEVER_SEEN, TRAP_FILTER
from confidence._internal.host.resolver import PoisonedError
from confidence.config import ExposureMode
from confidence.proto.confidence.flags.wasm.v1 import api_pb2 as wasm_pb
from confidence.proto.confidence.flags.wasm.v1 import telemetry_pb2 as telemetry_pb
from tests.testutil.backend import CDN_URL, INGEST_URL, REGISTER_URL, SECRET, Backend

PLAIN_EVAL = wasm_pb.EvaluateRequest(
    flag_key="plain.enabled", default_value=struct_pb2.Value(bool_value=False)
)
STICKY_EVAL = wasm_pb.EvaluateRequest(
    flag_key="sticky.value", default_value=struct_pb2.Value(number_value=-1)
)


def no_records(_reads):
    return []


@pytest.fixture
def backend():
    b = Backend()
    yield b
    b.client.close()


@pytest.fixture
def make(backend):
    made = []

    def make(**cfg):
        base = dict(
            client_secret=SECRET,
            encryption_key=backend.key,
            http_client=backend.client,
            cdn_url=CDN_URL,
            register_url=REGISTER_URL,
            ingest_url=INGEST_URL,
            poll_interval=0.01,
            flush_interval=3600,
            retry_interval=0.005,
            logger=logging.getLogger("confidence.test"),
        )
        e = Engine(EngineConfig(**{**base, **cfg}))
        made.append(e)
        return e

    yield make
    for e in made:
        try:
            e.close()
        except TimeoutError:
            pass


def evaluate(e: Engine, flag_request, unit: str) -> None:
    (d,) = e.evaluate(
        flag_request(unit, "flags/plain"), [PLAIN_EVAL], no_records
    ).details
    assert d.value.bool_value


def eventually(what: str, cond, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not cond():
        if time.monotonic() > deadline:
            pytest.fail(f"timed out waiting for {what}")
        time.sleep(0.005)


def tokens(b: Backend) -> dict[str, int]:
    out: dict[str, int] = {}
    for batch in b.batches():
        out[batch.token] = out.get(batch.token, 0) + 1
    return out


def assigned(b: Backend, token: str) -> int:
    return sum(
        len(fa.flags)
        for batch in b.batches()
        if batch.token == token
        for fa in wasm_pb.WriteFlagLogsRequest.FromString(batch.body).flag_assigned
    )


def reported_traps(b: Backend) -> int:
    n = 0
    for req in b.logs():
        for tel in req.telemetry:
            for p in tel.module_traps.points:
                assert list(p.labels) == [telemetry_pb.MODULE_TRAP_CAUSE_TRAP]
                n += p.delta
    return n


def test_start_evaluate_close(backend, make, basic_st_wasm, flag_request):
    backend.publish(basic_st_wasm, "tok-1", '"v1"')
    e = make()
    with pytest.raises(NotReadyError):
        evaluate(e, flag_request, "u")
    e.start(1)
    evaluate(e, flag_request, "u")
    e.close()
    assert tokens(backend).get("tok-1"), (
        "close didn't ship logs with the module's token"
    )
    with pytest.raises(ClosedError):
        evaluate(e, flag_request, "u")
    e.close()  # idempotent


def test_flush_loop_ships_logs(backend, make, basic_st_wasm, flag_request):
    backend.publish(basic_st_wasm, "tok-1", '"v1"')
    e = make(flush_interval=0.01)
    e.start(1)
    evaluate(e, flag_request, "u")
    eventually("a flushed batch", lambda: assigned(backend, "tok-1") == 1)


def test_swap_under_load(backend, make, basic_st_wasm, flag_request):
    backend.publish(basic_st_wasm, "tok-0", '"v0"')
    e = make()
    e.start(1)
    stop = threading.Event()
    failures: list[BaseException] = []
    done = [0] * 8

    def worker(n):
        i = 0
        while not stop.is_set():
            try:
                evaluate(e, flag_request, f"u-{n}-{i}")
            except BaseException as err:
                failures.append(err)
            i += 1
        done[n] = i

    threads = [threading.Thread(target=worker, args=(n,)) for n in range(8)]
    for t in threads:
        t.start()
    swaps = 5
    for i in range(1, swaps + 1):
        before = e._current
        backend.publish(basic_st_wasm, f"tok-{i}", f'"v{i}"')
        eventually("swap", lambda: e._current is not before)
    evaluate(e, flag_request, "last")  # the last generation has logs to ship
    stop.set()
    for t in threads:
        t.join()
    e.close()
    assert not failures, f"{len(failures)} of {sum(done)} evaluations failed"
    got = tokens(backend)
    for i in range(swaps + 1):
        assert got.get(f"tok-{i}"), f"no logs from generation {i}: {got}"


def test_broken_module_keeps_current_and_is_refetched(
    backend, make, basic_st_wasm, flag_request
):
    backend.publish(basic_st_wasm, "tok-good", '"good"')
    e = make()
    e.start(1)
    good = e._current
    backend.publish(b"not wasm", "tok-bad", '"bad"')
    # Every poll stays conditional on the good ETag: the broken one is never accepted.
    eventually("refetches", lambda: backend.if_none_match()[-3:] == ['"good"'] * 3)
    assert e._current is good
    evaluate(e, flag_request, "u")


def test_startup_retries_until_published(backend, make, basic_st_wasm, flag_request):
    def publish_later():
        eventually("a few attempts", lambda: len(backend.if_none_match()) >= 3)
        backend.publish(basic_st_wasm, "tok", '"v"')

    t = threading.Thread(target=publish_later)
    t.start()
    e = make()
    e.start(5)
    t.join()
    assert backend.registrations == 1
    evaluate(e, flag_request, "u")


@pytest.mark.parametrize(
    "setup, cfg",
    [
        (lambda b, wasm: b.set_status(403), {}),
        (lambda b, wasm: b.publish(b"not wasm", "tok", '"v"'), {}),
        (lambda b, wasm: b.publish(wasm, "tok", '"v"'), {"max_memory_bytes": 1}),
        (lambda b, wasm: b.publish(wasm, "tok", '"v"'), {"encryption_key": bytes(32)}),
    ],
    ids=["forbidden", "invalid module", "memory cap below minimum", "wrong key"],
)
def test_terminal_startup(backend, make, basic_st_wasm, setup, cfg):
    setup(backend, basic_st_wasm)
    e = make(**cfg)
    start = time.monotonic()
    with pytest.raises(TerminalError):
        e.start(5)
    assert time.monotonic() - start < 1, "a terminal error was retried"
    eventually("the loops to stop", lambda: not any(t.is_alive() for t in e._loops))


def test_timeout_then_ready(backend, make, basic_st_wasm, flag_request):
    backend.set_status(503)
    ready = threading.Event()
    e = make(on_ready=ready.set)
    with pytest.raises(TimeoutError):
        e.start(0.03)
    assert not ready.is_set()
    backend.publish(basic_st_wasm, "tok", '"v"')
    assert ready.wait(5), "on_ready not called"
    evaluate(e, flag_request, "u")


def test_not_modified_is_quiet(backend, make, basic_st_wasm, caplog):
    backend.publish(basic_st_wasm, "tok", '"v"')
    e = make()
    e.start(1)
    caplog.set_level(logging.DEBUG, logger="confidence.test")
    eventually("polls", lambda: backend.if_none_match().count('"v"') >= 3)
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]


@pytest.mark.parametrize(
    "mode, want",
    [(ExposureMode.DEDUPLICATED, 1), (ExposureMode.ALL, 2), (ExposureMode.NONE, 0)],
)
def test_exposure_mode(backend, make, basic_st_wasm, flag_request, mode, want):
    backend.publish(basic_st_wasm, "tok", '"v"')
    e = make(exposure_mode=mode)
    e.start(1)
    evaluate(e, flag_request, "u")
    evaluate(e, flag_request, "u")
    e.close()
    assert assigned(backend, "tok") == want


def test_dedupe_history_survives_swap(backend, make, basic_st_wasm, flag_request):
    backend.publish(basic_st_wasm, "tok-1", '"v1"')
    e = make()
    e.start(1)
    evaluate(e, flag_request, "u1")
    before = e._current
    backend.publish(basic_st_wasm, "tok-2", '"v2"')
    eventually("swap", lambda: e._current is not before)
    evaluate(e, flag_request, "u1")
    evaluate(e, flag_request, "u2")
    e.close()
    assert assigned(backend, "tok-1") == 1
    assert assigned(backend, "tok-2") == 1, "u1 was exposed again after the swap"


def test_close_deadline_with_read_in_flight(backend, make, basic_st_wasm, flag_request):
    backend.publish(basic_st_wasm, "tok-1", '"v1"')
    e = make()
    e.start(1)
    entered, release = threading.Event(), threading.Event()
    result: list = []

    def read(_reads):
        entered.set()
        release.wait()
        return []

    def run():
        try:
            result.append(
                e.evaluate(flag_request("u", "flags/sticky"), [STICKY_EVAL], read)
            )
        except BaseException as err:
            result.append(err)

    t = threading.Thread(target=run)
    t.start()
    assert entered.wait(5)

    start = time.monotonic()
    with pytest.raises(TimeoutError):
        e.close(timeout=0.02)
    assert time.monotonic() - start < 1
    with pytest.raises(ClosedError):
        evaluate(e, flag_request, "u")

    release.set()
    t.join()
    assert result[0].details[0].value.number_value == 1.0
    eventually("the retired generation's logs", lambda: tokens(backend).get("tok-1"))


def test_trapped_generation_is_rebuilt(backend, make, basic_st_wasm, flag_request):
    backend.publish(basic_st_wasm, "tok", '"v1"')
    e = make()
    e._apply_filter = TRAP_FILTER
    e.start(5)
    first = e._current
    with pytest.raises(wasmtime.Trap):
        evaluate(e, flag_request, "u1")
    eventually("a new generation", lambda: e._current not in (None, first))
    rebuilt = e._current
    assert first.resolver.poisoned and not rebuilt.resolver.poisoned
    assert rebuilt.module is first.module
    eventually("the poisoned generation retired", lambda: e._retirements == 0)
    assert first.resolver._closed


def test_trap_reported_with_next_logs(backend, make, basic_st_wasm, flag_request):
    backend.publish(basic_st_wasm, "tok", '"v1"')
    e = make()
    e._apply_filter = TRAP_FILTER
    e.start(5)
    first = e._current
    e._apply_filter = NEVER_SEEN  # the rebuilt generation doesn't trap
    with pytest.raises(wasmtime.Trap):
        evaluate(e, flag_request, "u1")
    eventually("a new generation", lambda: e._current not in (None, first))
    for _ in range(2):
        evaluate(e, flag_request, "u1")
        e._flush()
    eventually("two batches", lambda: len(backend.batches()) >= 2)
    assert reported_traps(backend) == 1


def test_module_that_keeps_trapping_is_given_up(
    backend, make, basic_st_wasm, flag_request
):
    backend.publish(basic_st_wasm, "tok", '"v1"')
    e = make()
    e._apply_filter = TRAP_FILTER
    e.start(5)
    for _ in range(MAX_REPLACEMENTS):
        g = e._current
        with pytest.raises(wasmtime.Trap):
            evaluate(e, flag_request, "u1")
        eventually("a replacement", lambda: e._current is not g)
    last = e._current
    with pytest.raises(wasmtime.Trap):
        evaluate(e, flag_request, "u1")
    eventually(
        "the traps reported", lambda: reported_traps(backend) == MAX_REPLACEMENTS + 1
    )
    assert e._current is last and last.resolver.poisoned
    with pytest.raises(PoisonedError):
        evaluate(e, flag_request, "u1")

    # A new module is installed and gets replacements of its own.
    backend.publish(basic_st_wasm, "tok", '"v2"')
    eventually("the new module", lambda: e._current is not last)
    fresh = e._current
    with pytest.raises(wasmtime.Trap):
        evaluate(e, flag_request, "u1")
    eventually("a replacement", lambda: e._current is not fresh)


def test_no_secrets_in_logs_or_errors(backend, make, basic_st_wasm, caplog):
    caplog.set_level(logging.DEBUG)
    backend.set_status(503)
    e = make(encryption_key=bytes(range(32)))
    with pytest.raises(TimeoutError) as timeout:
        e.start(0.02)
    # After startup, a module that fails to decrypt is logged rather than raised.
    backend.publish(basic_st_wasm, "secret-log-token", '"v"')
    eventually("the decrypt failure", lambda: "decrypt" in caplog.text)
    text = caplog.text + str(timeout.value) + repr(e._cfg)
    for s in (SECRET, "secret-log-token", bytes(range(32)).hex(), backend.hex_key):
        assert s not in text


def test_close_with_a_slow_poll_still_flushes_logs(
    backend, make, basic_st_wasm, flag_request
):
    backend.publish(basic_st_wasm, "tok-1", '"v1"')
    e = make()
    e.start(1)
    evaluate(e, flag_request, "u")
    gate = threading.Event()
    backend.cdn_gate = gate  # the next poll hangs inside its fetch
    time.sleep(0.1)
    try:
        e.close(timeout=1)  # no "in flight" error: nothing was in flight
    finally:
        gate.set()
    assert [b.token for b in backend.batches()] == ["tok-1"]


def test_close_during_a_swap_still_flushes_the_old_generation(
    backend, make, basic_st_wasm, flag_request, monkeypatch
):
    backend.publish(basic_st_wasm, "tok-0", '"v0"')
    e = make()
    e.start(1)
    evaluate(e, flag_request, "u0")  # buffered in generation 0, flushed when it retires
    published, release = threading.Event(), threading.Event()
    accept = e._fetcher.accept

    def slow_accept(etag):
        published.set()  # generation 1 is current, generation 0 not yet being retired
        release.wait(5)
        accept(etag)

    monkeypatch.setattr(e._fetcher, "accept", slow_accept)
    backend.publish(basic_st_wasm, "tok-1", '"v1"')
    assert published.wait(5)
    threading.Timer(0.3, release.set).start()
    e.close(5)
    assert assigned(backend, "tok-0") == 1
