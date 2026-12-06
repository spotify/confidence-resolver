//! The module fetcher against a fake CDN.

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use confidence_resolver_core::cdn::{EncryptionKey, FetchError, Fetcher, FetcherConfig};
use confidence_resolver_core::pb::confidence::flags::wasm::v1::ClientModule;
use prost::Message;
use sha2::{Digest, Sha256};
use wiremock::matchers::{body_string, header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const SECRET: &str = "test-secret";
const KEY: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

fn module_path() -> String {
    format!(
        "/modules/{}/openfeature_mt_1.wasm.enc",
        hex::encode(Sha256::digest(SECRET))
    )
}

fn encrypt(cm: &ClientModule, key: &str) -> Vec<u8> {
    let cipher = Aes256Gcm::new_from_slice(&hex::decode(key).unwrap()).unwrap();
    let nonce = [7u8; 12];
    let mut out = nonce.to_vec();
    out.extend(
        cipher
            .encrypt(Nonce::from_slice(&nonce), cm.encode_to_vec().as_slice())
            .unwrap(),
    );
    out
}

fn artifact() -> Vec<u8> {
    encrypt(
        &ClientModule {
            module: b"\0asm-ish".to_vec(),
            log_token: "log-token".into(),
        },
        KEY,
    )
}

fn fetcher(server: &MockServer) -> Fetcher {
    Fetcher::new(
        reqwest::Client::new(),
        SECRET,
        &EncryptionKey::from_hex(KEY).unwrap(),
        FetcherConfig {
            base_url: server.uri(),
            registration_url: format!("{}/v1/profile:register", server.uri()),
            ..FetcherConfig::default()
        },
    )
}

#[tokio::test]
async fn decrypts_and_uses_etags() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path(module_path()))
        .and(header("if-none-match", "\"v1\""))
        .respond_with(ResponseTemplate::new(304))
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path(module_path()))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_bytes(artifact())
                .insert_header("etag", "\"v1\""),
        )
        .mount(&server)
        .await;
    let f = fetcher(&server);
    let m = f.fetch().await.unwrap();
    assert_eq!(m.wasm, b"\0asm-ish");
    assert_eq!(m.log_token, "log-token");
    assert_eq!(m.etag.as_deref(), Some("\"v1\""));
    // Not accepted yet: fetched again in full.
    assert!(f.fetch().await.is_ok());
    f.accept(m.etag).await;
    assert!(matches!(f.fetch().await, Err(FetchError::NotModified)));
}

#[tokio::test]
async fn classifies_failures() {
    for (status, retryable) in [
        (500, true),
        (503, true),
        (429, true),
        (408, true),
        (401, false),
        (403, false),
    ] {
        let server = MockServer::start().await;
        Mock::given(path(module_path()))
            .respond_with(ResponseTemplate::new(status))
            .mount(&server)
            .await;
        match fetcher(&server).fetch().await {
            Err(FetchError::Retryable(_)) if retryable => {}
            Err(FetchError::Terminal(_)) if !retryable => {}
            other => panic!("HTTP {status}: {other:?}"),
        }
    }
    let server = MockServer::start().await;
    let wrong_key = "ff".repeat(32);
    Mock::given(path(module_path()))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(encrypt(
            &ClientModule {
                module: vec![1],
                log_token: "t".into(),
            },
            &wrong_key,
        )))
        .mount(&server)
        .await;
    assert!(matches!(
        fetcher(&server).fetch().await,
        Err(FetchError::Terminal(_))
    ));
    let server = MockServer::start().await;
    Mock::given(path(module_path()))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(encrypt(
            &ClientModule {
                module: vec![1],
                log_token: String::new(),
            },
            KEY,
        )))
        .mount(&server)
        .await;
    assert!(matches!(
        fetcher(&server).fetch().await,
        Err(FetchError::Terminal(_))
    ));
}

#[tokio::test]
async fn registers_once_on_miss() {
    let server = MockServer::start().await;
    Mock::given(path(module_path()))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/profile:register"))
        .and(header("authorization", "ClientSecret test-secret"))
        .and(body_string(r#"{"profile":"OPENFEATURE_MT_1"}"#))
        .respond_with(ResponseTemplate::new(200).set_body_string("ignored"))
        .expect(1)
        .mount(&server)
        .await;
    let f = fetcher(&server);
    for _ in 0..3 {
        assert!(matches!(
            f.fetch().await,
            Err(FetchError::NotPublished(None))
        ));
    }
}

#[tokio::test]
async fn retries_registration_until_it_succeeds() {
    let server = MockServer::start().await;
    Mock::given(path(module_path()))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/profile:register"))
        .respond_with(ResponseTemplate::new(503))
        .up_to_n_times(2)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/profile:register"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&server)
        .await;
    let f = fetcher(&server);
    for _ in 0..2 {
        match f.fetch().await {
            Err(FetchError::NotPublished(Some(e))) => assert!(!e.contains(SECRET), "{e}"),
            other => panic!("{other:?}"),
        }
    }
    for _ in 0..2 {
        assert!(matches!(
            f.fetch().await,
            Err(FetchError::NotPublished(None))
        ));
    }
}

#[tokio::test]
async fn registration_does_not_follow_redirects() {
    let server = MockServer::start().await;
    Mock::given(path(module_path()))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/profile:register"))
        .respond_with(
            ResponseTemplate::new(307)
                .insert_header("location", format!("{}/elsewhere", server.uri())),
        )
        .mount(&server)
        .await;
    Mock::given(path("/elsewhere"))
        .respond_with(ResponseTemplate::new(200))
        .expect(0)
        .mount(&server)
        .await;
    assert!(matches!(
        fetcher(&server).fetch().await,
        Err(FetchError::NotPublished(Some(_)))
    ));
}

#[test]
fn parses_key() {
    assert!(EncryptionKey::from_hex(KEY).is_ok());
    assert!(EncryptionKey::from_hex("abc").is_err());
    let bad = "zz".repeat(32);
    let err = EncryptionKey::from_hex(&bad).unwrap_err();
    assert!(!err.contains(&bad));
    assert_eq!(
        format!("{:?}", EncryptionKey::from_hex(KEY).unwrap()),
        "EncryptionKey(..)"
    );
}
