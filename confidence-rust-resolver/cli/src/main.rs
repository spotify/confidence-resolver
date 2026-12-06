use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use clap::{Args, Parser, Subcommand, ValueEnum};
use confidence_resolver::codec::Codec;
use confidence_resolver::server::{self, App, ThreadSlots};
use confidence_resolver::token::TokenKey;
use confidence_resolver_core::cdn::EncryptionKey;
use confidence_resolver_core::{Engine, EngineConfig, EngineError, Exposure};
use tokio::net::{TcpListener, UnixListener};
use tokio::sync::watch;

/// Resolves Confidence flags locally, from the credential's compiled flag module.
#[derive(Parser)]
// Release builds get the release's version (the Docker build sets CONFIDENCE_RESOLVER_VERSION);
// the crate version is not bumped, since the crates aren't published.
#[command(version = option_env!("CONFIDENCE_RESOLVER_VERSION").unwrap_or(concat!(env!("CARGO_PKG_VERSION"), "-dev")))]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Serve the resolver API over HTTP (TCP and/or Unix sockets).
    Serve(ServeArgs),
    /// Resolve flags once and print the response as JSON.
    Resolve(ResolveArgs),
}

#[derive(Args)]
struct Common {
    /// The backend client secret.
    #[arg(long, env = "CONFIDENCE_CLIENT_SECRET", hide_env_values = true)]
    client_secret: String,
    /// The credential's module encryption key (64 hex characters).
    #[arg(long, env = "CONFIDENCE_CLIENT_ENCRYPTION_KEY", hide_env_values = true)]
    encryption_key: String,
    /// How long to wait for the first module.
    #[arg(long, default_value = "60s", value_parser = humantime::parse_duration)]
    init_timeout: Duration,
    #[arg(long, env = "CONFIDENCE_CDN_URL", hide = true)]
    cdn_url: Option<String>,
    #[arg(long, env = "CONFIDENCE_REGISTRATION_URL", hide = true)]
    registration_url: Option<String>,
    /// Flag-log ingestion base URL. Point local experiments at a local server, never production.
    #[arg(long, env = "CONFIDENCE_INGEST_URL", hide = true)]
    ingest_url: Option<String>,
}

#[derive(Args)]
struct ServeArgs {
    #[command(flatten)]
    common: Common,
    /// Address to listen on: host:port, or unix:/path/to.sock. Repeat for several.
    #[arg(long, default_value = "127.0.0.1:8080")]
    listen: Vec<String>,
    /// Base64 AES-128 key to seal resolve tokens with. Without it, tokens pass through unencrypted.
    /// Replicas behind one load balancer need the same key.
    #[arg(long, env = "CONFIDENCE_RESOLVE_TOKEN_KEY", hide_env_values = true)]
    resolve_token_key: Option<String>,
    /// How exposures are logged.
    #[arg(long, value_enum, default_value = "deduplicated")]
    exposure: ExposureArg,
    /// How long shutdown waits for requests in flight and the final log flush.
    #[arg(long, default_value = "10s", value_parser = humantime::parse_duration)]
    shutdown_timeout: Duration,
}

#[derive(Args)]
struct ResolveArgs {
    #[command(flatten)]
    common: Common,
    /// A flag to resolve, with or without the `flags/` prefix. Repeat for several; none resolves all.
    #[arg(long = "flag")]
    flags: Vec<String>,
    /// The evaluation context, as JSON.
    #[arg(long, default_value = "{}")]
    context: String,
    /// Record exposures for the resolved flags.
    #[arg(long)]
    apply: bool,
}

#[derive(Clone, Copy, ValueEnum)]
enum ExposureArg {
    Deduplicated,
    All,
    None,
}

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with_writer(std::io::stderr)
        .with_ansi(std::io::IsTerminal::is_terminal(&std::io::stderr()))
        .init();
    let result = match Cli::parse().command {
        Command::Serve(args) => serve(args).await,
        Command::Resolve(args) => resolve(args).await,
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            tracing::error!("{e}");
            ExitCode::FAILURE
        }
    }
}

fn engine_config(c: &Common, exposure: Exposure) -> Result<EngineConfig, String> {
    let key = EncryptionKey::from_hex(c.encryption_key.trim())?;
    let mut cfg = EngineConfig::new(c.client_secret.trim(), key);
    cfg.exposure = exposure;
    if let Some(u) = &c.cdn_url {
        cfg.fetcher.base_url = u.clone();
    }
    if let Some(u) = &c.registration_url {
        cfg.fetcher.registration_url = u.clone();
    }
    if let Some(u) = &c.ingest_url {
        cfg.ingest_base_url = u.clone();
    }
    Ok(cfg)
}

