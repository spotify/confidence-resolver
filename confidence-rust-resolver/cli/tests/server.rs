//! The HTTP API against a fake CDN and ingestion server, and the binary end to end.

use std::sync::Arc;
use std::time::Duration;

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use axum::body::Body;
use axum::http::{Request, StatusCode};
use confidence_resolver::codec::Codec;
use confidence_resolver::server::{router, App};
use confidence_resolver::token::TokenKey;
use confidence_resolver_core::cdn::{EncryptionKey, FetcherConfig};
use confidence_resolver_core::pb::confidence::flags::resolver::v1::{
    ResolveFlagsRequest, ResolveFlagsResponse,
};
use confidence_resolver_core::pb::confidence::flags::wasm::v1::ClientModule;
use confidence_resolver_core::{Engine, EngineConfig};
use http_body_util::BodyExt;
use prost::Message;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tower::ServiceExt;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const SECRET: &str = "test-secret";
const KEY: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const TOKEN_KEY: &str = "AAECAwQFBgcICQoLDA0ODw==";

async fn backend() -> MockServer {
    let server = MockServer::start().await;
    let wasm = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../openfeature-provider/testdata/modules/basic.wasm"
    ))
    .unwrap();
    let cipher = Aes256Gcm::new_from_slice(&hex::decode(KEY).unwrap()).unwrap();
    let cm = ClientModule {
        module: wasm,
        log_token: "tok".into(),
    };
    let mut body = vec![3u8; 12];
    body.extend(
        cipher
            .encrypt(Nonce::from_slice(&[3u8; 12]), cm.encode_to_vec().as_slice())
            .unwrap(),
    );
    Mock::given(method("GET"))
        .and(path(format!(
            "/modules/{}/openfeature_mt_1.wasm.enc",
            hex::encode(Sha256::digest(SECRET))
        )))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_bytes(body)
                .insert_header("etag", "\"a\""),
        )
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/flagLogs:write"))
        .respond_with(ResponseTemplate::new(200))
        .mount(&server)
        .await;
    server
}

async fn app(server: &MockServer, token_key: Option<&str>) -> (axum::Router, Engine) {
    let mut cfg = EngineConfig::new(SECRET, EncryptionKey::from_hex(KEY).unwrap());
    cfg.fetcher = FetcherConfig {
        base_url: server.uri(),
        registration_url: format!("{}/register", server.uri()),
        ..FetcherConfig::default()
    };
    cfg.ingest_base_url = server.uri();
    let engine = Engine::new(cfg).unwrap();
    engine.start(Duration::from_secs(10)).await.unwrap();
    let app = App {
        engine: engine.clone(),
        codec: Codec::new(),
        token_key: token_key.map(|k| TokenKey::from_base64(k).unwrap()),
    };
    (router(Arc::new(app)), engine)
}

async fn call(
    app: &axum::Router,
    uri: &str,
    content_type: &str,
    body: Vec<u8>,
) -> (StatusCode, Vec<u8>) {
    let req = Request::post(uri)
        .header("content-type", content_type)
        .body(Body::from(body))
        .unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    (
        status,
        resp.into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec(),
    )
}

async fn json_call(app: &axum::Router, uri: &str, body: Value) -> (StatusCode, Value) {
    let (status, bytes) = call(app, uri, "application/json", body.to_string().into_bytes()).await;
    (
        status,
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into())),
    )
}

