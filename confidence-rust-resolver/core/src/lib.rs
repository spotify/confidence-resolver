//! Runs compiled Confidence resolver modules (state-to-wasm, threaded variant `OPENFEATURE_MT_1`)
//! on wasmtime.
//!
//! The crate models a single module instance. A [`Generation`] is one compiled module version with
//! its shared memory; [`Generation::instance`] creates an [`Instance`], which owns one wasmtime
//! store and is used from one thread at a time. How instances are pooled across threads is the
//! caller's choice: the sidecar keeps one per worker thread, the OpenFeature provider a set of slots.
//!
//! The embedding contract is state-to-wasm's MEMORY.md; the Go provider's `internal/host` is the
//! reference host in this repository.

mod abi;
pub mod cdn;
mod engine;
mod envelope;
mod error;
mod filter;
mod generation;
pub mod ingest;
mod instance;
mod memory;
mod slot;

/// Generated protobuf types for the module API.
pub mod pb {
    #![allow(clippy::all, missing_docs)]
    include!(concat!(env!("OUT_DIR"), "/protos.rs"));

    /// The serialized FileDescriptorSet of these types and their dependencies, for proto3 JSON
    /// transcoding with a reflection library.
    pub const FILE_DESCRIPTOR_SET: &[u8] =
        include_bytes!(concat!(env!("OUT_DIR"), "/descriptor.bin"));
}

pub use abi::Optional;
pub use engine::{
    BoxFuture, Engine, EngineConfig, EngineError, Exposure, GenState, Lease, LogDelivery,
    MaterializationStore, StoreError,
};
pub use error::{Error, Result};
pub use filter::{DedupeFilter, Filter};
pub use generation::{new_engine, Config, Generation, DEFAULT_MAX_MEMORY_BYTES};
pub use instance::{Instance, Resolved, Step, Suspension};
pub use slot::{InstanceSlot, Instances, SlotPool};
