"""Forwards serialized WriteFlagLogsRequests to the Confidence flag-log ingestion API."""

import collections
import threading
from collections.abc import Callable

import httpx
from google.protobuf.timestamp_pb2 import Timestamp

from confidence.proto.confidence.flags.wasm.v1 import api_pb2 as wasm_pb2

DEFAULT_URL = "https://ingestion.confidence.dev/v1/flagLogs:write"
ATTEMPT_TIMEOUT = 5.0
MAX_ATTEMPTS = 3
QUEUE_SIZE = 64


class _Retryable(Exception):
    pass


def _send_time() -> bytes:
    """The encoding of a WriteFlagLogsRequest holding only the host's clock at send."""
    ts = Timestamp()
    ts.GetCurrentTime()
    return wasm_pb2.WriteFlagLogsRequest(send_time=ts).SerializeToString()


class Shipper:
    """Sends batches from a bounded queue on one worker thread.

    enqueue() never blocks, because it runs inside a wasm call. Batches the queue can't hold are
    dropped and counted.
    """

    def __init__(
        self,
        client: httpx.Client,
        url: str | None = None,
        queue_size: int = QUEUE_SIZE,
        backoff: float = 0.2,
        report: Callable[[str], None] | None = None,
    ) -> None:
        self._client = client
        self._url = url or DEFAULT_URL
        self._queue_size = queue_size
        self._backoff = backoff
        self._report = report or (lambda _msg: None)
        self._queue: collections.deque[tuple[bytes, str]] = collections.deque()
        self._cond = threading.Condition()
        self._closed = False
        self._abandoned = threading.Event()
        self.dropped = 0
        self.failed = 0
        self._worker = threading.Thread(
            target=self._run, name="confidence-flag-log-shipper", daemon=True
        )
        self._worker.start()

    def enqueue(self, body: bytes, token: str) -> bool:
        """Queues body for delivery. False if dropped: queue full or shipper closed."""
        with self._cond:
            if self._closed or len(self._queue) >= self._queue_size:
                self.dropped += 1
                return False
            self._queue.append((body, token))
            self._cond.notify()
            return True

    def close(self, timeout: float) -> bool:
        """Stops accepting batches and waits for the queue to drain. False on timeout."""
        with self._cond:
            self._closed = True
            self._cond.notify_all()
        self._worker.join(timeout)
        if self._worker.is_alive():
            self._abandoned.set()
            return False
        return True

    def _run(self) -> None:
        while True:
            with self._cond:
                while not self._queue and not self._closed:
                    self._cond.wait()
                if not self._queue:
                    return
                body, token = self._queue.popleft()
            try:
                self._send(body, token)
            except Exception as e:
                self.failed += 1
                self._report(str(e))

    def _send(self, body: bytes, token: str) -> None:
        for attempt in range(MAX_ATTEMPTS):
            if attempt and self._abandoned.wait(self._backoff * (1 << (attempt - 1))):
                raise RuntimeError("flag logs: shutdown before delivery")
            try:
                self._post(body, token)
                return
            except _Retryable as e:
                last = e
        raise RuntimeError(str(last))

    def _post(self, body: bytes, token: str) -> None:
        # Every attempt, retries included, carries the host's send time on the same
        # WriteFlagLogsRequest the batch encodes (protobuf concatenation): ingestion compares it
        # with its receive time to correct host clock skew on event times.
        try:
            resp = self._client.post(
                self._url,
                content=body + _send_time(),
                headers={
                    "Content-Type": "application/x-protobuf",
                    "Authorization": f"Bearer {token}",
                },
                timeout=ATTEMPT_TIMEOUT,
                follow_redirects=False,
            )
        except httpx.HTTPError as e:
            raise _Retryable(f"flag logs: {type(e).__name__}") from None
        status = resp.status_code
        if status < 300:
            return
        if status == 429 or status >= 500:
            raise _Retryable(f"flag logs: HTTP {status}")
        raise RuntimeError(f"flag logs rejected: HTTP {status}")
