//! The sidecar's HTTP API, compatible with the online resolver's and the Cloudflare worker's.
//!
//!   POST /v1/flags:resolve     ResolveFlagsRequest → ResolveFlagsResponse
//!   POST /v1/flags:apply       ApplyFlagsRequest → ApplyFlagsResponse
//!   POST /v1/telemetry:upload  accepted and ignored
//!   GET  /metrics              the module's telemetry, Prometheus text
//!   GET  /healthz, /readyz     liveness; readiness (a module is installed)
//!
//! Bodies are protobuf with `Content-Type: application/x-protobuf` (what the SDKs send), else
//! proto3 JSON. Responses use the request's format.

use std::cell::RefCell;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use confidence_resolver_core::pb::confidence::flags::resolver::v1::{
    ApplyFlagsRequest, ResolveFlagsResponse,
};
use confidence_resolver_core::pb::confidence::flags::wasm::v1::resolve_process_response::error::Code;
use confidence_resolver_core::{
    Engine, EngineError, Error, Instance, InstanceSlot, Instances, Lease,
};
use prost::Message;
use prost_reflect::MessageDescriptor;

use crate::codec::Codec;
use crate::token::TokenKey;

const PROTOBUF: &str = "application/x-protobuf";

/// One instance per thread: the runtime's worker threads each keep their own, so resolves take no
/// locks.
pub struct ThreadSlots;

thread_local!(static SLOT: RefCell<InstanceSlot> = const { RefCell::new(InstanceSlot::new()) });

impl Instances for ThreadSlots {
    fn with<R>(
        &self,
        lease: &Lease,
        f: impl FnOnce(&mut Instance) -> R,
    ) -> confidence_resolver_core::Result<R> {
        SLOT.with_borrow_mut(|slot| slot.with(lease, f))
    }
}

pub struct App {
    pub engine: Engine,
    pub codec: Codec,
    /// Seals resolve tokens when set; otherwise they pass through as the module produced them.
    pub token_key: Option<TokenKey>,
}

pub fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/v1/flags:resolve", post(resolve))
        .route("/v1/flags:apply", post(apply))
        .route("/v1/telemetry:upload", post(|| async { StatusCode::OK }))
        .route("/metrics", get(metrics))
        .route("/healthz", get(|| async { StatusCode::OK }))
        .route("/readyz", get(ready))
        .with_state(app)
}

#[derive(Clone, Copy, PartialEq)]
enum Format {
    Protobuf,
    Json,
}

impl Format {
    fn of(headers: &HeaderMap) -> Self {
        let ct = headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if ct.starts_with(PROTOBUF) {
            Format::Protobuf
        } else {
            Format::Json
        }
    }
}

enum Failure {
    BadRequest(String),
    Engine(EngineError),
    Internal(String),
}

/// An internal error: the caller gets an id to match against the log, not the error.
fn internal(error: &dyn std::fmt::Display) -> Response {
    let mut id = [0u8; 4];
    let _ = getrandom::fill(&mut id);
    let id: String = id.iter().map(|b| format!("{b:02x}")).collect();
    tracing::error!(error = %error, id, "internal error");
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        format!("internal error [{id}]"),
    )
        .into_response()
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        match self {
            Failure::BadRequest(m) => (StatusCode::BAD_REQUEST, m).into_response(),
            Failure::Internal(m) => internal(&m),
            Failure::Engine(e) => match e {
                EngineError::NotReady | EngineError::Closed => {
                    (StatusCode::SERVICE_UNAVAILABLE, e.to_string()).into_response()
                }
                EngineError::Host(Error::Rejected {
                    code: Code::Unauthenticated,
                    message,
                }) => (StatusCode::UNAUTHORIZED, message).into_response(),
                EngineError::Host(Error::Rejected { message, .. }) => {
                    (StatusCode::BAD_REQUEST, message).into_response()
                }
                e => internal(&e),
            },
        }
    }
}

impl From<EngineError> for Failure {
    fn from(e: EngineError) -> Self {
        Failure::Engine(e)
    }
}

impl App {
    fn decode_body(
        &self,
        format: Format,
        desc: &MessageDescriptor,
        body: Bytes,
    ) -> Result<Bytes, Failure> {
        match format {
            Format::Protobuf => Ok(body),
            Format::Json => self
                .codec
                .from_json(desc, &body)
                .map(Bytes::from)
                .map_err(|e| Failure::BadRequest(format!("Invalid request payload: {e}"))),
        }
    }

    fn respond(
        &self,
        format: Format,
        desc: &MessageDescriptor,
        bytes: Vec<u8>,
    ) -> Result<Response, Failure> {
        Ok(match format {
            Format::Protobuf => ([(header::CONTENT_TYPE, PROTOBUF)], bytes).into_response(),
            Format::Json => {
                let json = self
                    .codec
                    .to_json(desc, &bytes)
                    .map_err(Failure::Internal)?;
                ([(header::CONTENT_TYPE, "application/json")], json).into_response()
            }
        })
    }
}

async fn resolve(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, Failure> {
    let format = Format::of(&headers);
    let request = app.decode_body(format, &app.codec.resolve_request, body)?;
    let resolved = app
        .engine
        .resolve(&ThreadSlots, &request, &[], true, None)
        .await?;
    let mut response = resolved.response.unwrap_or_default();
    if let Some(key) = &app.token_key {
        let mut msg = ResolveFlagsResponse::decode(response.as_slice())
            .map_err(|e| Failure::Internal(format!("module response: {e}")))?;
        if !msg.resolve_token.is_empty() {
            msg.resolve_token = key.seal(&msg.resolve_token);
            response = msg.encode_to_vec();
        }
    }
    app.respond(format, &app.codec.resolve_response, response)
}

async fn apply(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, Failure> {
    let format = Format::of(&headers);
    let mut request = app.decode_body(format, &app.codec.apply_request, body)?;
    let mut msg = ApplyFlagsRequest::decode(request.as_ref())
        .map_err(|e| Failure::BadRequest(format!("Invalid request payload: {e}")))?;
    // SDKs that resolved with apply=true send a background apply with an empty token: nothing to do.
    if !msg.resolve_token.is_empty() {
        if let Some(key) = &app.token_key {
            msg.resolve_token = key
                .open(&msg.resolve_token)
                .map_err(|e| Failure::BadRequest(e.to_string()))?;
            request = Bytes::from(msg.encode_to_vec());
        }
        app.engine.apply_flags(&ThreadSlots, &request)?;
    }
    app.respond(format, &app.codec.apply_response, Vec::new())
}

async fn metrics(State(app): State<Arc<App>>) -> Result<Response, Failure> {
    let text = app.engine.metrics(false)?.unwrap_or_default();
    Ok(([(header::CONTENT_TYPE, "text/plain; version=0.0.4")], text).into_response())
}

async fn ready(State(app): State<Arc<App>>) -> StatusCode {
    match app.engine.lease() {
        Ok(_) => StatusCode::OK,
        Err(_) => StatusCode::SERVICE_UNAVAILABLE,
    }
}
