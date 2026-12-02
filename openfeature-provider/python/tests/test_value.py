import math
from datetime import datetime, timedelta, timezone

import pytest
from google.protobuf import struct_pb2

from confidence.value import (
    InvalidContextError,
    Kind,
    TypeMismatchError,
    decode,
    encode_context,
    encode_default,
)


def num(n: float) -> struct_pb2.Value:
    return struct_pb2.Value(number_value=n)


def test_context_maps_targeting_key_and_strips_skip_apply():
    ctx = encode_context("user-1", {"plan": "pro", "_confidence_skip_apply": True})
    assert dict(ctx.fields).keys() == {"targeting_key", "plan"}
    assert ctx.fields["targeting_key"].string_value == "user-1"


def test_context_bool_is_not_a_number():
    ctx = encode_context(None, {"flag": True})
    assert ctx.fields["flag"].WhichOneof("kind") == "bool_value"


def test_context_nested_values():
    ctx = encode_context(None, {"a": {"b": [1, "x", None, 2.5]}})
    items = ctx.fields["a"].struct_value.fields["b"].list_value.values
    assert [v.WhichOneof("kind") for v in items] == [
        "number_value",
        "string_value",
        "null_value",
        "number_value",
    ]


@pytest.mark.parametrize(
    "bad",
    [2**63, -(2**63) - 1, math.nan, math.inf, object(), {1: "x"}, [math.nan]],
)
def test_context_rejects_unencodable_values(bad):
    with pytest.raises(InvalidContextError):
        encode_context(None, {"k": bad})


def test_context_datetime_is_rfc3339():
    utc = datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc)
    ist = utc.astimezone(timezone(timedelta(hours=5, minutes=30)))
    ctx = encode_context(None, {"u": utc, "i": ist, "n": datetime(2026, 1, 2)})
    assert ctx.fields["u"].string_value == "2026-01-02T03:04:05Z"
    assert ctx.fields["i"].string_value == "2026-01-02T08:34:05+05:30"
    assert ctx.fields["n"].string_value == "2026-01-02T00:00:00Z"


@pytest.mark.parametrize(
    "kind,default,schema_field",
    [
        (Kind.BOOLEAN, True, "bool_schema"),
        (Kind.STRING, "d", "string_schema"),
        (Kind.INTEGER, 3, "int_schema"),
        (Kind.FLOAT, 1.5, "double_schema"),
    ],
)
def test_default_schema_follows_the_requested_kind(kind, default, schema_field):
    _, schema = encode_default(default, kind)
    assert schema.WhichOneof("schema_type") == schema_field


def test_float_kind_accepts_an_int_default():
    value, schema = encode_default(1, Kind.FLOAT)
    assert value.number_value == 1.0 and schema.WhichOneof("schema_type") == (
        "double_schema"
    )


def test_object_default_schema_covers_bools_strings_and_nested_dicts_but_not_numbers():
    default = {"b": True, "s": "x", "i": 1, "f": 1.5, "n": {"label": "l", "c": 2}}
    value, schema = encode_default(default, Kind.OBJECT)
    # the default sent covers exactly the described fields, which the module checks against
    assert set(value.struct_value.fields) == {"b", "s", "n"}
    assert set(value.struct_value.fields["n"].struct_value.fields) == {"label"}
    fields = schema.struct_schema.schema
    kinds = {k: v.WhichOneof("schema_type") for k, v in fields.items()}
    assert kinds == {
        "b": "bool_schema",
        "s": "string_schema",
        "n": "struct_schema",
    }
    assert set(fields["n"].struct_schema.schema) == {"label"}


@pytest.mark.parametrize(
    "default",
    [{}, {"a": None}, {"a": [1]}, {"a": {"b": None}}, {"a": {}}, {"n": 1, "f": 2.5}],
)
def test_object_default_that_cannot_be_described_sends_no_schema(default):
    _, schema = encode_default(default, Kind.OBJECT)
    assert schema is None


@pytest.mark.parametrize("default", [[1, 2], "x", None, 1])
def test_object_default_must_be_a_dict(default):
    with pytest.raises(TypeMismatchError):
        encode_default(default, Kind.OBJECT)


def test_object_default_with_unencodable_value_is_a_type_mismatch():
    with pytest.raises(TypeMismatchError):
        encode_default({"a": object()}, Kind.OBJECT)


def test_integer_default_must_fit_int64():
    with pytest.raises(TypeMismatchError):
        encode_default(2**63, Kind.INTEGER)


def test_decode_scalars():
    assert decode(struct_pb2.Value(bool_value=True), Kind.BOOLEAN, False) is True
    assert decode(struct_pb2.Value(string_value="x"), Kind.STRING, "") == "x"
    assert decode(num(7), Kind.INTEGER, 0) == 7
    assert isinstance(decode(num(7), Kind.INTEGER, 0), int)
    assert decode(num(1.5), Kind.FLOAT, 0.0) == 1.5


@pytest.mark.parametrize("n", [1.5, 2.0**63, math.inf])
def test_decode_integer_rejects_non_integers_and_overflow(n):
    with pytest.raises(TypeMismatchError):
        decode(num(n), Kind.INTEGER, 0)


@pytest.mark.parametrize(
    "kind,value",
    [
        (Kind.BOOLEAN, struct_pb2.Value(string_value="x")),
        (Kind.STRING, num(1)),
        (Kind.FLOAT, struct_pb2.Value(bool_value=True)),
        (Kind.OBJECT, num(1)),
    ],
)
def test_decode_kind_mismatch(kind, value):
    with pytest.raises(TypeMismatchError):
        decode(value, kind, None)


def test_decode_null_returns_the_default():
    null = struct_pb2.Value(null_value=struct_pb2.NULL_VALUE)
    assert decode(null, Kind.STRING, "fallback") == "fallback"


def test_decode_object_recurses_with_every_kind():
    v = struct_pb2.Value()
    v.struct_value.update({"a": {"b": [1, "x", True, None]}, "c": 2.5})
    assert decode(v, Kind.OBJECT, {}) == {"a": {"b": [1.0, "x", True, None]}, "c": 2.5}


@pytest.mark.parametrize(
    "kind,default",
    [
        (Kind.BOOLEAN, "false"),
        (Kind.BOOLEAN, None),
        (Kind.STRING, 1),
        (Kind.INTEGER, "abc"),
        (Kind.INTEGER, True),
        (Kind.INTEGER, 1.5),
        (Kind.FLOAT, None),
        (Kind.FLOAT, math.nan),
        (Kind.FLOAT, math.inf),
        (Kind.FLOAT, False),
    ],
)
def test_default_of_the_wrong_type_is_a_type_mismatch(kind, default):
    with pytest.raises(TypeMismatchError):
        encode_default(default, kind)


def test_undescribable_values_are_left_out_of_a_partial_schema():
    value, schema = encode_default({"a": None, "b": "x", "c": [1]}, Kind.OBJECT)
    assert list(schema.struct_schema.schema) == ["b"]
    assert list(value.struct_value.fields) == ["b"]


def test_default_without_a_schema_is_sent_whole():
    value, schema = encode_default({"n": 1, "f": 2.5}, Kind.OBJECT)
    assert schema is None and set(value.struct_value.fields) == {"n", "f"}