async fn serve(args: ServeArgs) -> Result<(), String> {
    let exposure = match args.exposure {
        ExposureArg::Deduplicated => Exposure::Deduplicated,
        ExposureArg::All => Exposure::All,
        ExposureArg::None => Exposure::None,
    };
    let token_key = args
        .resolve_token_key
        .as_deref()
        .map(TokenKey::from_base64)
        .transpose()?;
    if token_key.is_none() {
        tracing::info!("no resolve token key: resolve tokens pass through unencrypted");
    }
    let engine = Engine::new(engine_config(&args.common, exposure)?).map_err(|e| e.to_string())?;

    // Bind before loading, so a bad address fails fast.
    let (stop, stopped) = watch::channel(false);
    let app = server::router(Arc::new(App {
        engine: engine.clone(),
        codec: Codec::new(),
        token_key,
    }));
    let mut servers = Vec::new();
    for addr in &args.listen {
        let shutdown = {
            let mut stopped = stopped.clone();
            async move {
                let _ = stopped.wait_for(|s| *s).await;
            }
        };
        let app = app.clone();
        if let Some(path) = addr.strip_prefix("unix:") {
            let listener = bind_unix(PathBuf::from(path))?;
            servers.push(tokio::spawn(async move {
                axum::serve(listener, app)
                    .with_graceful_shutdown(shutdown)
                    .await
            }));
        } else {
            let listener = TcpListener::bind(addr)
                .await
                .map_err(|e| format!("listen on {addr}: {e}"))?;
            servers.push(tokio::spawn(async move {
                axum::serve(listener, app)
                    .with_graceful_shutdown(shutdown)
                    .await
            }));
        }
        tracing::info!(addr, "listening");
    }

    match engine.start(args.common.init_timeout).await {
        Ok(()) => tracing::info!("resolver module loaded"),
        Err(e @ EngineError::StartTimeout { .. }) => tracing::warn!("{e}"),
        Err(e) => return Err(e.to_string()),
    }

    shutdown_signal().await;
    tracing::info!("shutting down");
    stop.send_replace(true);
    let drained = tokio::time::timeout(args.shutdown_timeout, async {
        for s in servers {
            let _ = s.await;
        }
    })
    .await;
    if drained.is_err() {
        tracing::warn!("requests still in flight at shutdown");
    }
    let closed = engine.close(args.shutdown_timeout).await;
    let d = engine.log_delivery();
    tracing::info!(
        delivered = d.delivered,
        failed = d.failed,
        dropped = d.dropped,
        "flag log batches"
    );
    closed.map_err(|e| e.to_string())
}

/// Binds a Unix socket, replacing a stale socket file (never another kind of file).
fn bind_unix(path: PathBuf) -> Result<UnixListener, String> {
    use std::os::unix::fs::FileTypeExt;
    if let Ok(meta) = std::fs::symlink_metadata(&path) {
        if !meta.file_type().is_socket() {
            return Err(format!("{} exists and is not a socket", path.display()));
        }
        std::fs::remove_file(&path).map_err(|e| format!("remove stale {}: {e}", path.display()))?;
    }
    UnixListener::bind(&path).map_err(|e| format!("listen on unix:{}: {e}", path.display()))
}

async fn shutdown_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
}

async fn resolve(args: ResolveArgs) -> Result<(), String> {
    let engine =
        Engine::new(engine_config(&args.common, Exposure::All)?).map_err(|e| e.to_string())?;
    engine
        .start(args.common.init_timeout)
        .await
        .map_err(|e| e.to_string())?;
    let context: serde_json::Value =
        serde_json::from_str(&args.context).map_err(|e| format!("--context: {e}"))?;
    let flags: Vec<String> = args
        .flags
        .iter()
        .map(|f| {
            if f.starts_with("flags/") {
                f.clone()
            } else {
                format!("flags/{f}")
            }
        })
        .collect();
    let request = serde_json::json!({
        "flags": flags,
        "evaluationContext": context,
        "clientSecret": args.common.client_secret.trim(),
        "apply": args.apply,
    });
    let codec = Codec::new();
    let request = codec.from_json(&codec.resolve_request, request.to_string().as_bytes())?;
    let result = engine
        .resolve(&ThreadSlots, &request, &[], true, None)
        .await;
    // Close either way: it flushes the logs of an applied resolve.
    let closed = engine.close(Duration::from_secs(10)).await;
    let resolved = result.map_err(|e| e.to_string())?;
    let json = codec.to_json(
        &codec.resolve_response,
        &resolved.response.unwrap_or_default(),
    )?;
    let pretty: serde_json::Value = serde_json::from_slice(&json).map_err(|e| e.to_string())?;
    println!("{}", serde_json::to_string_pretty(&pretty).expect("JSON"));
    closed.map_err(|e| e.to_string())
}
