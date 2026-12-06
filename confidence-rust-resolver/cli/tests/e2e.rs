//! End-to-end tests of `serve` against the production module CDN and ingestion, with the e2e
//! credential: CONFIDENCE_CLIENT_SECRET and CONFIDENCE_CLIENT_ENCRYPTION_KEY. `make test` skips
//! them (they are named e2e_*); `make test-e2e` runs only them. Flag logs go to production
//! ingestion.
//!
//! The flags are the other providers' e2e flags (see the Go provider's e2e_test.go).

use std::path::{Path, PathBuf};
use std::time::Duration;

use confidence_resolver_core::pb::confidence::flags::resolver::v1::{
    ResolveFlagsRequest, ResolveFlagsResponse,
};
use prost::Message;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

const INCLUDED_UNIT: &str = "user-a";
const EXCLUDED_UNIT: &str = "user-x";
const TOKEN_KEY: &str = "AAECAwQFBgcICQoLDA0ODw==";

fn credentials() -> Option<(String, String)> {
    match (
        std::env::var("CONFIDENCE_CLIENT_SECRET"),
        std::env::var("CONFIDENCE_CLIENT_ENCRYPTION_KEY"),
    ) {
        (Ok(s), Ok(k)) if !s.is_empty() && !k.is_empty() => Some((s, k)),
        _ if std::env::var("CI").is_ok() => panic!(
            "CONFIDENCE_CLIENT_SECRET and CONFIDENCE_CLIENT_ENCRYPTION_KEY must be set in CI"
        ),
        _ => None,
    }
}

/// One HTTP/1.1 request over the socket; returns the status and body.
async fn http(
    sock: &Path,
    method: &str,
    path: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<(u16, Vec<u8>)> {
    let mut s = UnixStream::connect(sock).await?;
    let head = format!(
        "{method} {path} HTTP/1.1\r\nHost: resolver\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    s.write_all(head.as_bytes()).await?;
    s.write_all(body).await?;
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).await?;
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("response head");
    let status = std::str::from_utf8(&raw[9..12]).unwrap().parse().unwrap();
    Ok((status, raw[split + 4..].to_vec()))
}

async fn json_post(sock: &Path, path: &str, body: Value) -> (u16, Value) {
    let (status, body) = http(
        sock,
        "POST",
        path,
        "application/json",
        body.to_string().as_bytes(),
    )
    .await
    .unwrap();
    (
        status,
        serde_json::from_slice(&body)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&body).into())),
    )
}

