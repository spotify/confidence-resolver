import pytest

from confidence.materialization import (
    MaterializationNotSupportedError,
    MaterializationStore,
    StoreAdapter,
    UnsupportedMaterializationStore,
    ReadOpVariant,
    ReadResultVariant,
    WriteOpVariant,
)
from confidence.proto.confidence.flags.wasm.v1 import api_pb2
from tests.testutil.memory_store import InMemoryStore

Record = api_pb2.Materialization.Record


def test_unsupported_store_raises_on_read_and_write():
    store = UnsupportedMaterializationStore()
    with pytest.raises(MaterializationNotSupportedError):
        store.read([ReadOpVariant(unit="u", materialization="m", rule="r")])
    with pytest.raises(MaterializationNotSupportedError):
        store.write(
            [WriteOpVariant(unit="u", materialization="m", rule="r", variant="v")]
        )


def test_stores_satisfy_the_protocol():
    stores: list[MaterializationStore] = [
        UnsupportedMaterializationStore(),
        InMemoryStore(),
    ]
    assert len(stores) == 2


def test_variant_result_without_variant_is_none():
    assert ReadResultVariant(unit="u", materialization="m", rule="r").variant is None


def test_adapter_reads_variants_and_inclusions_by_rule_presence():
    store = InMemoryStore(
        inclusions={("u1", "seg")}, variants={("u1", "mat", "rule"): "treatment"}
    )
    got = StoreAdapter(store).read(
        [
            Record(unit="u1", materialization="mat", rule="rule"),
            Record(unit="u1", materialization="seg"),
            Record(unit="u2", materialization="seg"),
        ]
    )
    assert got == [
        Record(unit="u1", materialization="mat", rule="rule", variant="treatment"),
        Record(unit="u1", materialization="seg"),
    ]


def test_adapter_empty_variant_means_no_assignment():
    store = InMemoryStore(variants={("u", "mat", "rule"): ""})
    got = StoreAdapter(store).read(
        [Record(unit="u", materialization="mat", rule="rule")]
    )
    assert got == []


def test_adapter_writes_variant_ops():
    store = InMemoryStore()
    StoreAdapter(store).write(
        [Record(unit="u", materialization="mat", rule="rule", variant="v")]
    )
    assert store.writes == [
        WriteOpVariant(unit="u", materialization="mat", rule="rule", variant="v")
    ]
