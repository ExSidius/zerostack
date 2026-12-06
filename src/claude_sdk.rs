//! `claude-sdk` provider: runs Claude through the Claude Agent SDK so it bills
//! the Claude Code login (a Claude subscription) instead of an API key.
//!
//! The SDK is TypeScript, so a Node sidecar (`claude-sdk-bridge/`) serves the
//! Anthropic Messages API on localhost and the ordinary Anthropic client talks
//! to it. This module finds, spawns and waits for that sidecar. The sidecar
//! exits when its stdin closes, so it dies with zerostack however zerostack
//! exits. See docs/PROVIDERS.md "claude-sdk".

use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

/// Reuse a bridge that is already running instead of spawning one.
pub const URL_ENV: &str = "ZS_CLAUDE_SDK_URL";
/// Directory holding `server.mjs` (default: next to the binary, then the source tree).
pub const DIR_ENV: &str = "ZS_CLAUDE_SDK_BRIDGE_DIR";
/// Node binary to run the bridge with (default `node`).
pub const NODE_ENV: &str = "ZS_CLAUDE_SDK_NODE";
/// Shared secret between zerostack and the bridge; doubles as the "API key".
pub const TOKEN_ENV: &str = "ZS_CLAUDE_SDK_TOKEN";

const READY_PREFIX: &str = "zerostack-claude-sdk-bridge listening ";
const READY_TIMEOUT: Duration = Duration::from_secs(30);

/// Where the client sends requests and the key it sends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    pub base_url: String,
    pub token: String,
}

struct Running {
    endpoint: Endpoint,
    // Held so the sidecar's stdin stays open for zerostack's lifetime.
    _child: Child,
}

static BRIDGE: Mutex<Option<Running>> = Mutex::new(None);

/// The bridge endpoint: `ZS_CLAUDE_SDK_URL` if set, else a sidecar this
/// process spawned (started on first use, then shared by every client).
pub fn ensure_bridge(token_from_config: &str) -> anyhow::Result<Endpoint> {
    if let Ok(url) = std::env::var(URL_ENV)
        && !url.is_empty()
    {
        return Ok(Endpoint {
            base_url: url.trim_end_matches('/').to_string(),
            token: token_from_config.to_string(),
        });
    }
    let mut guard = BRIDGE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(r) = guard.as_mut() {
        if matches!(r._child.try_wait(), Ok(None)) {
            return Ok(r.endpoint.clone());
        }
        tracing::warn!("claude-sdk bridge exited; restarting it");
    }
    let running = spawn_bridge()?;
    let endpoint = running.endpoint.clone();
    *guard = Some(running);
    Ok(endpoint)
}

fn spawn_bridge() -> anyhow::Result<Running> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let dir = resolve_bridge_dir(
        std::env::var_os(DIR_ENV).map(PathBuf::from),
        exe_dir,
        Path::new(env!("CARGO_MANIFEST_DIR")),
    )?;
    let node = std::env::var(NODE_ENV).unwrap_or_else(|_| "node".to_string());
    let token = random_token();
    let log_path = crate::session::storage::data_dir().join("claude-sdk-bridge.log");
    let stderr = match log_file(&log_path) {
        Some(f) => Stdio::from(f),
        None => Stdio::null(),
    };

    let mut child = Command::new(&node)
        .arg(dir.join("server.mjs"))
        .current_dir(std::env::current_dir().unwrap_or_else(|_| dir.clone()))
        .env("ZS_CLAUDE_SDK_PORT", "0")
        .env(TOKEN_ENV, &token)
        .env("ZS_CLAUDE_SDK_EXIT_ON_STDIN_EOF", "1")
        // Never let the SDK fall back to API-key billing.
        .env_remove("ANTHROPIC_API_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(stderr)
        .spawn()
        .map_err(|e| {
            anyhow::anyhow!(
                "claude-sdk: could not start `{node} {}`: {e}. Install Node 20+ or set {NODE_ENV}.",
                dir.join("server.mjs").display()
            )
        })?;

    let stdout = child.stdout.take().expect("stdout is piped");
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut lines = BufReader::new(stdout).lines();
        let ready = lines.find_map(|l| l.ok().and_then(|l| parse_ready_line(&l)));
        let _ = tx.send(ready);
        // Keep draining so the sidecar never blocks on a full pipe.
        for _ in lines {}
    });
    match rx.recv_timeout(READY_TIMEOUT) {
        Ok(Some(base_url)) => {
            tracing::info!(
                "claude-sdk bridge at {base_url}, log {}",
                log_path.display()
            );
            Ok(Running {
                endpoint: Endpoint { base_url, token },
                _child: child,
            })
        }
        _ => {
            let _ = child.kill();
            anyhow::bail!(
                "claude-sdk: the bridge did not start (see {}). Run `npm ci` in {}.",
                log_path.display(),
                dir.display()
            )
        }
    }
}

fn log_file(path: &Path) -> Option<std::fs::File> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).ok()?;
    }
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .ok()
}

fn random_token() -> String {
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default(),
    );
    h.write_u32(std::process::id());
    format!("zs-{:016x}", h.finish())
}

/// The base URL from the sidecar's ready line, if `line` is one.
pub(crate) fn parse_ready_line(line: &str) -> Option<String> {
    let url = line.trim().strip_prefix(READY_PREFIX)?;
    url.starts_with("http://").then(|| url.to_string())
}

/// First of: `explicit` (the env override), `<exe dir>/claude-sdk-bridge`,
/// `<source tree>/claude-sdk-bridge` that holds `server.mjs`. Errors when the
/// chosen directory has no `node_modules`, naming the `npm ci` to run.
pub(crate) fn resolve_bridge_dir(
    explicit: Option<PathBuf>,
    exe_dir: Option<PathBuf>,
    manifest_dir: &Path,
) -> anyhow::Result<PathBuf> {
    let candidates: Vec<PathBuf> = match explicit {
        Some(d) => vec![d],
        None => exe_dir
            .map(|d| d.join("claude-sdk-bridge"))
            .into_iter()
            .chain(std::iter::once(manifest_dir.join("claude-sdk-bridge")))
            .collect(),
    };
    let dir = candidates
        .iter()
        .find(|d| d.join("server.mjs").is_file())
        .ok_or_else(|| {
            anyhow::anyhow!(
                "claude-sdk: no bridge found (looked in {}). Set {DIR_ENV} to the claude-sdk-bridge directory.",
                candidates
                    .iter()
                    .map(|d| d.display().to_string())
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        })?;
    if !dir.join("node_modules").is_dir() {
        anyhow::bail!(
            "claude-sdk: bridge dependencies missing. Run `npm ci` in {}.",
            dir.display()
        );
    }
    Ok(dir.clone())
}
