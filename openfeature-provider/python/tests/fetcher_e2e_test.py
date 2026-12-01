"""Fetches the e2e credential's module from the production CDN and validates it with the host."""

import os

import httpx

from confidence._internal.cdn.fetcher import Fetcher, parse_key
from confidence._internal.engine.engine import MODULE_PROFILE
from confidence._internal.host.module import compile_module


def test_fetch_production_module() -> None:
    secret = os.environ["CONFIDENCE_CLIENT_SECRET"]
    key = parse_key(os.environ["CONFIDENCE_CLIENT_ENCRYPTION_KEY"])
    with httpx.Client() as client:
        module = Fetcher(secret, key, MODULE_PROFILE, client).fetch()
    assert module.etag
    assert module.log_token
    compile_module(module.wasm)
