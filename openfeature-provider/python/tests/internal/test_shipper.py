import threading
import time

import httpx

from confidence._internal.ingest.shipper import Shipper
from confidence.proto.confidence.flags.wasm.v1 import api_pb2 as wasm_pb2
from tests.testutil.backend import INGEST_URL, Backend


def make_shipper(backend: Backend, **kw) -> Shipper:
    return Shipper(backend.client, url=INGEST_URL, backoff=0.001, **kw)


def test_ships_with_send_time():
    # The batch rides on the same WriteFlagLogsRequest as the send time (protobuf
    # concatenation), stamped at each attempt so ingestion can correct host clock skew.
    b = Backend()
    s = make_shipper(b)
    before = time.time()
    assert s.enqueue(wasm_pb2.WriteFlagLogsRequest().SerializeToString(), "tok")
    assert s.close(5)
    (batch,) = b.batches()
    assert batch.token == "tok"
    req = wasm_pb2.WriteFlagLogsRequest.FromString(batch.body)
    sent = req.send_time.ToMilliseconds() / 1000
    assert (
        before - 0.01 <= sent <= time.time() + 0.01
    )  # Timestamp is millisecond-quantized


def test_retries_on_429_and_5xx_then_succeeds():
    b = Backend()
    b.fail_ingest(503, 429)
    s = make_shipper(b)
    s.enqueue(b"x", "tok")
    assert s.close(5)
    assert len(b.batches()) == 1
    assert s.failed == 0


def test_gives_up_after_three_attempts():
    b = Backend()
    b.fail_ingest(500, 500, 500)
    errors: list[str] = []
    s = make_shipper(b, report=errors.append)
    s.enqueue(b"x", "tok")
    assert s.close(5)
    assert b.batches() == [] and s.failed == 1 and len(errors) == 1


def test_rejection_is_not_retried():
    b = Backend()
    b.fail_ingest(400, 400)
    s = make_shipper(b)
    s.enqueue(b"x", "tok")
    assert s.close(5)
    assert s.failed == 1
    b.fail_ingest()  # the second 400 was never consumed, so nothing was retried
    s2 = make_shipper(b)
    s2.enqueue(b"y", "tok")
    assert s2.close(5)
    assert len(b.batches()) == 1


def blocking_client(release: threading.Event, entered: threading.Event) -> httpx.Client:
    def handler(req: httpx.Request) -> httpx.Response:
        entered.set()
        release.wait(10)
        return httpx.Response(200)

    return httpx.Client(transport=httpx.MockTransport(handler))


def test_full_queue_drops_without_blocking():
    release, entered = threading.Event(), threading.Event()
    s = Shipper(blocking_client(release, entered), url=INGEST_URL, queue_size=2)
    s.enqueue(b"1", "t")
    assert entered.wait(5)  # worker holds batch 1; the queue is empty
    start = time.monotonic()
    results = [s.enqueue(bytes([i]), "t") for i in range(5)]
    assert time.monotonic() - start < 1
    assert results == [True, True, False, False, False]
    assert s.dropped == 3
    release.set()
    assert s.close(5)


def test_enqueue_after_close_is_dropped():
    s = make_shipper(Backend())
    assert s.close(5)
    assert not s.enqueue(b"x", "t")
    assert s.dropped == 1


def test_close_honours_deadline():
    release, entered = threading.Event(), threading.Event()
    s = Shipper(blocking_client(release, entered), url=INGEST_URL)
    s.enqueue(b"1", "t")
    assert entered.wait(5)
    start = time.monotonic()
    assert not s.close(0.1)
    assert time.monotonic() - start < 2
    release.set()
