// Bundled wasm imports arrive compiled (Workers can't compile wasm at runtime).
declare module '*.wasm' {
  const module: WebAssembly.Module;
  export default module;
}