fn resolve_body(apply: bool) -> Value {
    json!({
        "flags": ["flags/plain"],
        "evaluationContext": { "targeting_key": "u1" },
        "clientSecret": SECRET,
        "apply": apply,
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn resolves_json() {
    let server = backend().await;
    let (app, _) = app(&server, None).await;
    let (status, body) = json_call(&app, "/v1/flags:resolve", resolve_body(true)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let flag = &body["resolvedFlags"][0];
    assert_eq!(flag["flag"], "flags/plain");
    assert_eq!(flag["variant"], "flags/plain/variants/on");
    assert_eq!(flag["reason"], "RESOLVE_REASON_MATCH");
    assert_eq!(flag["value"]["count"], 42.0);
}

#[tokio::test(flavor = "multi_thread")]
async fn resolves_protobuf() {
    let server = backend().await;
    let (app, _) = app(&server, None).await;
    let req = ResolveFlagsRequest {
        flags: vec!["flags/plain".into()],
        evaluation_context: Some(prost_types_struct("u1")),
        client_secret: SECRET.into(),
        apply: true,
        ..Default::default()
    };
    let (status, body) = call(
        &app,
        "/v1/flags:resolve",
        "application/x-protobuf",
        req.encode_to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let resp = ResolveFlagsResponse::decode(body.as_slice()).unwrap();
    assert_eq!(resp.resolved_flags[0].variant, "flags/plain/variants/on");
}

fn prost_types_struct(unit: &str) -> prost_types::Struct {
    prost_types::Struct {
        fields: [(
            "targeting_key".to_string(),
            prost_types::Value {
                kind: Some(prost_types::value::Kind::StringValue(unit.into())),
            },
        )]
        .into(),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn rejects_unknown_client_and_bad_bodies() {
    let server = backend().await;
    let (app, _) = app(&server, None).await;
    let mut body = resolve_body(true);
    body["clientSecret"] = json!("nope");
    assert_eq!(
        json_call(&app, "/v1/flags:resolve", body).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        call(
            &app,
            "/v1/flags:resolve",
            "application/json",
            b"{not json".to_vec()
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        json_call(&app, "/v1/flags:resolve", json!({"flags": 7}))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
}

fn apply_body(token: &Value) -> Value {
    json!({
        "flags": [{ "flag": "flags/plain", "applyTime": "2026-12-06T10:00:00Z" }],
        "clientSecret": SECRET,
        "resolveToken": token,
        "sendTime": "2026-12-06T10:00:00Z",
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn deferred_apply_with_sealed_tokens() {
    let server = backend().await;
    let (app, _) = app(&server, Some(TOKEN_KEY)).await;
    let plain_app = self::app(&server, None).await.0;
    let (_, sealed) = json_call(&app, "/v1/flags:resolve", resolve_body(false)).await;
    let (_, plain) = json_call(&plain_app, "/v1/flags:resolve", resolve_body(false)).await;
    let (sealed_token, plain_token) = (&sealed["resolveToken"], &plain["resolveToken"]);
    assert!(sealed_token.is_string() && plain_token.is_string());
    // Sealed tokens are longer (nonce and tag) and differ from the module's.
    assert!(sealed_token.as_str().unwrap().len() > plain_token.as_str().unwrap().len());

    let (status, body) = json_call(&app, "/v1/flags:apply", apply_body(sealed_token)).await;
    assert_eq!((status, &body), (StatusCode::OK, &json!({})));
    // A module token can't be applied where tokens are sealed...
    assert_eq!(
        json_call(&app, "/v1/flags:apply", apply_body(plain_token))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    // ...and is applied as-is where they aren't.
    assert_eq!(
        json_call(&plain_app, "/v1/flags:apply", apply_body(plain_token))
            .await
            .0,
        StatusCode::OK
    );
    // An empty token (the SDK's background apply after apply=true) is a no-op.
    assert_eq!(
        json_call(&app, "/v1/flags:apply", apply_body(&json!("")))
            .await
            .0,
        StatusCode::OK
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn health_and_metrics() {
    let server = backend().await;
    let (app, engine) = app(&server, None).await;
    let get = |uri: &'static str| {
        let app = app.clone();
        async move {
            let resp = app
                .oneshot(Request::get(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            (
                resp.status(),
                String::from_utf8(
                    resp.into_body()
                        .collect()
                        .await
                        .unwrap()
                        .to_bytes()
                        .to_vec(),
                )
                .unwrap(),
            )
        }
    };
    assert_eq!(get("/healthz").await.0, StatusCode::OK);
    assert_eq!(get("/readyz").await.0, StatusCode::OK);
    json_call(&app, "/v1/flags:resolve", resolve_body(true)).await;
    let (status, text) = get("/metrics").await;
    assert_eq!(status, StatusCode::OK);
    assert!(text.contains("# TYPE"), "{text}");
    engine.close(Duration::from_secs(5)).await.unwrap();
    assert_eq!(get("/readyz").await.0, StatusCode::SERVICE_UNAVAILABLE);
}

/// Runs the binary on a Unix socket, resolves over it, and stops it with SIGTERM.
#[tokio::test(flavor = "multi_thread")]
async fn binary_serves_on_a_unix_socket() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let server = backend().await;
    let dir = std::env::temp_dir().join(format!("confidence-resolver-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let sock = dir.join("r.sock");
    let mut child = tokio::process::Command::new(env!("CARGO_BIN_EXE_confidence-resolver"))
        .args(["serve", "--listen", &format!("unix:{}", sock.display())])
        .env("CONFIDENCE_CLIENT_SECRET", SECRET)
        .env("CONFIDENCE_CLIENT_ENCRYPTION_KEY", KEY)
        .env("CONFIDENCE_CDN_URL", server.uri())
        .env(
            "CONFIDENCE_REGISTRATION_URL",
            format!("{}/register", server.uri()),
        )
        .env("CONFIDENCE_INGEST_URL", server.uri())
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    let body = resolve_body(true).to_string();
    let request = format!(
        "POST /v1/flags:resolve HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut response = String::new();
    for _ in 0..200 {
        if let Ok(mut s) = tokio::net::UnixStream::connect(&sock).await {
            s.write_all(request.as_bytes()).await.unwrap();
            response.clear();
            s.read_to_string(&mut response).await.unwrap();
            if response.starts_with("HTTP/1.1 200") {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    assert!(response.contains("flags/plain/variants/on"), "{response}");

    let pid = child.id().unwrap().to_string();
    std::process::Command::new("kill")
        .args(["-TERM", &pid])
        .status()
        .unwrap();
    let status = tokio::time::timeout(Duration::from_secs(15), child.wait())
        .await
        .expect("exited")
        .unwrap();
    assert!(status.success(), "{status}");
    // The final flush shipped the resolve's logs.
    let shipped = server
        .received_requests()
        .await
        .unwrap()
        .into_iter()
        .filter(|r| r.url.path() == "/v1/flagLogs:write")
        .count();
    assert!(shipped > 0);
    let _ = std::fs::remove_dir_all(dir);
}
