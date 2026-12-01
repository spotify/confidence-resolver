"""A thread-safe in-memory MaterializationStore for tests. Not for production."""

import threading
from typing import Dict, List, Optional, Set, Tuple

from confidence.materialization import (
    InclusionReadOp,
    InclusionReadResult,
    ReadOp,
    ReadResult,
    VariantReadOp,
    VariantReadResult,
    VariantWriteOp,
)


class InMemoryStore:
    def __init__(
        self,
        inclusions: Optional[Set[Tuple[str, str]]] = None,
        variants: Optional[Dict[Tuple[str, str, str], str]] = None,
    ) -> None:
        self._lock = threading.Lock()
        self.inclusions = set(inclusions or ())
        self.variants = dict(variants or {})
        self.writes: List[VariantWriteOp] = []

    def read(self, ops: List[ReadOp]) -> List[ReadResult]:
        out: List[ReadResult] = []
        with self._lock:
            for op in ops:
                if isinstance(op, VariantReadOp):
                    v = self.variants.get((op.unit, op.materialization, op.rule))
                    out.append(
                        VariantReadResult(op.unit, op.materialization, op.rule, v)
                    )
                elif isinstance(op, InclusionReadOp):
                    included = (op.unit, op.materialization) in self.inclusions
                    out.append(
                        InclusionReadResult(op.unit, op.materialization, included)
                    )
        return out

    def write(self, ops: List[VariantWriteOp]) -> None:
        with self._lock:
            for op in ops:
                self.writes.append(op)
                self.variants[(op.unit, op.materialization, op.rule)] = op.variant
