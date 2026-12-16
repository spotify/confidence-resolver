"""A fake Confidence backend (module CDN, registration, ingestion) on httpx.MockTransport."""

import os
import threading
from dataclasses import dataclass

import httpx
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from confidence.proto.confidence.flags.resolver.v1 import internal_api_pb2
from confidence.proto.confidence.flags.wasm.v1 import api_pb2, client_module_pb2

SECRET = "test-secret"
CDN_URL = "http://cdn.test"
REGISTER_URL = "http://register.test/v1/profile:register"
INGEST_URL = "http://ingest.test/v1/flagLogs:write"
FALLBACK_URL = "http://fallback.test/v1/flagLogs:ingest"


@dataclass
class Batch:
    token: str
    body: bytes


@dataclass
class FallbackBatch:
    auth: str
    account_id: str
    body: bytes


class Backend:
    """Serves one encrypted module and records flag-log batches."""

    def __init__(self) -> None:
        self.key = AESGCM.generate_key(bit_length=256)
        self._lock = threading.Lock()
        self._status = 404
        self._module = b""
        self._etag = ""
        self._if_none_match: list[str] = []
        self._batches: list[Batch] = []
        self._ingest_statuses: list[int] = []
        self._fallback_batches: list[FallbackBatch] = []
        self._fallback_statuses: list[int] = []
        self.registrations = 0
        # When set, CDN requests wait on it (up to 10 s) before answering.
        self.cdn_gate: threading.Event | None = None
        self.client = httpx.Client(transport=httpx.MockTransport(self._handle))

    @property
    def hex_key(self) -> str:
        return self.key.hex()

    def publish(self, wasm: bytes, token: str, etag: str) -> None:
        plain = client_module_pb2.ClientModule(
            module=wasm, log_token=token
        ).SerializeToString()
        nonce = os.urandom(12)
        with self._lock:
            self._status = 200
            self._module = nonce + AESGCM(self.key).encrypt(nonce, plain, None)
            self._etag = etag

    def set_status(self, status: int) -> None:
        with self._lock:
            self._status = status

    def fail_ingest(self, *statuses: int) -> None:
        """Answers the next ingest requests with these statuses, then 200."""
        with self._lock:
            self._ingest_statuses = list(statuses)

    def fail_fallback(self, *statuses: int) -> None:
        """Answers the next Cloudflare ingestor requests with these statuses, then 200."""
        with self._lock:
            self._fallback_statuses = list(statuses)

    def fallback_batches(self) -> list[FallbackBatch]:
        with self._lock:
            return list(self._fallback_batches)

    def if_none_match(self) -> list[str]:
        with self._lock:
            return list(self._if_none_match)

    def batches(self) -> list[Batch]:
        with self._lock:
            return list(self._batches)

    def logs(self) -> list[api_pb2.WriteFlagLogsRequest]:
        out = []
        for b in self.batches():
            req = api_pb2.WriteFlagLogsRequest()
            req.ParseFromString(b.body)
            out.append(req)
        return out

    def _handle(self, request: httpx.Request) -> httpx.Response:
        host, path = request.url.host, request.url.path
        if host == "register.test":
            with self._lock:
                self.registrations += 1
            return httpx.Response(200)
        if host == "ingest.test":
            with self._lock:
                if self._ingest_statuses:
                    return httpx.Response(self._ingest_statuses.pop(0))
                token = request.headers.get("Authorization", "").removeprefix("Bearer ")
                self._batches.append(Batch(token, request.content))
            return httpx.Response(200)
        if host == "fallback.test":
            with self._lock:
                if self._fallback_statuses:
                    return httpx.Response(self._fallback_statuses.pop(0))
                wrapped = internal_api_pb2.IngestFlagLogsRequest()
                wrapped.ParseFromString(request.content)
                self._fallback_batches.append(
                    FallbackBatch(
                        request.headers.get("Authorization", ""),
                        wrapped.account_id,
                        wrapped.batch,
                    )
                )
            return httpx.Response(200)
        if host == "cdn.test" and path.startswith("/modules/"):
            gate = self.cdn_gate
            if gate is not None:
                gate.wait(10)
            with self._lock:
                inm = request.headers.get("If-None-Match", "")
                self._if_none_match.append(inm)
                if self._status != 200:
                    return httpx.Response(self._status)
                if inm and inm == self._etag:
                    return httpx.Response(304)
                return httpx.Response(
                    200, content=self._module, headers={"ETag": self._etag}
                )
        return httpx.Response(500, text=f"unexpected request: {request.url}")
