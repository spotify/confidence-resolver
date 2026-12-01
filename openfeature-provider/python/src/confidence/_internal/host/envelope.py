"""Protobuf wire helpers and the ResolveProcessResponse field walker.

The resolved ResolveFlagsResponse is never decoded here: ``evaluate`` reads it in place from
module memory (Go ``envelope.go``). The varint and length-delimited helpers are shared with the
hand-encoded remote materialization store.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Iterator, Union

from confidence.proto.confidence.flags.wasm.v1 import api_pb2 as wasm_pb

Record = wasm_pb.Materialization.Record
# Generated protobuf classes aren't valid types for mypy; annotations use this alias.
RecordT = Any

WIRE_VARINT, WIRE_FIXED64, WIRE_BYTES, WIRE_FIXED32 = 0, 1, 2, 5

# ResolveProcessResponse field numbers.
_RESOLVED, _SUSPENDED, _ERROR = 1, 2, 3
_RESOLVED_RESPONSE, _RESOLVED_WRITES, _CLIENT_INDEX = 1, 2, 3
_PROCESS_ID, _READS = 1, 2


class EnvelopeError(Exception):
    """A malformed protobuf message."""


class ResolveError(Exception):
    """A resolve the module rejected."""

    def __init__(self, code: int, message: str) -> None:
        codes = wasm_pb.ResolveProcessResponse.Error.Code
        name = codes.Name(code) if code in codes.values() else str(code)
        super().__init__(f"resolve rejected ({name}): {message}")
        self.code = code
        self.message = message


def read_varint(b: bytes, pos: int) -> tuple[int, int]:
    """Decodes the varint at ``pos``; returns it and the position after it."""
    result = shift = 0
    while True:
        if pos >= len(b) or shift > 63:
            raise EnvelopeError("bad varint")
        c = b[pos]
        pos += 1
        result |= (c & 0x7F) << shift
        if c < 0x80:
            return result & 0xFFFF_FFFF_FFFF_FFFF, pos
        shift += 7


def encode_varint(v: int) -> bytes:
    """Encodes ``v`` as a varint. Negative values use two's complement (10 bytes), as protobuf does."""
    v &= 0xFFFF_FFFF_FFFF_FFFF
    out = bytearray()
    while v >= 0x80:
        out.append((v & 0x7F) | 0x80)
        v >>= 7
    out.append(v)
    return bytes(out)


def encode_tag(num: int, wire_type: int) -> bytes:
    return encode_varint(num << 3 | wire_type)


def encode_bytes_field(num: int, value: bytes) -> bytes:
    """A length-delimited field (bytes, string or embedded message)."""
    return encode_tag(num, WIRE_BYTES) + encode_varint(len(value)) + value


def encode_varint_field(num: int, value: int) -> bytes:
    return encode_tag(num, WIRE_VARINT) + encode_varint(value)


def iter_fields(b: bytes) -> Iterator[tuple[int, int, Union[int, bytes]]]:
    """Yields ``(field number, wire type, value)`` for each field in ``b``.

    Varints yield an int, length-delimited fields their bytes. Fixed-width fields are skipped.
    """
    pos, end = 0, len(b)
    while pos < end:
        tag, pos = read_varint(b, pos)
        num, typ = tag >> 3, tag & 7
        if num == 0:
            raise EnvelopeError("bad field number")
        if typ == WIRE_VARINT:
            v, pos = read_varint(b, pos)
            yield num, typ, v
        elif typ == WIRE_BYTES:
            n, pos = read_varint(b, pos)
            if n > end - pos:
                raise EnvelopeError("truncated field")
            yield num, typ, b[pos : pos + n]
            pos += n
        elif typ in (WIRE_FIXED64, WIRE_FIXED32):
            pos += 8 if typ == WIRE_FIXED64 else 4
            if pos > end:
                raise EnvelopeError("truncated field")
        else:
            raise EnvelopeError(f"unsupported wire type {typ}")


@dataclass
class Suspension:
    process_id: int
    reads: list[RecordT] = field(default_factory=list)


@dataclass
class Envelope:
    """The part of a ResolveProcessResponse the host acts on."""

    resolved: bool = False
    response: bytes = b""  # resolved: the serialized ResolveFlagsResponse
    writes: list[RecordT] = field(default_factory=list)  # resolved
    client_index: int = 0  # resolved
    suspended: Suspension | None = None
    error: ResolveError | None = None


def decode_envelope(b: bytes) -> Envelope:
    env = Envelope()
    for num, typ, v in iter_fields(b):
        if typ != WIRE_BYTES:
            continue
        assert isinstance(v, bytes)
        if num == _RESOLVED:
            env.resolved = True
            for n, t, x in iter_fields(v):
                if n == _RESOLVED_RESPONSE and t == WIRE_BYTES:
                    assert isinstance(x, bytes)
                    env.response = x
                elif n == _RESOLVED_WRITES and t == WIRE_BYTES:
                    env.writes.append(_record(x))
                elif n == _CLIENT_INDEX and t == WIRE_VARINT:
                    assert isinstance(x, int)
                    env.client_index = x & 0xFFFF_FFFF
        elif num == _SUSPENDED:
            s = env.suspended = Suspension(0)
            for n, t, x in iter_fields(v):
                if n == _PROCESS_ID and t == WIRE_VARINT:
                    assert isinstance(x, int)
                    s.process_id = x & 0xFFFF_FFFF
                elif n == _READS and t == WIRE_BYTES:
                    s.reads.append(_record(x))
        elif num == _ERROR:
            e = _parse(wasm_pb.ResolveProcessResponse.Error, v)
            env.error = ResolveError(e.code, e.message)
    if not env.resolved and env.suspended is None and env.error is None:
        raise EnvelopeError("empty process response")
    return env


def _record(b: object) -> RecordT:
    return _parse(Record, b)


def _parse(cls: Any, b: object) -> Any:
    try:
        return cls.FromString(b)
    except Exception as e:  # google.protobuf.message.DecodeError
        raise EnvelopeError(f"bad {cls.__name__}: {e}") from None
