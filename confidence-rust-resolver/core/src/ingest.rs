//! Ships serialized WriteFlagLogsRequests to the Confidence flag-log ingestion API.
//!
//! Batches queue in a bounded channel and are sent by a background task. A batch the queue can't
//! hold is dropped and counted rather than blocking the caller, which may be inside a module call.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::{header, StatusCode};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

/// The production ingestion host. Taken from the Go provider, where it is marked unverified.
pub const DEFAULT_INGEST_BASE_URL: &str = "https://ingestion.confidence.dev";

const PATH: &str = "/v1/flagLogs:write";
const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_ATTEMPTS: u32 = 3;
const BACKOFF: Duration = Duration::from_millis(200);

/// Configures a [`Shipper`].
#[derive(Clone)]
pub struct ShipperConfig {
    pub base_url: String,
    /// Batches; default 64.
    pub queue_size: usize,
    /// Receives delivery failures.
    pub report: Arc<dyn Fn(String) + Send + Sync>,
}

impl Default for ShipperConfig {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_INGEST_BASE_URL.into(),
            queue_size: 64,
            report: Arc::new(|_| {}),
        }
    }
}

struct Batch {
    body: Vec<u8>,
    token: Arc<str>,
}

/// Sends flag-log batches in the background. Create it inside a tokio runtime.
pub struct Shipper {
    queue: Mutex<Option<mpsc::Sender<Batch>>>,
    worker: Mutex<Option<JoinHandle<()>>>,
    counters: Arc<Counters>,
}

#[derive(Default)]
struct Counters {
    delivered: AtomicU64,
    dropped: AtomicU64,
    failed: AtomicU64,
}

impl Shipper {
    pub fn new(client: reqwest::Client, cfg: ShipperConfig) -> Self {
        let (tx, mut rx) = mpsc::channel::<Batch>(cfg.queue_size.max(1));
        let counters = Arc::new(Counters::default());
        let url = format!("{}{PATH}", cfg.base_url.trim_end_matches('/'));
        let c = counters.clone();
        let worker = tokio::spawn(async move {
            while let Some(batch) = rx.recv().await {
                match send(&client, &url, &batch).await {
                    Ok(()) => {
                        c.delivered.fetch_add(1, Ordering::Relaxed);
                    }
                    Err(e) => {
                        c.failed.fetch_add(1, Ordering::Relaxed);
                        (cfg.report)(e);
                    }
                }
            }
        });
        Self {
            queue: Mutex::new(Some(tx)),
            worker: Mutex::new(Some(worker)),
            counters,
        }
    }

    /// Queues body for delivery with token, without blocking. Returns false if the batch was
    /// dropped because the queue is full or the shipper is closed.
    pub fn enqueue(&self, body: Vec<u8>, token: Arc<str>) -> bool {
        let sent = match &*self.queue.lock().unwrap() {
            Some(tx) => tx.try_send(Batch { body, token }).is_ok(),
            None => false,
        };
        if !sent {
            self.counters.dropped.fetch_add(1, Ordering::Relaxed);
        }
        sent
    }

    /// Batches ingestion accepted.
    pub fn delivered(&self) -> u64 {
        self.counters.delivered.load(Ordering::Relaxed)
    }

    /// Batches never sent because the queue was full or closed.
    pub fn dropped(&self) -> u64 {
        self.counters.dropped.load(Ordering::Relaxed)
    }

    /// Batches given up on after a rejection or exhausted retries.
    pub fn failed(&self) -> u64 {
        self.counters.failed.load(Ordering::Relaxed)
    }

    /// Stops accepting batches and waits for the queue to drain, up to timeout. Returns whether it
    /// drained.
    pub async fn close(&self, timeout: Duration) -> bool {
        drop(self.queue.lock().unwrap().take());
        let worker = self.worker.lock().unwrap().take();
        match worker {
            Some(w) => tokio::time::timeout(timeout, w).await.is_ok(),
            None => true,
        }
    }
}

async fn send(client: &reqwest::Client, url: &str, b: &Batch) -> Result<(), String> {
    let mut last = String::new();
    for attempt in 0..MAX_ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(BACKOFF * (1 << (attempt - 1))).await;
        }
        let resp = client
            .post(url)
            .timeout(ATTEMPT_TIMEOUT)
            .header(header::CONTENT_TYPE, "application/x-protobuf")
            .header(header::AUTHORIZATION, format!("Bearer {}", b.token))
            .body(b.body.clone())
            .send()
            .await;
        match resp {
            Ok(r) if r.status().is_success() => return Ok(()),
            Ok(r)
                if r.status() == StatusCode::TOO_MANY_REQUESTS || r.status().is_server_error() =>
            {
                last = format!("flag logs: HTTP {}", r.status());
            }
            Ok(r) => return Err(format!("flag logs rejected: HTTP {}", r.status())),
            Err(e) => last = format!("flag logs: {e}"),
        }
    }
    Err(last)
}