fn resolve_body(secret: &str, flag: &str, context: Value, apply: bool) -> Value {
    json!({ "flags": [flag], "evaluationContext": context, "clientSecret": secret, "apply": apply })
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_serve() {
    let Some((secret, key)) = credentials() else {
        eprintln!("skipped: CONFIDENCE_CLIENT_SECRET and CONFIDENCE_CLIENT_ENCRYPTION_KEY not set");
        return;
    };
    let dir: PathBuf =
        std::env::temp_dir().join(format!("confidence-resolver-e2e-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let sock = dir.join("r.sock");
    let child = tokio::process::Command::new(env!("CARGO_BIN_EXE_confidence-resolver"))
        .args(["serve", "--listen", &format!("unix:{}", sock.display())])
        .env("CONFIDENCE_CLIENT_SECRET", &secret)
        .env("CONFIDENCE_CLIENT_ENCRYPTION_KEY", &key)
        .env("CONFIDENCE_RESOLVE_TOKEN_KEY", TOKEN_KEY)
        .env("RUST_LOG", "info")
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();

    // Ready once a module is installed.
    let mut ready = false;
    for _ in 0..600 {
        if let Ok((200, _)) = http(&sock, "GET", "/readyz", "text/plain", b"").await {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(ready, "not ready within 60s");

    // A materialized segment, decided by the module without a store: inclusion and exclusion.
    for (unit, variant) in [
        (
            INCLUDED_UNIT,
            "flags/custom-targeted-flag/variants/cake-exclamation",
        ),
        (EXCLUDED_UNIT, "flags/custom-targeted-flag/variants/default"),
    ] {
        let (status, body) = json_post(
            &sock,
            "/v1/flags:resolve",
            resolve_body(
                &secret,
                "flags/custom-targeted-flag",
                json!({"user_id": unit}),
                true,
            ),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(
            body["resolvedFlags"][0]["variant"], variant,
            "{unit}: {body}"
        );
    }

    // The same over protobuf, as the SDKs send it.
    let req = ResolveFlagsRequest {
        flags: vec!["flags/custom-targeted-flag".into()],
        evaluation_context: Some(prost_types::Struct {
            fields: [(
                "user_id".to_string(),
                prost_types::Value {
                    kind: Some(prost_types::value::Kind::StringValue(INCLUDED_UNIT.into())),
                },
            )]
            .into(),
        }),
        client_secret: secret.clone(),
        apply: true,
        ..Default::default()
    };
    let (status, body) = http(
        &sock,
        "POST",
        "/v1/flags:resolve",
        "application/x-protobuf",
        &req.encode_to_vec(),
    )
    .await
    .unwrap();
    assert_eq!(status, 200);
    let resp = ResolveFlagsResponse::decode(body.as_slice()).unwrap();
    assert_eq!(
        resp.resolved_flags[0].variant,
        "flags/custom-targeted-flag/variants/cake-exclamation"
    );

    // A plain match.
    let (status, body) = json_post(
        &sock,
        "/v1/flags:resolve",
        resolve_body(
            &secret,
            "flags/web-sdk-e2e-flag",
            json!({"targeting_key": "test-a", "sticky": false}),
            true,
        ),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body["resolvedFlags"][0]["reason"], "RESOLVE_REASON_MATCH",
        "{body}"
    );
    assert_eq!(body["resolvedFlags"][0]["value"]["bool"], false, "{body}");

    // A sticky assignment needs a materialization store, which serve doesn't have yet.
    let (status, body) = json_post(
        &sock,
        "/v1/flags:resolve",
        resolve_body(
            &secret,
            "flags/web-sdk-e2e-flag",
            json!({"targeting_key": "test-3", "sticky": true}),
            false,
        ),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body["resolvedFlags"][0]["reason"], "RESOLVE_REASON_MATERIALIZATION_NOT_SUPPORTED",
        "{body}"
    );

    // Deferred apply with a sealed token.
    let (_, body) = json_post(
        &sock,
        "/v1/flags:resolve",
        resolve_body(
            &secret,
            "flags/custom-targeted-flag",
            json!({"user_id": INCLUDED_UNIT}),
            false,
        ),
    )
    .await;
    let token = body["resolveToken"].clone();
    assert!(token.as_str().is_some_and(|t| !t.is_empty()), "{body}");
    let (status, body) = json_post(
        &sock,
        "/v1/flags:apply",
        json!({
            "flags": [{ "flag": "flags/custom-targeted-flag", "applyTime": "2026-12-06T10:00:00Z" }],
            "clientSecret": secret,
            "resolveToken": token,
            "sendTime": "2026-12-06T10:00:00Z",
        }),
    )
    .await;
    assert_eq!((status, &body), (200, &json!({})), "{body}");

    let (status, metrics) = http(&sock, "GET", "/metrics", "text/plain", b"")
        .await
        .unwrap();
    assert_eq!(status, 200);
    assert!(String::from_utf8_lossy(&metrics).contains("# TYPE"));

    // Shut down: the final flush ships the logs to production ingestion.
    let pid = child.id().unwrap().to_string();
    std::process::Command::new("kill")
        .args(["-TERM", &pid])
        .status()
        .unwrap();
    let out = tokio::time::timeout(Duration::from_secs(30), child.wait_with_output())
        .await
        .expect("exited")
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{}\n{stderr}", out.status);
    let summary = stderr
        .lines()
        .find(|l| l.contains("flag log batches"))
        .unwrap_or_else(|| panic!("no delivery summary:\n{stderr}"));
    let count = |name: &str| -> u64 {
        let at = summary
            .find(&format!("{name}="))
            .unwrap_or_else(|| panic!("{name} missing: {summary}"))
            + name.len()
            + 1;
        summary[at..]
            .split(|c: char| !c.is_ascii_digit())
            .next()
            .unwrap()
            .parse()
            .unwrap()
    };
    assert!(count("delivered") > 0, "{summary}");
    assert_eq!((count("failed"), count("dropped")), (0, 0), "{summary}");
    let _ = std::fs::remove_dir_all(dir);
}
