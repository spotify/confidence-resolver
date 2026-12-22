import hashlib
import os

import httpx
import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from confidence._internal.cdn.fetcher import (
    Fetcher,
    NotModifiedError,
    NotPublishedError,
    RetryableError,
    TerminalError,
    parse_key,
)
from confidence.proto.confidence.flags.wasm.v1 import client_module_pb2
from tests.testutil.backend import CDN_URL, REGISTER_URL, SECRET, Backend

PROFILE = "OPENFEATURE_ST_1"


def make_fetcher(backend: Backend, key: bytes | None = None) -> Fetcher:
    return Fetcher(
        SECRET,
        key or backend.key,
        PROFILE,
        backend.client,
        base_url=CDN_URL,
        registration_url=REGISTER_URL,
    )


def encrypt(key: bytes, module: bytes, token: str) -> bytes:
    plain = client_module_pb2.ClientModule(
        module=module, log_token=token
    ).SerializeToString()
    nonce = os.urandom(12)
    return nonce + AESGCM(key).encrypt(nonce, plain, None)


def test_fetch_decrypts_and_uses_etags():
    b = Backend()
    b.publish(b"wasm", "jwt", '"v1"')
    f = make_fetcher(b)
    m = f.fetch()
    assert (m.wasm, m.log_token, m.etag) == (b"wasm", "jwt", '"v1"')
    f.fetch()  # not accepted yet, so still unconditional
    f.accept(m.etag)
    with pytest.raises(NotModifiedError):
        f.fetch()
    assert b.if_none_match() == ["", "", '"v1"']
    b.publish(b"wasm2", "jwt", '"v2"')
    assert f.fetch().wasm == b"wasm2"


def test_url_has_secret_hash_and_lowercase_profile():
    seen = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(str(req.url))
        return httpx.Response(500)

    f = Fetcher(
        SECRET,
        os.urandom(32),
        PROFILE,
        httpx.Client(transport=httpx.MockTransport(handler)),
        base_url=CDN_URL + "/",
    )
    with pytest.raises(RetryableError):
        f.fetch()
    digest = hashlib.sha256(SECRET.encode()).hexdigest()
    assert seen == [f"{CDN_URL}/modules/{digest}/openfeature_st_1.wasm.enc"]


@pytest.mark.parametrize(
    "status,expected",
    [
        (503, RetryableError),
        (429, RetryableError),
        (408, RetryableError),
        (403, TerminalError),
        (302, TerminalError),
        (404, NotPublishedError),
    ],
)
def test_status_classification(status, expected):
    b = Backend()
    b.set_status(status)
    with pytest.raises(expected):
        make_fetcher(b).fetch()


def test_transport_error_is_retryable_and_hides_details():
    def boom(req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused for " + str(req.url))

    f = Fetcher(
        SECRET,
        os.urandom(32),
        PROFILE,
        httpx.Client(transport=httpx.MockTransport(boom)),
        base_url=CDN_URL,
    )
    with pytest.raises(RetryableError) as e:
        f.fetch()
    assert "refused" not in str(e.value)


def test_redirect_is_not_followed():
    calls = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req.url.host)
        return httpx.Response(302, headers={"Location": "http://evil.test/x"})

    f = Fetcher(
        SECRET,
        os.urandom(32),
        PROFILE,
        httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=True),
        base_url=CDN_URL,
    )
    with pytest.raises(TerminalError):
        f.fetch()
    assert calls == ["cdn.test"]


def test_bad_artifacts_are_terminal_and_do_not_leak_secrets():
    b = Backend()
    good = encrypt(b.key, b"wasm", "jwt")
    tampered = good[:-1] + bytes([good[-1] ^ 1])
    no_token = encrypt(b.key, b"wasm", "")
    wrong_key = os.urandom(32)
    cases = {
        "wrong key": (good, wrong_key),
        "tampered": (tampered, b.key),
        "truncated": (good[:10], b.key),
        "no log token": (no_token, b.key),
    }
    for name, (body, key) in cases.items():

        def handler(req: httpx.Request, body: bytes = body) -> httpx.Response:
            return httpx.Response(200, content=body)

        f = Fetcher(
            SECRET,
            key,
            PROFILE,
            httpx.Client(transport=httpx.MockTransport(handler)),
            base_url=CDN_URL,
        )
        with pytest.raises(TerminalError) as e:
            f.fetch()
        rendered = f"{e.value!r} {e.value}"
        assert key.hex() not in rendered, name
        assert SECRET not in rendered, name
        assert "jwt" not in rendered, name


