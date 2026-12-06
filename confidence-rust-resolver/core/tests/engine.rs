//! The engine against a fake CDN and ingestion server.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use confidence_resolver_core::cdn::{EncryptionKey, FetcherConfig};
use confidence_resolver_core::pb::confidence::flags::resolver::v1::ResolveFlagsRequest;
use confidence_resolver_core::pb::confidence::flags::wasm::v1::materialization::Record;
use confidence_resolver_core::pb::confidence::flags::wasm::v1::{
    ClientModule, EvaluateRequest, WriteFlagLogsRequest,
};
use confidence_resolver_core::*;
use prost::Message;
use prost_types::{value::Kind, Struct, Value};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex as AsyncMutex, Notify};
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const SECRET: &str = "test-secret";
const KEY: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const HOUR: Duration = Duration::from_secs(3600);

fn wasm() -> Vec<u8> {
    std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../openfeature-provider/testdata/modules/basic.wasm"
    ))
    .unwrap()
}

/// Serves basic.wasm with log_token and etag, replacing whatever the CDN served before.
async fn publish(server: &MockServer, log_token: &str, etag: &str) {
    let cipher = Aes256Gcm::new_from_slice(&hex::decode(KEY).unwrap()).unwrap();
    let cm = ClientModule {
        module: wasm(),
        log_token: log_token.into(),
    };
    let mut body = vec![9u8; 12];
    body.extend(
        cipher
            .encrypt(Nonce::from_slice(&[9u8; 12]), cm.encode_to_vec().as_slice())
            .unwrap(),
    );
    let module_path = format!(
        "/modules/{}/openfeature_mt_1.wasm.enc",
        hex::encode(Sha256::digest(SECRET))
    );
    let priority = u8::MAX - etag.len() as u8; // a later publish (longer etag) wins
    Mock::given(method("GET"))
        .and(path(module_path.clone()))
        .and(IfNoneMatch(etag.into(), true))
        .respond_with(ResponseTemplate::new(304))
        .with_priority(priority)
        .mount(server)
        .await;
    Mock::given(method("GET"))
        .and(path(module_path))
        .and(IfNoneMatch(etag.into(), false))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_bytes(body)
                .insert_header("etag", etag),
        )
        .with_priority(priority)
        .mount(server)
        .await;
}

/// Matches requests whose If-None-Match is (or isn't) the given ETag.
struct IfNoneMatch(String, bool);

impl wiremock::Match for IfNoneMatch {
    fn matches(&self, req: &wiremock::Request) -> bool {
        req.headers
            .get("if-none-match")
            .is_some_and(|v| v == self.0.as_str())
            == self.1
    }
}

async fn backend() -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/flagLogs:write"))
        .respond_with(ResponseTemplate::new(200))
        .mount(&server)
        .await;
    server
}

fn config(server: &MockServer) -> EngineConfig {
    let mut cfg = EngineConfig::new(SECRET, EncryptionKey::from_hex(KEY).unwrap());
    cfg.fetcher = FetcherConfig {
        base_url: server.uri(),
        registration_url: format!("{}/register", server.uri()),
        ..FetcherConfig::default()
    };
    cfg.ingest_base_url = server.uri();
    cfg.poll_interval = HOUR;
    cfg.flush_interval = HOUR;
    cfg.retry_interval = Duration::from_millis(20);
    cfg
}

async fn started(server: &MockServer) -> Engine {
    let engine = Engine::new(config(server)).unwrap();
    engine.start(Duration::from_secs(10)).await.unwrap();
    engine
}

fn request(unit: &str, flag: &str) -> Vec<u8> {
    ResolveFlagsRequest {
        flags: vec![flag.into()],
        evaluation_context: Some(Struct {
            fields: BTreeMap::from([(
                "targeting_key".to_string(),
                Value {
                    kind: Some(Kind::StringValue(unit.into())),
                },
            )]),
        }),
        client_secret: SECRET.into(),
        apply: true,
        ..Default::default()
    }
    .encode_to_vec()
}

fn eval(key: &str) -> EvaluateRequest {
    EvaluateRequest {
        flag_key: key.into(),
        default_value: Some(Value {
            kind: Some(Kind::NumberValue(-1.0)),
        }),
        expected_schema: None,
    }
}

fn number(r: &Resolved) -> f64 {
    match r.details[0].value.as_ref().and_then(|v| v.kind.as_ref()) {
        Some(Kind::NumberValue(n)) => *n,
        other => panic!("not a number: {other:?}"),
    }
}

