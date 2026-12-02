import httpx
import pytest

from confidence.materialization import (
    ReadOpInclusion,
    ReadResultInclusion,
    ReadOpVariant,
    ReadResultVariant,
    WriteOpVariant,
)
from confidence.remote_materialization_store import RemoteMaterializationStore

BASE = "http://gateway.test"


def store_with(handler) -> RemoteMaterializationStore:
    client = httpx.Client(transport=httpx.MockTransport(handler))
    return RemoteMaterializationStore("sec", client, BASE)


def test_inclusion_read_wire_format():
    seen = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen.update(
            path=req.url.path,
            auth=req.headers["Authorization"],
            type=req.headers["Content-Type"],
            body=req.content,
        )
        # ReadOperationsResult{results: [ReadResult{inclusion_result{unit, mat, is_included}}]}
        return httpx.Response(
            200,
            content=bytes(
                [
                    0x0A,
                    0x0F,
                    0x12,
                    0x0D,
                    0x0A,
                    0x06,
                    *b"user-a",
                    0x12,
                    0x01,
                    *b"m",
                    0x18,
                    0x01,
                ]
            ),
        )

    res = store_with(handler).read(
        [ReadOpInclusion(unit="user-a", materialization="m")]
    )
    assert seen["path"] == "/v1/materialization:readMaterializedOperations"
    assert seen["auth"] == "ClientSecret sec"
    assert seen["type"] == "application/x-protobuf"
    assert seen["body"] == bytes(
        [0x1A, 0x0D, 0x12, 0x0B, 0x0A, 0x06, *b"user-a", 0x12, 0x01, *b"m"]
    )
    assert res == [
        ReadResultInclusion(unit="user-a", materialization="m", included=True)
    ]


def test_variant_read_round_trip():
    seen = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen["body"] = req.content
        # ReadResult{variant_result{unit=u, mat=m, rule=r, variant=v}}
        inner = bytes([0x0A, 1, *b"u", 0x12, 1, *b"m", 0x1A, 1, *b"r", 0x22, 1, *b"v"])
        return httpx.Response(
            200, content=bytes([0x0A, len(inner) + 2, 0x0A, len(inner)]) + inner
        )

    res = store_with(handler).read(
        [ReadOpVariant(unit="u", materialization="m", rule="r")]
    )
    # ops[0].variant_read_op{unit, mat, rule}
    assert seen["body"] == bytes(
        [0x1A, 0x0B, 0x0A, 0x09, 0x0A, 1, *b"u", 0x12, 1, *b"m", 0x1A, 1, *b"r"]
    )
    assert res == [
        ReadResultVariant(unit="u", materialization="m", rule="r", variant="v")
    ]


def test_empty_variant_means_no_assignment():
    def handler(req: httpx.Request) -> httpx.Response:
        inner = bytes([0x0A, 1, *b"u", 0x12, 1, *b"m", 0x1A, 1, *b"r"])
        return httpx.Response(
            200, content=bytes([0x0A, len(inner) + 2, 0x0A, len(inner)]) + inner
        )

    res = store_with(handler).read(
        [ReadOpVariant(unit="u", materialization="m", rule="r")]
    )
    assert res == [
        ReadResultVariant(unit="u", materialization="m", rule="r", variant=None)
    ]


def test_empty_read_makes_no_request():
    def handler(req: httpx.Request) -> httpx.Response:
        raise AssertionError("no request expected")

    assert store_with(handler).read([]) == []


def test_write_wire_format():
    seen = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen.update(path=req.url.path, body=req.content)
        return httpx.Response(200)

    store_with(handler).write(
        [WriteOpVariant(unit="u", materialization="m", rule="r", variant="v")]
    )
    assert seen["path"] == "/v1/materialization:writeMaterializedOperations"
    assert seen["body"] == bytes(
        [0x0A, 0x0C, 0x0A, 1, *b"u", 0x12, 1, *b"m", 0x1A, 1, *b"r", 0x22, 1, *b"v"]
    )


def test_http_error_and_malformed_response_raise_without_the_secret():
    with pytest.raises(RuntimeError) as e:
        store_with(lambda r: httpx.Response(503)).read(
            [ReadOpInclusion(unit="u", materialization="m")]
        )
    assert "503" in str(e.value) and "sec" not in str(e.value).replace("HTTP", "")
    with pytest.raises(RuntimeError, match="malformed"):
        store_with(lambda r: httpx.Response(200, content=b"\x0a\xff")).read(
            [ReadOpInclusion(unit="u", materialization="m")]
        )


def test_transport_error_is_wrapped():
    def boom(req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused: " + str(req.url))

    with pytest.raises(RuntimeError) as e:
        store_with(boom).write(
            [WriteOpVariant(unit="u", materialization="m", rule="r", variant="v")]
        )
    assert "refused" not in str(e.value)