def test_module_repr_hides_wasm_and_token():
    b = Backend()
    b.publish(b"wasm-secret-bytes", "jwt-secret", '"v1"')
    m = make_fetcher(b).fetch()
    assert "jwt-secret" not in repr(m)
    assert "wasm-secret" not in repr(m)


def test_registration_on_first_404_then_not_again():
    b = Backend()
    f = make_fetcher(b)
    for _ in range(3):
        with pytest.raises(NotPublishedError):
            f.fetch()
    assert b.registrations == 1
    b.publish(b"wasm", "jwt", '"v1"')
    assert f.fetch().wasm == b"wasm"


def test_registration_sends_profile_and_client_secret():
    seen = {}

    def handler(req: httpx.Request) -> httpx.Response:
        if req.method == "POST":
            seen["auth"] = req.headers["Authorization"]
            seen["body"] = req.content
            return httpx.Response(200)
        return httpx.Response(404)

    f = Fetcher(
        SECRET,
        os.urandom(32),
        PROFILE,
        httpx.Client(transport=httpx.MockTransport(handler)),
        base_url=CDN_URL,
        registration_url=REGISTER_URL,
    )
    with pytest.raises(NotPublishedError):
        f.fetch()
    assert seen["auth"] == f"ClientSecret {SECRET}"
    assert seen["body"] == b'{"profile": "OPENFEATURE_ST_1"}'


def test_failed_registration_is_retried_and_stays_not_published():
    attempts = []

    def handler(req: httpx.Request) -> httpx.Response:
        if req.method == "POST":
            attempts.append(1)
            return httpx.Response(500 if len(attempts) == 1 else 204)
        return httpx.Response(404)

    f = Fetcher(
        SECRET,
        os.urandom(32),
        PROFILE,
        httpx.Client(transport=httpx.MockTransport(handler)),
        base_url=CDN_URL,
    )
    for _ in range(3):
        with pytest.raises(NotPublishedError):
            f.fetch()
    assert len(attempts) == 2


def test_parse_key():
    assert parse_key("ab" * 32) == bytes.fromhex("ab" * 32)
    for bad in ("", "ab" * 31, "zz" * 32):
        with pytest.raises(ValueError) as e:
            parse_key(bad)
        assert bad == "" or bad not in str(e.value)


def test_fallback_on_transient_error():
    key = os.urandom(32)
    artifact = encrypt(key, b"wasm-py-fallback", "jwt-py-fallback")
    digest = hashlib.sha256(SECRET.encode()).hexdigest()
    expected_path = (
        f"/confidence-per-client-modules/modules/{digest}/openfeature_st_1.wasm.enc"
    )
    gcs_url = f"https://storage.googleapis.com{expected_path}?sig=123"

    calls = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(f"{req.method} {req.url.host}{req.url.path}")
        if req.url.host == "confidence-resolver-module-cdn.spotifycdn.com":
            return httpx.Response(500)
        if req.url.host == "resolver.confidence.dev":
            return httpx.Response(307, headers={"Location": gcs_url})
        if req.url.host == "storage.googleapis.com":
            return httpx.Response(200, content=artifact, headers={"ETag": '"v-py"'})
        return httpx.Response(404)

    f = Fetcher(
        SECRET,
        key,
        PROFILE,
        httpx.Client(transport=httpx.MockTransport(handler)),
    )
    m = f.fetch()
    assert m.wasm == b"wasm-py-fallback"
    assert m.log_token == "jwt-py-fallback"
    assert m.etag == '"v-py"'
    assert len(calls) == 3


def test_fallback_on_304():
    key = os.urandom(32)
    digest = hashlib.sha256(SECRET.encode()).hexdigest()
    expected_path = (
        f"/confidence-per-client-modules/modules/{digest}/openfeature_st_1.wasm.enc"
    )
    gcs_url = f"https://storage.googleapis.com{expected_path}?sig=123"

    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.host == "confidence-resolver-module-cdn.spotifycdn.com":
            return httpx.Response(503)
        if req.url.host == "resolver.confidence.dev":
            return httpx.Response(307, headers={"Location": gcs_url})
        if req.url.host == "storage.googleapis.com":
            return httpx.Response(304)
        return httpx.Response(404)

    f = Fetcher(
        SECRET,
        key,
        PROFILE,
        httpx.Client(transport=httpx.MockTransport(handler)),
    )
    f.accept('"v1"')
    with pytest.raises(NotModifiedError):
        f.fetch()


