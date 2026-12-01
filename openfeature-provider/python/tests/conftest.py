"""Shared pytest fixtures."""

from pathlib import Path

import pytest

TESTDATA = Path(__file__).resolve().parents[2] / "testdata"


@pytest.fixture(scope="session")
def basic_st_wasm() -> bytes:
    """Single-threaded (OPENFEATURE_ST_1) module for client secret `test-secret`."""
    return (TESTDATA / "modules" / "basic-st.wasm").read_bytes()


@pytest.fixture(scope="session")
def basic_mt_wasm() -> bytes:
    """Threaded (OPENFEATURE_MT_1) module, which the Python host must reject."""
    return (TESTDATA / "modules" / "basic.wasm").read_bytes()


@pytest.fixture(scope="session")
def st_module(basic_st_wasm: bytes):
    """The ST fixture, compiled and validated."""
    from confidence._internal.host.module import compile_module

    return compile_module(basic_st_wasm)


@pytest.fixture(scope="session")
def flag_request():
    """Builds a ResolveFlagsRequest for the ST fixture: flag_request(unit, *flags)."""
    from google.protobuf import struct_pb2

    from confidence.proto.confidence.flags.resolver.v1 import types_pb2

    def make(unit: str, *flags: str, secret: str = "test-secret", apply: bool = True):
        ctx = struct_pb2.Struct()
        ctx.update({"targeting_key": unit})
        return types_pb2.ResolveFlagsRequest(
            flags=list(flags), evaluation_context=ctx, client_secret=secret, apply=apply
        )

    return make
