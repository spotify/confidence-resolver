"""Forwards serialized WriteFlagLogsRequests to the Confidence flag-log ingestion API."""

import collections
import threading
from collections.abc import Callable

import httpx

DEFAULT_URL = "https://ingestion.confidence.dev/v1/flagLogs:write"
DEFAULT_FALLBACK_URL = (
    "https://epx-flags-logs.experimentation-platform.workers.dev/v1/flagLogs:ingest"
)


ATTEMPT_TIMEOUT = 5.0
MAX_ATTEMPTS = 3
QUEUE_SIZE = 64


class _Retryable(Exception):
    pass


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
        fallback_url: str | None = None,
    ) -> None:
        self._client = client
        self._url = url or DEFAULT_URL
        self._queue_size = queue_size
        self._backoff = backoff
        self._report = report or (lambda _msg: None)
        # The Cloudflare ingestor fallback: tried after a retryable primary failure, with
        # the same request and the same log token as the primary.
        self._fallback_url = fallback_url or DEFAULT_FALLBACK_URL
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
        try:
            self._deliver(body, f"Bearer {token}", self._url)
            return
        except Exception as primary_error:
            # A non-retryable status means the batch or token is bad, not that the host
            # is down: resending it elsewhere does not help.
            if not isinstance(primary_error, _Retryable) or self._abandoned.is_set():
                raise
            primary_message = str(primary_error)
        # The primary failed retryably: try the Cloudflare ingestor with the same request
        # and the same log token, with the same retry budget. The except name is cleared on
        # block exit, so the primary error's message was captured above.
        try:
            self._deliver(body, f"Bearer {token}", self._fallback_url)
        except Exception as fallback_error:
            raise RuntimeError(
                f"flag logs: primary and fallback both failed "
                f"({primary_message}; {fallback_error})"
            ) from fallback_error

    def _deliver(self, body: bytes, auth: str, url: str) -> None:
        last: Exception
        for attempt in range(MAX_ATTEMPTS):
            delay = self._backoff * (1 << (attempt - 1)) if attempt else 0
            if self._abandoned.wait(delay):
                raise RuntimeError("flag logs: shutdown before delivery")
            try:
                self._post(body, auth, url)
                return
            except _Retryable as e:
                last = e
        raise last

    def _post(self, body: bytes, auth: str, url: str) -> None:
        try:
            resp = self._client.post(
                url,
                content=body,
                headers={
                    "Content-Type": "application/x-protobuf",
                    "Authorization": auth,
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
