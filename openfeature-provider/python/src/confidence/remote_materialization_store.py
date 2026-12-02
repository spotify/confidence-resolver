"""Confidence's hosted materialization store: protobuf over HTTP on the resolver gateway.

The five small messages are encoded by hand (confidence.flags.resolver.v1, internal_api.proto), so
the old internal protos aren't needed.
"""

from typing import List, Optional

import httpx

from confidence._internal.host.envelope import (
    EnvelopeError,
    encode_bytes_field,
    iter_fields,
)
from confidence.materialization import (
    ReadResultInclusion,
    ReadOp,
    ReadResult,
    ReadOpVariant,
    ReadResultVariant,
    WriteOpVariant,
)

DEFAULT_URL = "https://resolver.confidence.dev"
READ_TIMEOUT = 2.0
WRITE_TIMEOUT = 5.0

# Message fields.
_READ_REQUEST_OPS = 3  # ReadOperationsRequest.ops
_READ_OP_VARIANT = 1  # ReadOp.variant_read_op
_READ_OP_INCLUSION = 2  # ReadOp.inclusion_read_op
_READ_RESULT_RESULTS = 1  # ReadOperationsResult.results
_RESULT_VARIANT = 1  # ReadResult.variant_result (VariantData)
_RESULT_INCLUSION = 2  # ReadResult.inclusion_result (InclusionData)
_WRITE_REQUEST_OPS = 1  # WriteOperationsRequest.store_variant_op (VariantData)
_UNIT, _MATERIALIZATION, _RULE = 1, 2, 3
_VARIANT = 4  # VariantData.variant
_INCLUDED = 3  # InclusionData.is_included (same number as the rule)


def _string(num: int, s: str) -> bytes:
    return encode_bytes_field(num, s.encode()) if s else b""


class RemoteMaterializationStore:
    """A MaterializationStore backed by Confidence's hosted store.

    Pass your own httpx client to share connections; otherwise the store owns one, released by
    close(). Reads time out after 2 s and writes after 5 s.
    """

    def __init__(
        self,
        client_secret: str,
        http_client: Optional[httpx.Client] = None,
        base_url: Optional[str] = None,
    ) -> None:
        self._secret = client_secret
        self._base_url = (base_url or DEFAULT_URL).rstrip("/")
        self._owns_client = http_client is None
        self._client = http_client or httpx.Client()

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def read(self, ops: List[ReadOp]) -> List[ReadResult]:
        if not ops:
            return []
        req = b""
        for op in ops:
            inner = _string(_UNIT, op.unit) + _string(
                _MATERIALIZATION, op.materialization
            )
            if isinstance(op, ReadOpVariant):
                kind, inner = _READ_OP_VARIANT, inner + _string(_RULE, op.rule)
            else:
                kind = _READ_OP_INCLUSION
            req += encode_bytes_field(
                _READ_REQUEST_OPS, encode_bytes_field(kind, inner)
            )
        body = self._post("readMaterializedOperations", req, READ_TIMEOUT)
        results: List[ReadResult] = []
        try:
            for num, _, value in iter_fields(body):
                if num != _READ_RESULT_RESULTS or not isinstance(value, bytes):
                    continue
                for kind, _, data in iter_fields(value):
                    if isinstance(data, bytes) and kind in (
                        _RESULT_VARIANT,
                        _RESULT_INCLUSION,
                    ):
                        results.append(_decode_result(kind, data))
        except (EnvelopeError, UnicodeDecodeError) as e:
            raise RuntimeError(
                f"materialization read: malformed response: {e}"
            ) from None
        return results

    def write(self, ops: List[WriteOpVariant]) -> None:
        req = b""
        for op in ops:
            inner = (
                _string(_UNIT, op.unit)
                + _string(_MATERIALIZATION, op.materialization)
                + _string(_RULE, op.rule)
                + _string(_VARIANT, op.variant)
            )
            req += encode_bytes_field(_WRITE_REQUEST_OPS, inner)
        self._post("writeMaterializedOperations", req, WRITE_TIMEOUT)

    def _post(self, method: str, body: bytes, timeout: float) -> bytes:
        try:
            resp = self._client.post(
                f"{self._base_url}/v1/materialization:{method}",
                content=body,
                headers={
                    "Content-Type": "application/x-protobuf",
                    "Authorization": f"ClientSecret {self._secret}",
                },
                timeout=timeout,
                follow_redirects=False,
            )
        except httpx.HTTPError as e:
            raise RuntimeError(
                f"materialization {method}: {type(e).__name__}"
            ) from None
        if resp.status_code != 200:
            raise RuntimeError(f"materialization {method}: HTTP {resp.status_code}")
        return resp.content


def _decode_result(kind: int, data: bytes) -> ReadResult:
    unit = materialization = rule = variant = ""
    included = False
    for num, _, value in iter_fields(data):
        if num == _UNIT and isinstance(value, bytes):
            unit = value.decode()
        elif num == _MATERIALIZATION and isinstance(value, bytes):
            materialization = value.decode()
        elif num == _RULE:
            if kind == _RESULT_VARIANT and isinstance(value, bytes):
                rule = value.decode()
            elif kind == _RESULT_INCLUSION:
                included = bool(value)
        elif num == _VARIANT and isinstance(value, bytes):
            variant = value.decode()
    if kind == _RESULT_VARIANT:
        return ReadResultVariant(
            unit=unit,
            materialization=materialization,
            rule=rule,
            variant=variant or None,
        )
    return ReadResultInclusion(
        unit=unit, materialization=materialization, included=included
    )