def test_fallback_rejects_invalid_redirect():
    key = os.urandom(32)

    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.host == "confidence-resolver-module-cdn.spotifycdn.com":
            return httpx.Response(502)
        if req.url.host == "resolver.confidence.dev":
            return httpx.Response(
                307, headers={"Location": "https://evil.com/malicious"}
            )
        return httpx.Response(404)

    f = Fetcher(
        SECRET,
        key,
        PROFILE,
        httpx.Client(transport=httpx.MockTransport(handler)),
    )
    with pytest.raises(RetryableError) as exc_info:
        f.fetch()
    assert "invalid redirect target" in str(exc_info.value)


def test_fallback_skipped_on_custom_base_url():
    key = os.urandom(32)
    fallback_called = False

    def handler(req: httpx.Request) -> httpx.Response:
        nonlocal fallback_called
        if req.url.host == "resolver.confidence.dev":
            fallback_called = True
        return httpx.Response(500)

    f = Fetcher(
        SECRET,
        key,
        PROFILE,
        httpx.Client(transport=httpx.MockTransport(handler)),
        base_url="https://custom-cdn.example.com",
    )
    with pytest.raises(RetryableError):
        f.fetch()
    assert not fallback_called


def test_fallback_skipped_on_primary_404():
    key = os.urandom(32)
    fallback_called = False
    registered = False

    def handler(req: httpx.Request) -> httpx.Response:
        nonlocal fallback_called, registered
        if req.url.host == "resolver.confidence.dev" and req.method == "GET":
            fallback_called = True
        if req.url.host == "resolver.confidence.dev" and req.method == "POST":
            registered = True
            return httpx.Response(200)
        return httpx.Response(404)

    f = Fetcher(
        SECRET,
        key,
        PROFILE,
        httpx.Client(transport=httpx.MockTransport(handler)),
    )
    with pytest.raises(NotPublishedError):
        f.fetch()
    assert registered
    assert not fallback_called


def test_fallback_on_primary_timeout():
    key = os.urandom(32)
    artifact = encrypt(key, b"wasm-timeout-fallback", "jwt-timeout-fallback")
    digest = hashlib.sha256(SECRET.encode()).hexdigest()
    expected_path = (
        f"/confidence-per-client-modules/modules/{digest}/openfeature_st_1.wasm.enc"
    )
    gcs_url = f"https://storage.googleapis.com{expected_path}?sig=123"

    calls = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req.url.host)
        if req.url.host == "confidence-resolver-module-cdn.spotifycdn.com":
            raise httpx.ReadTimeout("primary read timed out")
        if req.url.host == "resolver.confidence.dev":
            return httpx.Response(307, headers={"Location": gcs_url})
        if req.url.host == "storage.googleapis.com":
            return httpx.Response(
                200, content=artifact, headers={"ETag": '"v-timeout"'}
            )
        return httpx.Response(404)

    f = Fetcher(
        SECRET,
        key,
        PROFILE,
        httpx.Client(transport=httpx.MockTransport(handler)),
        timeout=1.0,
    )
    m = f.fetch()
    assert m.wasm == b"wasm-timeout-fallback"
    assert m.log_token == "jwt-timeout-fallback"
    assert m.etag == '"v-timeout"'
    assert calls == [
        "confidence-resolver-module-cdn.spotifycdn.com",
        "resolver.confidence.dev",
        "storage.googleapis.com",
    ]


def test_overall_poll_budget_enforced_when_fallback_route_times_out():
    key = os.urandom(32)

    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.host == "confidence-resolver-module-cdn.spotifycdn.com":
            raise httpx.ReadTimeout("primary timed out")
        if req.url.host == "resolver.confidence.dev":
            raise httpx.ReadTimeout("fallback route timed out")
        return httpx.Response(404)

    f = Fetcher(
        SECRET,
        key,
        PROFILE,
        httpx.Client(transport=httpx.MockTransport(handler)),
        timeout=0.2,
    )
    with pytest.raises(RetryableError) as exc_info:
        f.fetch()
    assert "fallback route" in str(exc_info.value)
