use std::path::PathBuf;

use crate::auth::{AuthResolver, ProviderKind};
use crate::claude_sdk::{parse_ready_line, resolve_bridge_dir};

#[test]
fn provider_kind_parses_claude_sdk() {
    assert_eq!(
        ProviderKind::from_name("claude-sdk"),
        Some(ProviderKind::ClaudeSdk)
    );
    assert_eq!(ProviderKind::ClaudeSdk.slug(), "claude-sdk");
}

#[test]
fn claude_sdk_needs_no_api_key_and_ignores_anthropic_key() {
    let env = |name: &str| match name {
        "ANTHROPIC_API_KEY" => Ok("sk-ant-should-not-be-used".to_string()),
        _ => Err(std::env::VarError::NotPresent),
    };
    let key = AuthResolver::new(ProviderKind::ClaudeSdk)
        .resolve_with_env(env)
        .unwrap();
    assert!(key.is_empty());
}

#[test]
fn ready_line_yields_base_url() {
    assert_eq!(
        parse_ready_line("zerostack-claude-sdk-bridge listening http://127.0.0.1:41234\n"),
        Some("http://127.0.0.1:41234".to_string())
    );
    assert_eq!(parse_ready_line("some log line"), None);
    assert_eq!(
        parse_ready_line("zerostack-claude-sdk-bridge listening ftp://x"),
        None
    );
}

/// A fresh directory under the system temp dir, removed on drop.
struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let p = std::env::temp_dir().join(format!("zs-claude-sdk-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
    }
    fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn bridge_dir(root: &std::path::Path, name: &str, installed: bool) -> PathBuf {
    let d = root.join(name).join("claude-sdk-bridge");
    std::fs::create_dir_all(&d).unwrap();
    std::fs::write(d.join("server.mjs"), "").unwrap();
    if installed {
        std::fs::create_dir_all(d.join("node_modules")).unwrap();
    }
    d
}

#[test]
fn bridge_dir_prefers_exe_dir_over_source_tree() {
    let tmp = TempDir::new();
    let exe = bridge_dir(tmp.path(), "bin", true);
    bridge_dir(tmp.path(), "src", true);
    let got =
        resolve_bridge_dir(None, Some(tmp.path().join("bin")), &tmp.path().join("src")).unwrap();
    assert_eq!(got, exe);
}

#[test]
fn bridge_dir_falls_back_to_source_tree() {
    let tmp = TempDir::new();
    let src = bridge_dir(tmp.path(), "src", true);
    let got =
        resolve_bridge_dir(None, Some(tmp.path().join("bin")), &tmp.path().join("src")).unwrap();
    assert_eq!(got, src);
}

#[test]
fn bridge_dir_without_node_modules_says_npm_ci() {
    let tmp = TempDir::new();
    let d = bridge_dir(tmp.path(), "x", false);
    let err = resolve_bridge_dir(Some(d), None, tmp.path()).unwrap_err();
    assert!(err.to_string().contains("npm ci"), "{err}");
}

#[test]
fn bridge_dir_missing_names_env_override() {
    let tmp = TempDir::new();
    let err = resolve_bridge_dir(None, None, tmp.path()).unwrap_err();
    assert!(
        err.to_string().contains("ZS_CLAUDE_SDK_BRIDGE_DIR"),
        "{err}"
    );
}
