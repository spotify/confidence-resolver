use crate::pb::confidence::flags::wasm::v1::resolve_process_response::error::Code;

pub type Result<T, E = Error> = std::result::Result<T, E>;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// A module this host cannot run.
    #[error("invalid resolver module: {0}")]
    InvalidModule(String),
    /// Creating an instance failed.
    #[error("instantiate: {0:#}")]
    Instantiate(wasmtime::Error),
    /// A module call trapped. The generation is poisoned: its shared state may be inconsistent.
    #[error("module call failed: {0:#}")]
    Trap(wasmtime::Error),
    /// A call on a generation that an earlier trap poisoned.
    #[error("resolver module is poisoned by an earlier trap")]
    Poisoned,
    /// The module's memory is exhausted.
    #[error("module allocation of {0} bytes failed")]
    Alloc(usize),
    #[error("module returned a null slice")]
    NullSlice,
    #[error("module slice out of bounds")]
    OutOfBounds,
    #[error("malformed process response")]
    BadEnvelope,
    #[error("resolve suspended after resume")]
    SuspendedAfterResume,
    #[error("decode: {0}")]
    Decode(#[from] prost::DecodeError),
    /// The module rejected the request.
    #[error("resolve rejected ({}): {message}", code.as_str_name())]
    Rejected { code: Code, message: String },
    /// apply_flags returned a status this host doesn't know.
    #[error("apply_flags failed with status {0}")]
    Apply(i32),
}
