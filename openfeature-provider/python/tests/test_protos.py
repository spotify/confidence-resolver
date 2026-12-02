import importlib
import pkgutil

import confidence.proto as proto


def test_all_generated_protos_import():
    names = [m.name for m in pkgutil.walk_packages(proto.__path__, "confidence.proto.")]
    assert any(n.endswith("wasm.v1.api_pb2") for n in names)
    for name in names:
        importlib.import_module(name)
