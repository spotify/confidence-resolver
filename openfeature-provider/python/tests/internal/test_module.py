import pytest
import wasmtime

from confidence._internal.host.module import (
    REQUIRED_EXPORTS,
    InvalidModuleError,
    compile_module,
)

ST_MEMORY = '(memory (export "memory") 2)'


def abi_module(
    memory: str = ST_MEMORY, imports: str = "", drop: str = "", **exports: str
) -> bytes:
    """A stub module with every required export, plus overrides as WAT func signatures."""
    sigs = {
        name: f"(param {' '.join(p)}) (result {' '.join(r)})"
        for name, (p, r) in REQUIRED_EXPORTS.items()
    }
    sigs.update(exports)
    sigs.pop(drop, None)
    funcs = "".join(f'(func (export "{n}") {s} unreachable)' for n, s in sigs.items())
    return bytes(wasmtime.wat2wasm(f"(module {imports} {memory} {funcs})"))


def test_compiles_st_fixture(st_module):
    assert st_module.min_pages > 0
    assert st_module.optional == {
        "allocated_bytes",
        "metrics_snapshot",
        "observe_client_resolve_latency",
        "unpack_bitsets",
    }


def test_compiles_minimal_abi():
    m = compile_module(abi_module())
    assert m.min_pages == 2 and m.optional == frozenset()


def test_rejects_mt_fixture(basic_mt_wasm):
    with pytest.raises(InvalidModuleError, match="threaded \\(OPENFEATURE_MT_1\\)"):
        compile_module(basic_mt_wasm)


@pytest.mark.parametrize(
    "wasm, want",
    [
        pytest.param(b"not wasm", "invalid resolver module", id="garbage"),
        pytest.param(
            abi_module(destroy_instance="(param) (result)"),
            "OPENFEATURE_MT_1",
            id="destroy_instance",
        ),
        pytest.param(
            abi_module(memory='(memory (export "memory") 1 2 shared)'),
            "OPENFEATURE_MT_1",
            id="shared memory",
        ),
        pytest.param(
            abi_module(
                memory='(import "env" "memory" (memory 1)) (export "memory" (memory 0))'
            ),
            "must not import memory",
            id="memory import",
        ),
        pytest.param(abi_module(memory=""), "missing export memory", id="no memory"),
        pytest.param(
            abi_module(drop="alloc"), "missing export alloc", id="missing export"
        ),
        pytest.param(
            abi_module(alloc="(param i64) (result i32)"),
            "export alloc: signature",
            id="wrong sig",
        ),
        pytest.param(
            abi_module(unpack_bitsets="(param i32)"),
            "export unpack_bitsets: signature",
            id="wrong optional sig",
        ),
        pytest.param(
            abi_module(imports='(import "env" "nope" (func))'),
            "unknown import env.nope",
            id="unknown import",
        ),
        pytest.param(
            abi_module(imports='(import "env" "current_time" (func (result i32)))'),
            "import env.current_time: signature",
            id="wrong import sig",
        ),
    ],
)
def test_rejects(wasm, want):
    with pytest.raises(InvalidModuleError, match=want):
        compile_module(wasm)
