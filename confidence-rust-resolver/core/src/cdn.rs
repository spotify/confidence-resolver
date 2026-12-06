//! Fetches a credential's compiled resolver module from the Confidence module CDN.
//!
//! The artifact at `{base}/modules/{hex sha256(client secret)}/{profile}.wasm.enc` is
//! `nonce(12) || ciphertext || tag(16)`, AES-256-GCM with no associated data, around a serialized
//! ClientModule. A 404 means no module is published for the credential's profile yet: the fetcher
//! registers the profile once, so the backend starts compiling it.

use std::fmt;
use std::time::Duration;

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use prost::Message;
use reqwest::{header, StatusCode};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use crate::pb::confidence::flags::wasm::v1::ClientModule;

/// The production module CDN.
pub const DEFAULT_CDN_BASE_URL: &str = "https://confidence-resolver-module-cdn.spotifycdn.com";
/// The module profile this host runs: the threaded OpenFeature variant.
pub const MODULE_PROFILE: &str = "OPENFEATURE_MT_1";

const DEFAULT_REGISTRATION_URL: &str = "https://resolver.confidence.dev/v1/profile:register";
const REGISTRATION_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_FETCH_TIMEOUT: Duration = Duration::from_secs(30);

/// A credential's AES-256 module encryption key. Never printed.
#[derive(Clone)]
pub struct EncryptionKey([u8; 32]);

impl EncryptionKey {
    /// Parses the 64-character hex key. The error never includes the key.
    pub fn from_hex(s: &str) -> Result<Self, &'static str> {
        let mut key = [0u8; 32];
        if s.len() != 64 {
            return Err("encryption key must be 64 hexadecimal characters");
        }
        hex::decode_to_slice(s, &mut key).map_err(|_| "encryption key must be hexadecimal")?;
        Ok(Self(key))
    }
}

impl fmt::Debug for EncryptionKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("EncryptionKey(..)")
    }
}

/// A decrypted ClientModule. The wasm embeds the client secret: never log it or write it to disk.
#[derive(Clone)]
pub struct Module {
    pub wasm: Vec<u8>,
    pub log_token: String,
    pub etag: Option<String>,
}

impl fmt::Debug for Module {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Module")
            .field("wasm_len", &self.wasm.len())
            .field("etag", &self.etag)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum FetchError {
    /// The module is unchanged since the last accepted ETag.
    #[error("module not modified")]
    NotModified,
    /// No module is published for this credential (yet). Retryable.
    #[error("no module published for this credential{}", .0.as_deref().map(|e| format!(": {e}")).unwrap_or_default())]
    NotPublished(Option<String>),
    /// A failure worth retrying: network errors, timeouts, 408, 429 and 5xx.
    #[error("module CDN: {0}")]
    Retryable(String),
    /// A failure retrying won't fix, such as a rejected credential or an artifact that doesn't
    /// decrypt.
    #[error("module CDN: {0}")]
    Terminal(String),
}

/// Configures a [`Fetcher`]. Defaults are production.
#[derive(Clone, Debug)]
pub struct FetcherConfig {
    pub base_url: String,
    pub registration_url: String,
    pub profile: String,
    /// Bounds each fetch, body included.
    pub timeout: Duration,
}

impl Default for FetcherConfig {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_CDN_BASE_URL.into(),
            registration_url: DEFAULT_REGISTRATION_URL.into(),
            profile: MODULE_PROFILE.into(),
            timeout: DEFAULT_FETCH_TIMEOUT,
        }
    }
}

/// Polls one credential's module, with conditional requests on the last accepted ETag.
pub struct Fetcher {
    url: String,
    cipher: Aes256Gcm,
    client: reqwest::Client,
    registration: reqwest::Client,
    registration_url: String,
    registration_body: String,
    client_secret: String,
    timeout: Duration,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    etag: Option<String>,
    registered: bool,
}

impl fmt::Debug for Fetcher {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Fetcher")
            .field("url", &self.url)
            .finish_non_exhaustive()
    }
}

