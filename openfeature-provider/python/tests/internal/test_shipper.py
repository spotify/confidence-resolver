import threading
import time

import httpx

from confidence._internal.ingest.shipper import Shipper
from tests.testutil.backend import FALLBACK_URL, INGEST_URL, Backend


def make_shipper(backend: Backend, **kw) -> Shipper:
    return Shipper(backend.client, url=INGEST_URL, backoff=0.001, **kw)


def log_token(account: str) -> str:
    """A bare Ed25519-shaped JWT whose signed `sub` claim names the account."""
    import base64
    import json

    payload = (
        base64.urlsafe_b64encode(
            json.dumps({"sub": account, "scope": "logs:write"}).encode()
        )
        .decode()
        .rstrip("=")
    )
    return f"eyJhbGciOiJFZDI1NTE5IiwidHlwIjoiSldUIn0.{payload}.c2lnbmF0dXJl"


def make_two_dest_shipper(backend: Backend, **kw) -> Shipper:
    """A shipper with the Cloudflare ingestor fallback configured.

    The fallback engages for batches whose log token carries the account's `sub`
    claim; tests that need it enqueue a token from `log_token`.
    """
    return Shipper(
        backend.client,
        url=INGEST_URL,
        fallback_url=FALLBACK_URL,
        client_secret="s3cret",
        backoff=0.001,
        **kw,
    )


def test_ships_verbatim_with_token():
    b = Backend()
    s = make_shipper(b)
    assert s.enqueue(b"payload", "tok")
    assert s.close(5)
    assert [(x.token, x.body) for x in b.batches()] == [("tok", b"payload")]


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


def test_falls_back_after_primary_exhausts_retries():
    b = Backend()
    b.fail_ingest(500, 500, 500)
    s = make_two_dest_shipper(b)
    s.enqueue(b"batch-1", log_token("acc-1"))
    assert s.close(5)
    assert b.batches() == []
    fb = b.fallback_batches()
    assert len(fb) == 1
    assert fb[0].auth == "ClientSecret s3cret"
    assert fb[0].account_id == "acc-1"
    assert fb[0].body == b"batch-1"
    assert s.failed == 0


def test_fallback_retries_then_succeeds():
    b = Backend()
    b.fail_ingest(500, 500, 500)
    b.fail_fallback(503, 503)
    s = make_two_dest_shipper(b)
    s.enqueue(b"x", log_token("acc-1"))
    assert s.close(5)
    assert len(b.fallback_batches()) == 1 and s.failed == 0


def test_non_retryable_primary_still_falls_back():
    b = Backend()
    b.fail_ingest(400)
    s = make_two_dest_shipper(b)
    s.enqueue(b"x", log_token("acc-1"))
    assert s.close(5)
    assert len(b.fallback_batches()) == 1 and s.failed == 0


def test_no_fallback_when_token_has_no_account():
    b = Backend()
    b.fail_ingest(500, 500, 500)
    errors: list[str] = []
    s = make_two_dest_shipper(b, report=errors.append)
    s.enqueue(b"x", "t")  # not a JWT: no account to attribute the batch to
    assert s.close(5)
    assert b.fallback_batches() == [] and s.failed == 1 and len(errors) == 1


def test_both_destinations_fail_counts_once():
    b = Backend()
    b.fail_ingest(500, 500, 500)
    b.fail_fallback(500, 500, 500)
    errors: list[str] = []
    s = make_two_dest_shipper(b, report=errors.append)
    s.enqueue(b"x", log_token("acc-1"))
    assert s.close(5)
    assert s.failed == 1 and len(errors) == 1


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


def test_abandoned_delivery_skips_fallback_and_queued_batches():
    release, entered = threading.Event(), threading.Event()
    calls = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(str(req.url))
        entered.set()
        release.wait(5)
        return httpx.Response(503)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        s = Shipper(client, url=INGEST_URL, client_secret="test")
        s.enqueue(b"1", "t")
        assert entered.wait(5)
        s.enqueue(b"2", "t")
        assert not s.close(0)
        release.set()
        assert s.close(5)
        assert calls == [INGEST_URL]
        assert s.failed == 2


def test_close_honours_deadline():
    release, entered = threading.Event(), threading.Event()
    s = Shipper(blocking_client(release, entered), url=INGEST_URL)
    s.enqueue(b"1", "t")
    assert entered.wait(5)
    start = time.monotonic()
    assert not s.close(0.1)
    assert time.monotonic() - start < 2
    release.set()
