# Provider protos

Verbatim copies; don't edit them here.

- `confidence/` — from state-to-wasm `protos/src/main/proto` at
  `a5fe2d90c91457e434387023fe354d2d4285f8e0` (release 1.0.112). Only the files providers use: the module API
  (`flags/wasm/v1`) and the messages it references.
- `google/api/field_behavior.proto`, `google/type/decimal.proto` — from
  `com.google.api.grpc:proto-google-common-protos:2.65.0`, the version state-to-wasm builds with.
  `google/protobuf/*` ships with protoc.

To update, copy the same files from a newer state-to-wasm commit, record its SHA above, and check
that the set still compiles:

```bash
protoc -I openfeature-provider/proto --descriptor_set_out=/dev/null \
  $(cd openfeature-provider/proto && find . -name '*.proto' | sed 's|^\./||')
```
