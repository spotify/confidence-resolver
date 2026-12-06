// Generates the module API types from the provider protos (openfeature-provider/proto), which are
// verbatim copies of state-to-wasm's. protox parses them in Rust, so no protoc is needed.
fn main() {
    let root = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../openfeature-provider/proto"
    );
    println!("cargo:rerun-if-changed={root}");
    let fds = protox::compile(
        [
            "confidence/flags/wasm/v1/api.proto",
            "confidence/flags/wasm/v1/client_module.proto",
            "confidence/flags/resolver/v1/api.proto",
        ],
        [root],
    )
    .expect("compile protos");
    // The descriptors, for callers that transcode proto3 JSON at runtime.
    let out = std::env::var("OUT_DIR").unwrap();
    std::fs::write(
        format!("{out}/descriptor.bin"),
        prost::Message::encode_to_vec(&fds),
    )
    .expect("write descriptor set");
    prost_build::Config::new()
        .include_file("protos.rs")
        .compile_fds(fds)
        .expect("generate protos");
}
