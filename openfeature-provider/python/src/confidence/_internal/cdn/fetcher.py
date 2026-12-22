"""Fetches and decrypts a credential's compiled flag module from the Confidence module CDN."""

import hashlib
import json
import threading
from dataclasses import dataclass, field
from time import monotonic

import httpx
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from confidence.proto.confidence.flags.wasm.v1 import client_module_pb2

DEFAULT_BASE_URL = "https://confidence-resolver-module-cdn.spotifycdn.com"
_AKAMAI_BASE_URL = "https://confidence-resolver-module-cdn-ak.spotifycdn.com"
_FASTLY_BASE_URL = "https://confidence-resolver-module-cdn-fa.spotifycdn.com"
_CDN_FALLBACKS = {
    DEFAULT_BASE_URL: (_AKAMAI_BASE_URL, _FASTLY_BASE_URL),
    _AKAMAI_BASE_URL: (_FASTLY_BASE_URL,),
    _FASTLY_BASE_URL: (_AKAMAI_BASE_URL,),
}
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
    """A transient failure fetching from the module CDN."""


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
        path = f"/modules/{digest}/{profile.lower()}.wasm.enc"
        base = (base_url or DEFAULT_BASE_URL).rstrip("/")
        self._urls = tuple(url + path for url in (base, *_CDN_FALLBACKS.get(base, ())))
        self._aead = AESGCM(key)
        self._client = client
        self._client_secret = client_secret
        self._registration_url = registration_url or DEFAULT_REGISTRATION_URL
        self._registration_body = json.dumps({"profile": profile}).encode()
        self._timeout = timeout
        self._lock = threading.Lock()
        self._etag = ""
        self._registered = False

    def fetch(self) -> Module:
        """Downloads and decrypts the module.

        Raises NotModifiedError when it matches the last accepted ETag. Call accept() once the
        module is installed, so a module that fails to install is fetched again.
        """
        deadline = monotonic() + self._timeout
        error = RetryableError("module CDN: poll budget exceeded")
        with self._lock:
            for index, url in enumerate(self._urls):
                remaining = deadline - monotonic()
                if remaining <= 0:
                    break
                try:
                    return self._fetch_from(url, remaining / (len(self._urls) - index))
                except NotPublishedError:
                    if index == 0:
                        self._on_missing(deadline - monotonic())
                    error = RetryableError("module CDN: HTTP 404")
                except RetryableError as exc:
                    error = exc
        raise error

    def _fetch_from(self, url: str, timeout: float) -> Module:
        headers = {"If-None-Match": self._etag} if self._etag else {}
        try:
            resp = self._client.get(
                url,
                headers=headers,
                timeout=timeout,
                follow_redirects=False,
            )
        except httpx.HTTPError as e:
            raise RetryableError(f"module CDN: {type(e).__name__}") from None
        status = resp.status_code
        if status == 404:
            raise NotPublishedError()
        if status == 304:
            raise NotModifiedError()
        if (
            (status == 403 and len(self._urls) > 1)
            or status in (408, 429)
            or status >= 500
        ):
            raise RetryableError(f"module CDN: HTTP {status}")
        if status != 200:
            raise TerminalError(f"module CDN: HTTP {status}")
        cm = self._decrypt(resp.content)
        return Module(cm.module, cm.log_token, resp.headers.get("ETag", ""))

    def accept(self, etag: str) -> None:
        """Records etag as installed. Later fetches are conditional on it."""
        with self._lock:
            self._etag = etag

    def _on_missing(self, remaining: float) -> None:
        if not self._registered and remaining > 0:
            try:
                self._register(min(remaining, REGISTRATION_TIMEOUT))
            except RetryableError as e:
                raise NotPublishedError(str(e)) from None
            self._registered = True
        raise NotPublishedError("no module published for this credential")

    def _register(self, timeout: float) -> None:
        try:
            resp = self._client.post(
                self._registration_url,
                content=self._registration_body,
                headers={
                    "Authorization": f"ClientSecret {self._client_secret}",
                    "Content-Type": "application/json",
                },
                timeout=timeout,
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
