"""Fetches and decrypts a credential's compiled flag module from the Confidence module CDN."""

import hashlib
import json
import threading
import time
from dataclasses import dataclass, field
from typing import Optional

import httpx
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from confidence.proto.confidence.flags.wasm.v1 import client_module_pb2

DEFAULT_BASE_URL = "https://confidence-resolver-module-cdn.spotifycdn.com"
DEFAULT_FALLBACK_BASE_URL = "https://resolver.confidence.dev"
DEFAULT_REGISTRATION_URL = "https://resolver.confidence.dev/v1/profile:register"
FETCH_TIMEOUT = 30.0
REGISTRATION_TIMEOUT = 10.0

_NONCE_SIZE = 12
_TAG_SIZE = 16


@dataclass(frozen=True)
class Module:
    """A decrypted ClientModule. The wasm embeds the client secret: never log or persist it."""

    wasm: bytes = field(repr=False)
    log_token: str = field(repr=False)
    etag: str = ""


class NotModifiedError(Exception):
    """The module is unchanged since the last accepted ETag."""


class NotPublishedError(Exception):
    """No module exists for this credential (yet). Retryable."""


class RetryableError(Exception):
    """A transient failure: transport error, 408, 429 or 5xx."""


class TerminalError(Exception):
    """A failure that retrying won't fix, such as a rejected credential or an undecryptable artifact."""


def parse_key(hex_key: str) -> bytes:
    """Validates a hex-encoded AES-256 key. The error never includes the key."""
    if len(hex_key) != 64:
        raise ValueError("encryption key must be 64 hexadecimal characters")
    try:
        return bytes.fromhex(hex_key)
    except ValueError:
        raise ValueError("encryption key must be hexadecimal") from None


