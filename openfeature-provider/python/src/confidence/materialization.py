"""Materialization store API: sticky assignments and materialized segments.

Materializations support two use cases:
1. Sticky assignments: consistent variant assignments across evaluations, even when targeting
   attributes change.
2. Custom targeting via materialized segments: precomputed sets of identifiers.
"""

from dataclasses import dataclass
from typing import List, Optional, Protocol, Union

from confidence.proto.confidence.flags.wasm.v1 import api_pb2


@dataclass
class ReadOpVariant:
    """Query operation to retrieve the variant assignment for a unit and rule.

    Used for sticky assignments to fetch the previously assigned variant.

    Attributes:
        materialization: The materialization context identifier
        unit: The entity identifier (user ID, session ID, etc.)
        rule: The targeting rule identifier
    """

    materialization: str
    unit: str
    rule: str


@dataclass
class ReadResultVariant:
    """Result containing the variant assignment for a unit and rule.

    Used for sticky assignments - returns the previously assigned variant for a
    unit and targeting rule combination.

    Attributes:
        materialization: The materialization context identifier
        unit: The entity identifier (user ID, session ID, etc.)
        rule: The targeting rule identifier
        variant: The assigned variant name, or None if no assignment exists
    """

    materialization: str
    unit: str
    rule: str
    variant: Optional[str] = None


@dataclass
class WriteOpVariant:
    """A variant assignment write operation.

    Used to store sticky variant assignments, recording which variant a unit
    (user, session, etc.) should receive for a specific targeting rule.

    Attributes:
        materialization: The materialization context identifier
        unit: The entity identifier (user ID, session ID, etc.)
        rule: The targeting rule identifier
        variant: The assigned variant name
    """

    materialization: str
    unit: str
    rule: str
    variant: str


@dataclass
class ReadOpInclusion:
    """Query operation to check if a unit is included in a materialized segment.

    Used for custom targeting via materialized segments - checks if a unit
    is part of a precomputed set of identifiers.

    Attributes:
        materialization: The materialization context identifier
        unit: The entity identifier (user ID, session ID, etc.)
    """

    materialization: str
    unit: str


@dataclass
class ReadResultInclusion:
    """Result containing whether a unit is included in a materialized segment.

    Attributes:
        materialization: The materialization context identifier
        unit: The entity identifier (user ID, session ID, etc.)
        included: Whether the unit is included in the segment
    """

    materialization: str
    unit: str
    included: bool


class MaterializationNotSupportedError(Exception):
    """Raised when a MaterializationStore doesn't support the requested operation.

    Flags that need materializations then resolve with a general error, and
    the default value is returned.
    """

    def __init__(
        self, message: str = "materialization operation not supported"
    ) -> None:
        super().__init__(message)
        self.message = message


# Type aliases for read operations and results
ReadOp = Union[ReadOpVariant, ReadOpInclusion]
ReadResult = Union[ReadResultVariant, ReadResultInclusion]


class MaterializationStore(Protocol):
    """Storage abstraction for materialization data used in flag resolution.

    Materializations support two key use cases:
    1. Sticky Assignments: Maintain consistent variant assignments across
       evaluations even when targeting attributes change.
    2. Custom Targeting via Materialized Segments: Precomputed sets of
       identifiers that should be targeted.

    Thread Safety: Implementations must be thread-safe as they may be called
    concurrently from multiple threads resolving flags in parallel.
    """

    def read(self, ops: List[ReadOp]) -> List[ReadResult]:
        """Perform a batch read of materialization data.

        Args:
            ops: The list of read operations to perform
                (ReadOpVariant or ReadOpInclusion)

        Returns:
            The read results (ReadResultVariant or ReadResultInclusion)

        Raises:
            MaterializationNotSupportedError: If the store doesn't support reads
        """
        ...

    def write(self, ops: List[WriteOpVariant]) -> None:
        """Perform a batch write of materialization data.

        Args:
            ops: The list of write operations to perform

        Raises:
            MaterializationNotSupportedError: If the store doesn't support writes
        """
        ...


class UnsupportedMaterializationStore:
    """A MaterializationStore that always raises MaterializationNotSupportedError.

    This is the default store: flags that need materializations fail with a
    general error until a real store is configured.
    """

    def read(self, ops: List[ReadOp]) -> List[ReadResult]:
        """Read always raises MaterializationNotSupportedError.

        Args:
            ops: The list of read operations to perform

        Raises:
            MaterializationNotSupportedError: Always raised
        """
        raise MaterializationNotSupportedError("materialization read not supported")

    def write(self, ops: List[WriteOpVariant]) -> None:
        """Write always raises MaterializationNotSupportedError.

        Args:
            ops: The list of write operations to perform

        Raises:
            MaterializationNotSupportedError: Always raised
        """
        raise MaterializationNotSupportedError("materialization write not supported")


class StoreAdapter:
    """Adapts a MaterializationStore to the module's flat records.

    A record with a rule is a sticky variant read, one without is a segment inclusion read.
    Absent results mean "no assignment" and "not included"; so does an empty variant.
    """

    def __init__(self, store: MaterializationStore) -> None:
        self.store = store

    def read(
        self, requested: List[api_pb2.Materialization.Record]
    ) -> List[api_pb2.Materialization.Record]:
        ops: List[ReadOp] = [
            ReadOpVariant(unit=r.unit, materialization=r.materialization, rule=r.rule)
            if r.rule
            else ReadOpInclusion(unit=r.unit, materialization=r.materialization)
            for r in requested
        ]
        records = []
        for res in self.store.read(ops):
            if isinstance(res, ReadResultVariant):
                if res.variant:
                    records.append(
                        api_pb2.Materialization.Record(
                            unit=res.unit,
                            materialization=res.materialization,
                            rule=res.rule,
                            variant=res.variant,
                        )
                    )
            elif res.included:
                records.append(
                    api_pb2.Materialization.Record(
                        unit=res.unit, materialization=res.materialization
                    )
                )
        return records

    def write(self, assignments: List[api_pb2.Materialization.Record]) -> None:
        self.store.write(
            [
                WriteOpVariant(
                    unit=r.unit,
                    materialization=r.materialization,
                    rule=r.rule,
                    variant=r.variant,
                )
                for r in assignments
            ]
        )
