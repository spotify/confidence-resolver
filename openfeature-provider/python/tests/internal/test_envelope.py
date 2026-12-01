import pytest

from confidence._internal.host.envelope import (
    WIRE_BYTES,
    WIRE_VARINT,
    EnvelopeError,
    decode_envelope,
    encode_bytes_field,
    encode_varint,
    encode_varint_field,
    iter_fields,
    read_varint,
)
from confidence._internal.host.resolver import Resolver
from confidence.proto.confidence.flags.resolver.v1 import types_pb2
from confidence.proto.confidence.flags.wasm.v1 import api_pb2 as wasm_pb

RPR = wasm_pb.ResolveProcessResponse
REC = wasm_pb.Materialization.Record(
    unit="u", materialization="m", rule="r", variant="v"
)


@pytest.mark.parametrize("v", [0, 1, 127, 128, 300, 2**32 + 7, 2**64 - 1])
def test_varint_round_trip(v):
    b = encode_varint(v)
    assert read_varint(b, 0) == (v, len(b))


def test_encoders_match_protobuf():
    b = encode_varint_field(1, 7) + encode_bytes_field(2, REC.SerializeToString())
    s = RPR.Suspended.FromString(b)
    assert s.process_id == 7 and s.materialization_to_read == [REC]
    assert list(iter_fields(b)) == [
        (1, WIRE_VARINT, 7),
        (2, WIRE_BYTES, REC.SerializeToString()),
    ]


def test_decode_resolved():
    response = types_pb2.ResolveFlagsResponse(resolve_token=b"ignored")
    b = RPR(
        resolved=RPR.Resolved(
            response=response, materialization_to_write=[REC, REC], client_index=3
        )
    ).SerializeToString()
    e = decode_envelope(b)
    assert e.resolved and e.writes == [REC, REC] and e.client_index == 3
    assert types_pb2.ResolveFlagsResponse.FromString(e.response) == response


def test_decode_suspended():
    b = RPR(
        suspended=RPR.Suspended(process_id=7, materialization_to_read=[REC])
    ).SerializeToString()
    e = decode_envelope(b)
    assert (
        e.suspended is not None
        and e.suspended.process_id == 7
        and e.suspended.reads == [REC]
    )


def test_decode_error():
    b = RPR(
        error=RPR.Error(code=RPR.Error.INVALID_ARGUMENT, message="bad")
    ).SerializeToString()
    e = decode_envelope(b)
    assert e.error is not None and e.error.code == RPR.Error.INVALID_ARGUMENT
    assert "INVALID_ARGUMENT" in str(e.error) and e.error.message == "bad"


@pytest.mark.parametrize("b", [b"", b"\x0a\x05\x01", b"\xff", b"\x0a\x02\x12\x01"])
def test_decode_malformed(b):
    with pytest.raises(EnvelopeError):
        decode_envelope(b)


def _start(r: Resolver, req) -> bytes:
    """Runs resolve_process_start and returns the envelope's raw bytes, freeing it."""
    with r._entered():
        env = r._call_slice(r._start, r._write(req.SerializeToString()))
        try:
            return r._read(env)
        finally:
            r._free(env)


def test_walker_matches_full_decode_on_fixture_bytes(st_module, flag_request):
    r = Resolver(st_module)
    resolved = _start(r, flag_request("u1", "flags/plain"))
    full = RPR.FromString(resolved)
    e = decode_envelope(resolved)
    assert e.resolved and e.client_index == full.resolved.client_index
    assert (
        types_pb2.ResolveFlagsResponse.FromString(e.response) == full.resolved.response
    )
    assert e.writes == list(full.resolved.materialization_to_write)

    suspended = _start(r, flag_request("u1", "flags/sticky"))
    full = RPR.FromString(suspended)
    e = decode_envelope(suspended)
    assert e.suspended is not None
    assert e.suspended.process_id == full.suspended.process_id
    assert e.suspended.reads == list(full.suspended.materialization_to_read)
    r._discard(e.suspended.process_id)
    r.close()