class Fetcher:
    """Polls one credential's module, using ETags for conditional requests."""

    def __init__(
        self,
        client_secret: str,
        key: bytes,
        profile: str,
        client: httpx.Client,
        base_url: str | None = None,
        registration_url: str | None = None,
        timeout: float = FETCH_TIMEOUT,
    ) -> None:
        digest = hashlib.sha256(client_secret.encode()).hexdigest()
        self._path = f"/modules/{digest}/{profile.lower()}.wasm.enc"
        is_default_cdn = base_url is None or base_url.rstrip("/") == DEFAULT_BASE_URL
        base = (base_url or DEFAULT_BASE_URL).rstrip("/")
        self._url = f"{base}{self._path}"
        self._fallback_url = (
            f"{DEFAULT_FALLBACK_BASE_URL}{self._path}" if is_default_cdn else None
        )
        self._aead = AESGCM(key)
        self._client = client
        self._client_secret = client_secret
        self._registration_url = registration_url or DEFAULT_REGISTRATION_URL
        self._registration_body = json.dumps({"profile": profile}).encode()
        self._timeout = timeout
        self._lock = threading.Lock()
        self._etag = ""
        self._registered = False

    def fetch(self, timeout: Optional[float] = None) -> Module:
        """Downloads and decrypts the module.

        Raises NotModifiedError when it matches the last accepted ETag. Call accept() once the
        module is installed, so a module that fails to install is fetched again.
        """
        budget = self._timeout if timeout is None else timeout
        deadline = time.monotonic() + budget
        fallback_url = self._fallback_url
        primary_timeout = max(0.001, budget / 2.0) if fallback_url else budget

        with self._lock:
            try:
                return self._fetch_primary(timeout=primary_timeout)
            except (NotModifiedError, NotPublishedError, TerminalError):
                raise
            except RetryableError:
                if not fallback_url:
                    raise
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RetryableError("module CDN: poll budget exceeded") from None
                return self._fetch_fallback(fallback_url, deadline=deadline)

    def _fetch_primary(self, timeout: float) -> Module:
        headers = {"If-None-Match": self._etag} if self._etag else {}
        try:
            resp = self._client.get(
                self._url,
                headers=headers,
                timeout=timeout,
                follow_redirects=False,
            )
        except httpx.HTTPError as e:
            raise RetryableError(f"module CDN: {type(e).__name__}") from None
        status = resp.status_code
        if status == 404:
            self._on_missing()
        if status == 304:
            raise NotModifiedError()
        if status in (408, 429) or status >= 500:
            raise RetryableError(f"module CDN: HTTP {status}")
        if status != 200:
            raise TerminalError(f"module CDN: HTTP {status}")
        cm = self._decrypt(resp.content)
        return Module(cm.module, cm.log_token, resp.headers.get("ETag", ""))

    def _fetch_fallback(self, fallback_url: str, deadline: float) -> Module:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RetryableError(
                "module fallback: poll budget exceeded before route request"
            )

        headers = {"If-None-Match": self._etag} if self._etag else {}
        try:
            resp = self._client.get(
                fallback_url,
                headers=headers,
                timeout=remaining,
                follow_redirects=False,
            )
        except httpx.HTTPError as e:
            raise RetryableError(f"module fallback route: {type(e).__name__}") from None

        if resp.status_code != 307:
            raise RetryableError(f"module fallback route: HTTP {resp.status_code}")

        location = resp.headers.get("Location")
        if not location:
            raise RetryableError("module fallback: missing Location header")

        try:
            parsed = httpx.URL(location)
        except Exception:
            raise RetryableError("module fallback: invalid redirect location") from None

        expected_path = f"/confidence-per-client-modules{self._path}"
        if (
            parsed.scheme != "https"
            or parsed.host != "storage.googleapis.com"
            or parsed.path != expected_path
        ):
            raise RetryableError("module fallback: invalid redirect target")

        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RetryableError(
                "module fallback: poll budget exceeded before storage request"
            )

        try:
            gcs_resp = self._client.get(
                location,
                headers=headers,
                timeout=remaining,
                follow_redirects=False,
            )
        except httpx.HTTPError as e:
            raise RetryableError(
                f"module fallback storage: {type(e).__name__}"
            ) from None

        if gcs_resp.status_code == 304:
            raise NotModifiedError()
        if gcs_resp.status_code != 200:
            raise RetryableError(
                f"module fallback storage: HTTP {gcs_resp.status_code}"
            )

        cm = self._decrypt(gcs_resp.content)
        return Module(cm.module, cm.log_token, gcs_resp.headers.get("ETag", ""))

    def accept(self, etag: str) -> None:
        """Records etag as installed. Later fetches are conditional on it."""
        with self._lock:
            self._etag = etag

    def _on_missing(self) -> None:
        if not self._registered:
            try:
                self._register()
            except RetryableError as e:
                raise NotPublishedError(str(e)) from None
            self._registered = True
        raise NotPublishedError("no module published for this credential")

    def _register(self) -> None:
        try:
            resp = self._client.post(
                self._registration_url,
                content=self._registration_body,
                headers={
                    "Authorization": f"ClientSecret {self._client_secret}",
                    "Content-Type": "application/json",
                },
                timeout=REGISTRATION_TIMEOUT,
                follow_redirects=False,
            )
        except httpx.TimeoutException:
            raise RetryableError("module registration request timed out") from None
        except httpx.HTTPError:
            raise RetryableError("module registration request failed") from None
        if not 200 <= resp.status_code < 300:
            raise RetryableError(f"module registration: HTTP {resp.status_code}")

    def _decrypt(self, body: bytes) -> "client_module_pb2.ClientModule":
        """Opens nonce(12) || ciphertext || tag(16), empty AAD, and decodes the ClientModule."""
        if len(body) < _NONCE_SIZE + _TAG_SIZE:
            raise TerminalError("module artifact too short")
        try:
            plain = self._aead.decrypt(body[:_NONCE_SIZE], body[_NONCE_SIZE:], None)
        except InvalidTag:
            raise TerminalError(
                "module artifact failed to decrypt (wrong encryption key?)"
            ) from None
        cm = client_module_pb2.ClientModule()
        try:
            cm.ParseFromString(plain)
        except Exception:
            raise TerminalError("module artifact is not a valid ClientModule") from None
        if not cm.module or not cm.log_token:
            raise TerminalError("module artifact is missing its module or log token")
        return cm
