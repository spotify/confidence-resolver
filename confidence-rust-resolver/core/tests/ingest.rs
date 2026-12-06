//! The flag-log shipper against a fake ingestion server.

use std::sync::Arc;
use std::time::Duration;

use confidence_resolver_core::ingest::{Shipper, ShipperConfig};
use wiremock::matchers::{body_bytes, header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn shipper(server: &MockServer, queue_size: usize) -> Shipper {
    Shipper::new(
        reqwest::Client::new(),
        ShipperConfig {
            base_url: server.uri(),
            queue_size,
            ..ShipperConfig::default()
        },
    )
}

#[tokio::test]
async fn ships_verbatim_with_token() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/flagLogs:write"))
        .and(header("authorization", "Bearer tok"))
        .and(header("content-type", "application/x-protobuf"))
        .and(body_bytes(vec![1, 2, 3]))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&server)
        .await;
    let s = shipper(&server, 4);
    assert!(s.enqueue(vec![1, 2, 3], Arc::from("tok")));
    assert!(s.close(Duration::from_secs(5)).await);
    assert_eq!((s.dropped(), s.failed()), (0, 0));
}

#[tokio::test]
async fn retries_server_errors_not_rejections() {
    let server = MockServer::start().await;
    Mock::given(path("/v1/flagLogs:write"))
        .respond_with(ResponseTemplate::new(503))
        .up_to_n_times(2)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(path("/v1/flagLogs:write"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&server)
        .await;
    let s = shipper(&server, 4);
    s.enqueue(vec![1], Arc::from("t"));
    assert!(s.close(Duration::from_secs(5)).await);
    assert_eq!(s.failed(), 0);

    let server = MockServer::start().await;
    Mock::given(path("/v1/flagLogs:write"))
        .respond_with(ResponseTemplate::new(400))
        .expect(1)
        .mount(&server)
        .await;
    let s = shipper(&server, 4);
    s.enqueue(vec![1], Arc::from("t"));
    assert!(s.close(Duration::from_secs(5)).await);
    assert_eq!(s.failed(), 1);
}

#[tokio::test]
async fn full_queue_drops_without_blocking() {
    let server = MockServer::start().await;
    Mock::given(path("/v1/flagLogs:write"))
        .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_millis(300)))
        .mount(&server)
        .await;
    let s = shipper(&server, 1);
    let accepted = (0..10)
        .filter(|_| s.enqueue(vec![1], Arc::from("t")))
        .count();
    assert!(accepted <= 2, "accepted {accepted}");
    assert_eq!(s.dropped(), 10 - accepted as u64);
    assert!(s.close(Duration::from_secs(5)).await);
    assert!(
        !s.enqueue(vec![1], Arc::from("t")),
        "closed shipper accepted a batch"
    );
}

#[tokio::test]
async fn close_honours_deadline() {
    let server = MockServer::start().await;
    Mock::given(path("/v1/flagLogs:write"))
        .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_secs(3)))
        .mount(&server)
        .await;
    let s = shipper(&server, 4);
    s.enqueue(vec![1], Arc::from("t"));
    let start = std::time::Instant::now();
    assert!(!s.close(Duration::from_millis(100)).await);
    assert!(start.elapsed() < Duration::from_secs(1));
}