impl Fetcher {
    pub fn new(
        client: reqwest::Client,
        client_secret: &str,
        key: &EncryptionKey,
        cfg: FetcherConfig,
    ) -> Self {
        let digest = hex::encode(Sha256::digest(client_secret.as_bytes()));
        Self {
            url: format!(
                "{}/modules/{digest}/{}.wasm.enc",
                cfg.base_url.trim_end_matches('/'),
                cfg.profile.to_lowercase()
            ),
            cipher: Aes256Gcm::new(&key.0.into()),
            client,
            // The credential goes to the registration endpoint only, never to a redirect target.
            registration: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(REGISTRATION_TIMEOUT)
                .build()
                .expect("registration client"),
            registration_url: cfg.registration_url,
            registration_body: format!(r#"{{"profile":"{}"}}"#, cfg.profile),
            client_secret: client_secret.into(),
            timeout: cfg.timeout,
            state: Mutex::new(State::default()),
        }
    }

    /// Downloads and decrypts the module. Returns [`FetchError::NotModified`] while it matches
    /// the last accepted ETag. Call [`Fetcher::accept`] once the module is installed, so that a
    /// module that fails to install is fetched again.
    pub async fn fetch(&self) -> Result<Module, FetchError> {
        let mut state = self.state.lock().await;
        let mut req = self.client.get(&self.url).timeout(self.timeout);
        if let Some(etag) = &state.etag {
            req = req.header(header::IF_NONE_MATCH, etag);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| FetchError::Retryable(e.without_url().to_string()))?;
        let status = resp.status();
        match status {
            StatusCode::OK => {}
            StatusCode::NOT_MODIFIED => return Err(FetchError::NotModified),
            StatusCode::NOT_FOUND => {
                drop(resp); // release the CDN connection before registering
                return Err(self.on_missing(&mut state).await);
            }
            s if s == StatusCode::REQUEST_TIMEOUT
                || s == StatusCode::TOO_MANY_REQUESTS
                || s.is_server_error() =>
            {
                return Err(FetchError::Retryable(format!("HTTP {s}")));
            }
            s => return Err(FetchError::Terminal(format!("HTTP {s}"))),
        }
        let etag = resp
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
            .map(String::from);
        let body = resp
            .bytes()
            .await
            .map_err(|e| FetchError::Retryable(e.without_url().to_string()))?;
        let mut module = self
            .decrypt(&body)
            .map_err(|e| FetchError::Terminal(e.into()))?;
        module.etag = etag;
        Ok(module)
    }

    /// Records etag as installed. Later fetches are conditional on it.
    pub async fn accept(&self, etag: Option<String>) {
        self.state.lock().await.etag = etag;
    }

    async fn on_missing(&self, state: &mut State) -> FetchError {
        if state.registered {
            return FetchError::NotPublished(None);
        }
        match self.register().await {
            Ok(()) => {
                state.registered = true;
                FetchError::NotPublished(None)
            }
            Err(e) => FetchError::NotPublished(Some(e)),
        }
    }

    /// Asks the backend to compile this profile. Errors never include the credential.
    async fn register(&self) -> Result<(), String> {
        let resp = self
            .registration
            .post(&self.registration_url)
            .header(
                header::AUTHORIZATION,
                format!("ClientSecret {}", self.client_secret),
            )
            .header(header::CONTENT_TYPE, "application/json")
            .body(self.registration_body.clone())
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    "module registration request timed out".to_string()
                } else {
                    "module registration request failed".to_string()
                }
            })?;
        if resp.status().is_success() {
            Ok(())
        } else {
            Err(format!("module registration: HTTP {}", resp.status()))
        }
    }

    fn decrypt(&self, body: &[u8]) -> Result<Module, &'static str> {
        if body.len() < 12 + 16 {
            return Err("module artifact too short");
        }
        let (nonce, ciphertext) = body.split_at(12);
        let plain = self
            .cipher
            .decrypt(Nonce::from_slice(nonce), ciphertext)
            .map_err(|_| "module artifact failed to decrypt (wrong encryption key?)")?;
        let cm = ClientModule::decode(plain.as_slice())
            .map_err(|_| "module artifact is not a ClientModule")?;
        if cm.module.is_empty() || cm.log_token.is_empty() {
            return Err("module artifact is missing its module or log token");
        }
        Ok(Module {
            wasm: cm.module,
            log_token: cm.log_token,
            etag: None,
        })
    }
}
