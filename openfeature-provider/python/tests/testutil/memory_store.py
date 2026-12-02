"""A thread-safe in-memory MaterializationStore for tests. Not for production."""

import threading
from typing import Dict, List, Optional, Set, Tuple

from confidence.materialization import (
    ReadOpInclusion,
    ReadResultInclusion,
    ReadOp,
    ReadResult,
    ReadOpVariant,
    ReadResultVariant,
    WriteOpVariant,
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
        self.writes: List[WriteOpVariant] = []

    def read(self, ops: List[ReadOp]) -> List[ReadResult]:
        out: List[ReadResult] = []
        with self._lock:
            for op in ops:
                if isinstance(op, ReadOpVariant):
                    v = self.variants.get((op.unit, op.materialization, op.rule))
                    out.append(
                        ReadResultVariant(
                            unit=op.unit,
                            materialization=op.materialization,
                            rule=op.rule,
                            variant=v,
                        )
                    )
                elif isinstance(op, ReadOpInclusion):
                    included = (op.unit, op.materialization) in self.inclusions
                    out.append(
                        ReadResultInclusion(
                            unit=op.unit,
                            materialization=op.materialization,
                            included=included,
                        )
                    )
        return out

    def write(self, ops: List[WriteOpVariant]) -> None:
        with self._lock:
            for op in ops:
                self.writes.append(op)
                self.variants[(op.unit, op.materialization, op.rule)] = op.variant