/// Flag-log batches the fake ingestion received with log_token.
async fn shipped(server: &MockServer, log_token: &str) -> Vec<WriteFlagLogsRequest> {
    let auth = format!("Bearer {log_token}");
    server
        .received_requests()
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|r| {
            r.url.path() == "/v1/flagLogs:write"
                && r.headers
                    .get("authorization")
                    .is_some_and(|v| v == auth.as_str())
        })
        .map(|r| WriteFlagLogsRequest::decode(r.body.as_slice()).unwrap())
        .collect()
}

async fn eventually_shipped(server: &MockServer, log_token: &str) -> Vec<WriteFlagLogsRequest> {
    for _ in 0..100 {
        let batches = shipped(server, log_token).await;
        if !batches.is_empty() {
            return batches;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("nothing shipped with {log_token}");
}

#[tokio::test(flavor = "multi_thread")]
async fn resolves_once_started() {
    let server = backend().await;
    publish(&server, "tok-1", "\"a\"").await;
    let engine = Engine::new(config(&server)).unwrap();
    assert!(matches!(engine.lease(), Err(EngineError::NotReady)));
    engine.start(Duration::from_secs(10)).await.unwrap();
    let pool = SlotPool::new(2);
    let r = engine
        .resolve(
            &pool,
            &request("u1", "flags/plain"),
            &[eval("plain.count")],
            false,
            None,
        )
        .await
        .unwrap();
    assert_eq!(number(&r), 42.0);
}

#[tokio::test(flavor = "multi_thread")]
async fn start_fails_terminally_on_bad_key() {
    let server = backend().await;
    publish(&server, "tok-1", "\"a\"").await;
    let mut cfg = config(&server);
    cfg.encryption_key = EncryptionKey::from_hex(&"ff".repeat(32)).unwrap();
    let engine = Engine::new(cfg).unwrap();
    assert!(matches!(
        engine.start(Duration::from_secs(10)).await,
        Err(EngineError::Terminal(_))
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn start_times_out_then_becomes_ready() {
    let server = backend().await; // nothing published: 404s
    let ready = Arc::new(Notify::new());
    let mut cfg = config(&server);
    let r = ready.clone();
    cfg.on_ready = Arc::new(move || r.notify_one());
    cfg.poll_interval = Duration::from_millis(50);
    let engine = Engine::new(cfg).unwrap();
    assert!(matches!(
        engine.start(Duration::from_millis(200)).await,
        Err(EngineError::StartTimeout { .. })
    ));
    publish(&server, "tok-1", "\"a\"").await;
    tokio::time::timeout(Duration::from_secs(5), ready.notified())
        .await
        .expect("on_ready");
    assert!(engine.lease().is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn swap_flushes_the_retired_generation() {
    let server = backend().await;
    publish(&server, "tok-1", "\"a\"").await;
    let engine = started(&server).await;
    let pool = SlotPool::new(2);
    let first = engine.lease().unwrap().generation_id();
    for unit in ["u1", "u2", "u3"] {
        engine
            .resolve(&pool, &request(unit, "flags/plain"), &[], false, None)
            .await
            .unwrap();
    }
    assert!(shipped(&server, "tok-1").await.is_empty());
    publish(&server, "tok-2", "\"bb\"").await;
    engine.load().await.unwrap();
    assert!(engine.lease().unwrap().generation_id() > first);
    let batches = eventually_shipped(&server, "tok-1").await;
    assert!(batches.iter().map(|b| b.flag_assigned.len()).sum::<usize>() > 0);
    // Unchanged module: nothing new installed.
    let second = engine.lease().unwrap().generation_id();
    engine.load().await.unwrap();
    assert_eq!(engine.lease().unwrap().generation_id(), second);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lease_delays_retirement() {
    let server = backend().await;
    publish(&server, "tok-1", "\"a\"").await;
    let engine = started(&server).await;
    let pool = SlotPool::new(1);
    engine
        .resolve(&pool, &request("u1", "flags/plain"), &[], false, None)
        .await
        .unwrap();
    let held = engine.lease().unwrap();
    publish(&server, "tok-2", "\"bb\"").await;
    engine.load().await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        shipped(&server, "tok-1").await.is_empty(),
        "flushed while a lease was held"
    );
    // The held lease still works on its own generation.
    pool.with(&held, |i| i.flush_logs()).unwrap().unwrap();
    drop(held);
    eventually_shipped(&server, "tok-1").await;
}

/// A store whose reads wait until released.
struct GatedStore {
    gate: Notify,
    entered: Notify,
    records: AsyncMutex<Vec<Record>>,
}

impl MaterializationStore for GatedStore {
    fn read(&self, _: Vec<Record>) -> BoxFuture<'_, Result<Vec<Record>, StoreError>> {
        Box::pin(async {
            self.entered.notify_one();
            self.gate.notified().await;
            Ok(self.records.lock().await.clone())
        })
    }
    fn write(&self, _: Vec<Record>) -> BoxFuture<'_, Result<(), StoreError>> {
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn suspended_resolve_resumes_on_its_generation_across_a_swap() {
    let server = backend().await;
    publish(&server, "tok-1", "\"a\"").await;
    let engine = started(&server).await;
    let pool = Arc::new(SlotPool::new(1));
    let store = Arc::new(GatedStore {
        gate: Notify::new(),
        entered: Notify::new(),
        records: AsyncMutex::new(vec![Record {
            unit: "u1".into(),
            materialization: "materializedSegments/sticky".into(),
            rule: "flags/sticky/rules/paused".into(),
            variant: "flags/sticky/variants/sticky".into(),
        }]),
    });
    let (e, p, s) = (engine.clone(), pool.clone(), store.clone());
    let resolving = tokio::spawn(async move {
        e.resolve(
            &*p,
            &request("u1", "flags/sticky"),
            &[eval("sticky.value")],
            false,
            Some(&*s),
        )
        .await
    });
    store.entered.notified().await;
    // Swap while suspended, and move the only slot to the new generation.
    publish(&server, "tok-2", "\"bb\"").await;
    engine.load().await.unwrap();
    engine
        .resolve(&*pool, &request("u2", "flags/plain"), &[], false, None)
        .await
        .unwrap();
    store.gate.notify_one();
    let r = resolving.await.unwrap().unwrap();
    assert_eq!(number(&r), 99.99);
    eventually_shipped(&server, "tok-1").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn close_flushes_and_rejects_later_calls() {
    let server = backend().await;
    publish(&server, "tok-1", "\"a\"").await;
    let engine = started(&server).await;
    let pool = SlotPool::new(1);
    engine
        .resolve(&pool, &request("u1", "flags/plain"), &[], false, None)
        .await
        .unwrap();
    engine.close(Duration::from_secs(5)).await.unwrap();
    assert!(!shipped(&server, "tok-1").await.is_empty());
    assert!(matches!(engine.lease(), Err(EngineError::Closed)));
    engine.close(Duration::from_secs(5)).await.unwrap(); // idempotent
}

#[tokio::test(flavor = "multi_thread")]
async fn a_trapping_module_is_rebuilt_then_given_up() {
    let server = backend().await;
    publish(&server, "tok-1", "\"a\"").await;
    let mut cfg = config(&server);
    cfg.apply_filter = Some(Filter::Trap);
    let engine = Engine::new(cfg).unwrap();
    engine.start(Duration::from_secs(10)).await.unwrap();
    let pool = SlotPool::new(1);
    let trap = || async {
        let res = engine
            .resolve(&pool, &request("u1", "flags/plain"), &[], false, None)
            .await;
        assert!(
            matches!(
                res,
                Err(EngineError::Host(Error::Trap(_) | Error::Poisoned))
            ),
            "{:?}",
            res.err()
        );
    };
    let changed = |from: u64, within: Duration| {
        let engine = engine.clone();
        async move {
            let deadline = tokio::time::Instant::now() + within;
            while tokio::time::Instant::now() < deadline {
                if engine.lease().unwrap().generation_id() != from {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            false
        }
    };
    // 1 install + 3 replacements, each rebuilt after a trap...
    for _ in 0..3 {
        let id = engine.lease().unwrap().generation_id();
        trap().await;
        assert!(
            changed(id, Duration::from_secs(10)).await,
            "generation {id} not replaced"
        );
    }
    // ...then given up: the last one stays, failing fast.
    let id = engine.lease().unwrap().generation_id();
    trap().await;
    trap().await;
    assert!(
        !changed(id, Duration::from_millis(300)).await,
        "replaced past the limit"
    );
    // Given up: the traps are reported on their own.
    let batches = eventually_shipped(&server, "tok-1").await;
    let traps: u64 = batches
        .iter()
        .flat_map(|b| &b.telemetry)
        .filter_map(|t| t.module_traps.as_ref())
        .flat_map(|c| &c.points)
        .map(|p| p.delta)
        .sum();
    assert!(traps >= 4, "traps reported: {traps}");
}
