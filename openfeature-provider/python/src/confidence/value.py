"""Translates between Python values and the module's protobuf values.

The module's evaluate export owns every evaluation decision (type checks, null-to-default merge,
flag paths, error codes). This file only encodes the evaluation context and the caller's default,
and decodes the returned value. The one check it keeps is what a FlagSchema can't express:
integers must be integral and fit int64.
"""

import math
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Mapping, Optional, Tuple

from google.protobuf import struct_pb2

from confidence.proto.confidence.flags.types.v1 import types_pb2

TARGETING_KEY = "targeting_key"
SKIP_APPLY_KEY = "_confidence_skip_apply"

_INT64_MIN, _INT64_MAX = -(2**63), 2**63 - 1


class Kind(Enum):
    BOOLEAN = "boolean"
    STRING = "string"
    INTEGER = "integer"
    FLOAT = "float"
    OBJECT = "object"


class InvalidContextError(ValueError):
    """The evaluation context holds a value that can't be sent to the module."""


class TypeMismatchError(ValueError):
    """A default or a returned value doesn't match the requested type."""


def encode_context(
    targeting_key: Optional[str], attributes: Optional[Mapping[str, Any]]
) -> struct_pb2.Struct:
    """Builds the module's evaluation context. Raises InvalidContextError."""
    fields: dict[str, struct_pb2.Value] = {}
    if targeting_key:
        fields[TARGETING_KEY] = struct_pb2.Value(string_value=targeting_key)
    for key, value in (attributes or {}).items():
        if key == SKIP_APPLY_KEY:
            continue
        try:
            fields[key] = to_value(value)
        except InvalidContextError as e:
            raise InvalidContextError(
                f"evaluation context field {key!r}: {e}"
            ) from None
    return struct_pb2.Struct(fields=fields)


def to_value(value: Any) -> struct_pb2.Value:
    # bool is a subclass of int, so it must be checked first.
    if value is None:
        return struct_pb2.Value(null_value=struct_pb2.NULL_VALUE)
    if isinstance(value, bool):
        return struct_pb2.Value(bool_value=value)
    if isinstance(value, int):
        if not _INT64_MIN <= value <= _INT64_MAX:
            raise InvalidContextError("integer does not fit in 64 bits")
        return struct_pb2.Value(number_value=float(value))
    if isinstance(value, float):
        if not math.isfinite(value):
            raise InvalidContextError("number is not finite")
        return struct_pb2.Value(number_value=value)
    if isinstance(value, str):
        return struct_pb2.Value(string_value=value)
    if isinstance(value, datetime):
        return struct_pb2.Value(string_value=_rfc3339(value))
    if isinstance(value, (list, tuple)):
        return struct_pb2.Value(
            list_value=struct_pb2.ListValue(values=[to_value(v) for v in value])
        )
    if isinstance(value, Mapping):
        fields = {}
        for k, v in value.items():
            if not isinstance(k, str):
                raise InvalidContextError("map keys must be strings")
            fields[k] = to_value(v)
        return struct_pb2.Value(struct_value=struct_pb2.Struct(fields=fields))
    raise InvalidContextError(f"unsupported type {type(value).__name__}")


def _rfc3339(dt: datetime) -> str:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat().replace("+00:00", "Z")


def encode_default(
    default: Any, kind: Kind
) -> Tuple[struct_pb2.Value, Optional[types_pb2.FlagSchema]]:
    """Returns the default as a Value and the schema of its type (None for objects)."""
    if kind is Kind.OBJECT:
        if not isinstance(default, Mapping):
            raise TypeMismatchError("default value is not an object")
        try:
            value = to_value(default)
        except InvalidContextError as e:
            raise TypeMismatchError(f"default value: {e}") from None
        described = _describe(default)
        if described is None:
            return value, None
        return struct_pb2.Value(struct_value=described[0]), described[1]
    schema = types_pb2.FlagSchema()
    # bool is a subclass of int, so it must be excluded from the numeric kinds.
    if kind is Kind.BOOLEAN and isinstance(default, bool):
        schema.bool_schema.SetInParent()
        return struct_pb2.Value(bool_value=default), schema
    if kind is Kind.STRING and isinstance(default, str):
        schema.string_schema.SetInParent()
        return struct_pb2.Value(string_value=default), schema
    if (
        kind is Kind.INTEGER
        and isinstance(default, int)
        and not isinstance(default, bool)
    ):
        if not _INT64_MIN <= default <= _INT64_MAX:
            raise TypeMismatchError("default value does not fit in 64 bits")
        schema.int_schema.SetInParent()
        return struct_pb2.Value(number_value=float(default)), schema
    if (
        kind is Kind.FLOAT
        and isinstance(default, (int, float))
        and not isinstance(default, bool)
    ):
        if not math.isfinite(default):
            raise TypeMismatchError("default value is not finite")
        schema.double_schema.SetInParent()
        return struct_pb2.Value(number_value=float(default)), schema
    raise TypeMismatchError(f"default value is not a {kind.value}")


def _describe(
    value: Mapping[str, Any],
) -> Optional[Tuple[struct_pb2.Struct, types_pb2.FlagSchema]]:
    """Infers a partial schema of a dict default and the part of the default it covers.

    The module checks the default against the schema, so both must describe the same fields.
    Numbers are left out: Python code mixes 0 and 0.0 freely, but the module distinguishes
    integer and double fields. Values that can't be described (None, lists, dicts without
    describable fields) are left out too. Returns None when nothing is left.
    """
    struct = struct_pb2.Struct()
    schema = types_pb2.FlagSchema()
    fields = schema.struct_schema.schema
    for name, v in value.items():
        if isinstance(v, bool):
            fields[name].bool_schema.SetInParent()
            struct.fields[name].bool_value = v
        elif isinstance(v, str):
            fields[name].string_schema.SetInParent()
            struct.fields[name].string_value = v
        elif isinstance(v, Mapping) and (nested := _describe(v)) is not None:
            fields[name].CopyFrom(nested[1])
            struct.fields[name].struct_value.CopyFrom(nested[0])
    return (struct, schema) if fields else None


def decode(value: struct_pb2.Value, kind: Kind, default: Any) -> Any:
    """Converts an evaluated value to the requested type. A null returns the default."""
    which = value.WhichOneof("kind")
    if which is None or which == "null_value":
        return default
    if kind is Kind.BOOLEAN and which == "bool_value":
        return value.bool_value
    if kind is Kind.STRING and which == "string_value":
        return value.string_value
    if kind is Kind.FLOAT and which == "number_value":
        return value.number_value
    if kind is Kind.INTEGER and which == "number_value":
        n = value.number_value
        if not n.is_integer() or not _INT64_MIN <= n <= _INT64_MAX:
            raise TypeMismatchError(f"number {n} is not a 64-bit integer")
        return int(n)
    if kind is Kind.OBJECT and which in ("struct_value", "list_value"):
        return _natural(value)
    raise TypeMismatchError(f"expected {kind.value}, got {which}")


def _natural(value: struct_pb2.Value) -> Any:
    which = value.WhichOneof("kind")
    if which == "bool_value":
        return value.bool_value
    if which == "number_value":
        return value.number_value
    if which == "string_value":
        return value.string_value
    if which == "list_value":
        return [_natural(v) for v in value.list_value.values]
    if which == "struct_value":
        return {k: _natural(v) for k, v in value.struct_value.fields.items()}
    if which is None or which == "null_value":
        return None
    raise TypeMismatchError(f"unsupported value kind {which}")
