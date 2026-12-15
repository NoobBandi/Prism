//! macOS backend: Seatbelt through `/usr/bin/sandbox-exec`.
//!
//! The profile follows OpenAI Codex's (`codex-rs/sandboxing/src/seatbelt.rs`,
//! Apache-2.0): it starts from Codex's deny-by-default base policy (process,
//! sysctl, pty and a few system services), allows reading every file, writing
//! under the writable roots, and the network either fully (with Codex's
//! network policy) or only to localhost. Everything else, such as Apple
//! events to other apps or launching apps through LaunchServices, stays
//! denied, so a command can't ask something outside the sandbox to do the
//! work for it.
//!
//! Paths never appear in the profile text: each is a `(param "…")` given to
//! `sandbox-exec` as its own `-DNAME=path` argument, so spaces, quotes,
//! parentheses or non-ASCII names need no escaping.
//!
//! Later rules win over earlier ones, so the read-only paths and the
//! protection of the roots against removal come last.

// Compiled everywhere so its tests run on every CI system; used on macOS only.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use super::{Backend, SandboxPolicy};

/// Only this one: a `sandbox-exec` earlier on PATH could be anything.
pub const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

const BASE_POLICY: &str = include_str!("seatbelt_base_policy.sbpl");
const NETWORK_POLICY: &str = include_str!("seatbelt_network_policy.sbpl");
const PREFERENCES_POLICY: &str = include_str!("seatbelt_preferences_policy.sbpl");
/// From Codex: the system libcurl needs it for TLS.
const TLS_TRUST_POLICY: &str = "(allow mach-lookup (global-name \"com.apple.TrustEvaluationAgent\"))\n";

pub struct Seatbelt;

impl Backend for Seatbelt {
    fn name(&self) -> &'static str {
        "seatbelt"
    }
    fn wrap(&self, policy: &SandboxPolicy, argv: Vec<OsString>) -> Vec<OsString> {
        let (text, params) = profile(policy);
        let mut out: Vec<OsString> = vec![SANDBOX_EXEC.into(), "-p".into(), text.into()];
        for (name, path) in params {
            let mut d = OsString::from(format!("-D{name}="));
            d.push(path.as_os_str());
            out.push(d);
        }
        out.push("--".into());
        out.extend(argv);
        out
    }
}

/// The deepest writable root that holds `p`.
fn root_of<'a>(roots: &'a [PathBuf], p: &Path) -> Option<&'a PathBuf> {
    roots.iter().filter(|r| p.starts_with(r)).max_by_key(|r| r.components().count())
}

/// The Seatbelt profile for `policy`, and the values of its parameters.
pub fn profile(policy: &SandboxPolicy) -> (String, Vec<(String, PathBuf)>) {
    let mut params: Vec<(String, PathBuf)> = Vec::new();
    let mut s = String::with_capacity(BASE_POLICY.len() + 4096);
    s.push_str(BASE_POLICY);
    s.push_str("\n; Prism: let confstr() find the per-user temp and cache folders, also without network.\n");
    s.push_str("(allow mach-lookup (global-name \"com.apple.bsd.dirhelper\"))\n");
    s.push_str("\n; Read every file.\n(allow file-read*)\n");

    // Writable roots.
    let roots = &policy.writable_roots;
    if !roots.is_empty() {
        s.push_str("\n; Write only here.\n(allow file-write*\n");
        for (i, r) in roots.iter().enumerate() {
            let name = format!("WRITABLE_ROOT_{i}");
            s.push_str(&format!("  (subpath (param \"{name}\"))\n"));
            params.push((name, r.clone()));
        }
        s.push_str(")\n");
    }

    // Network.
    if policy.network {
        s.push_str("\n; Network.\n(allow network-outbound)\n(allow network-inbound)\n");
        s.push_str(NETWORK_POLICY);
        s.push('\n');
        s.push_str(TLS_TRUST_POLICY);
    } else {
        s.push_str("\n; No network but this computer.\n");
        s.push_str("(allow network-bind (local ip \"localhost:*\"))\n");
        s.push_str("(allow network-inbound (local ip \"localhost:*\"))\n");
        s.push_str("(allow network-outbound (remote ip \"localhost:*\"))\n");
    }

    s.push('\n');
    s.push_str(PREFERENCES_POLICY);
    s.push_str("\n(deny mach-lookup (xpc-service-name-prefix \"\"))\n");

    // Read-only paths inside the writable roots (a path outside every root
    // is read-only already). A root inside one stays writable.
    let mut ancestors: Vec<PathBuf> = Vec::new();
    let mut ro_index = 0;
    for p in &policy.read_only {
        let Some(owner) = root_of(roots, p) else { continue };
        let name = format!("READ_ONLY_{ro_index}");
        ro_index += 1;
        let keep: Vec<&PathBuf> = roots.iter().filter(|r| r.starts_with(p) && *r != p).collect();
        if keep.is_empty() {
            s.push_str(&format!("(deny file-write* (literal (param \"{name}\")) (subpath (param \"{name}\")))\n"));
        } else {
            let mut nots = String::new();
            for (j, k) in keep.iter().enumerate() {
                let kn = format!("{name}_KEEP_{j}");
                nots.push_str(&format!(" (require-not (subpath (param \"{kn}\")))"));
                params.push((kn, (*k).clone()));
            }
            s.push_str(&format!(
                "(deny file-write* (literal (param \"{name}\")) (require-all (subpath (param \"{name}\")){nots}))\n"
            ));
        }
        params.push((name, p.clone()));
        // Renaming a folder above it would carry it out of reach.
        for a in p.ancestors().skip(1) {
            if !a.starts_with(owner) {
                break;
            }
            if !ancestors.iter().any(|x| x == a) {
                ancestors.push(a.to_path_buf());
            }
        }
    }

    // The roots, and the folders that hold read-only paths, can't be
    // removed or renamed (the next command's profile is built from them).
    for (i, _) in roots.iter().enumerate() {
        s.push_str(&format!(
            "(deny file-write-unlink (require-all (vnode-type DIRECTORY) (literal (param \"WRITABLE_ROOT_{i}\"))))\n"
        ));
    }
    for (i, a) in ancestors.into_iter().filter(|a| !roots.contains(a)).enumerate() {
        let name = format!("PROTECTED_ANCESTOR_{i}");
        s.push_str(&format!(
            "(deny file-write-unlink (require-all (vnode-type DIRECTORY) (literal (param \"{name}\"))))\n"
        ));
        params.push((name, a));
    }
    // From Codex: these fcntls change files through read-only descriptors.
    // F_MAKECOMPRESSED = 80, F_TRANSFEREXTENTS = 110.
    s.push_str("(deny system-fcntl (fcntl-command 80 110))\n");
    (s, params)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::sandbox::{Places, SandboxPolicy};
    use prism_config::SandboxConfig;

    fn policy(ws: &str, roots: &[&str], read_only: &[&str], network: bool) -> SandboxPolicy {
        SandboxPolicy {
            workspace: ws.into(),
            writable_roots: roots.iter().map(PathBuf::from).collect(),
            read_only: read_only.iter().map(PathBuf::from).collect(),
            network,
        }
    }

    fn param<'a>(params: &'a [(String, PathBuf)], name: &str) -> &'a Path {
        &params.iter().find(|(n, _)| n == name).unwrap_or_else(|| panic!("no {name}")).1
    }

    fn balanced(s: &str) -> bool {
        // Ignore comments and strings.
        let mut depth = 0i32;
        for line in s.lines() {
            let mut in_str = false;
            for c in line.chars() {
                match c {
                    '"' => in_str = !in_str,
                    ';' if !in_str => break,
                    '(' if !in_str => depth += 1,
                    ')' if !in_str => depth -= 1,
                    _ => {}
                }
                if depth < 0 {
                    return false;
                }
            }
        }
        depth == 0
    }

    #[test]
    fn paths_go_in_parameters_never_in_the_text() {
        let tricky = [
            "/Users/me/my project",
            "/Users/me/it's \"quoted\"",
            "/Users/me/專案 資料夾/日本語",
            "/Users/me/a(b)c;d\\e=f",
        ];
        for ws in tricky {
            let p = policy(ws, &[ws, "/private/tmp"], &[&format!("{ws}/.git/hooks")], true);
            let (text, params) = profile(&p);
            assert!(!text.contains("/Users/me"), "path leaked into the profile for {ws:?}");
            assert!(balanced(&text), "unbalanced profile for {ws:?}");
            assert_eq!(param(&params, "WRITABLE_ROOT_0"), Path::new(ws));
            assert_eq!(param(&params, "READ_ONLY_0"), Path::new(&format!("{ws}/.git/hooks")));
            // The argument carries the path byte for byte, after the first `=`.
            let argv = Seatbelt.wrap(&p, vec!["/bin/echo".into(), "hi".into()]);
            let want = format!("-DWRITABLE_ROOT_0={ws}");
            assert!(argv.iter().any(|a| a.to_str() == Some(want.as_str())), "{want:?} missing");
        }
    }

    #[test]
    fn wrap_puts_the_command_after_the_options() {
        let p = policy("/w", &["/w"], &[], true);
        let argv = Seatbelt.wrap(&p, vec!["/bin/zsh".into(), "-lc".into(), "echo hi".into()]);
        assert_eq!(argv[0], SANDBOX_EXEC);
        assert_eq!(argv[1], "-p");
        let dash = argv.iter().position(|a| a == "--").unwrap();
        assert_eq!(&argv[dash + 1..], &["/bin/zsh", "-lc", "echo hi"].map(OsString::from));
        assert!(argv[3..dash].iter().all(|a| a.to_string_lossy().starts_with("-D")));
    }

    #[test]
    fn network_on_or_localhost_only() {
        let (on, _) = profile(&policy("/w", &["/w"], &[], true));
        assert!(on.contains("(allow network-outbound)\n"));
        assert!(on.contains("com.apple.SystemConfiguration.DNSConfiguration"));
        assert!(on.contains("com.apple.TrustEvaluationAgent"));
        let (off, _) = profile(&policy("/w", &["/w"], &[], false));
        assert!(!off.contains("(allow network-outbound)\n"));
        assert!(off.contains("(allow network-outbound (remote ip \"localhost:*\"))"));
        assert!(!off.contains("DNSConfiguration"));
        assert!(balanced(&on) && balanced(&off));
    }

    #[test]
    fn read_only_rules_come_after_the_allows() {
        let (text, _) = profile(&policy("/w", &["/w"], &["/w/.git/hooks"], true));
        let allow = text.find("(allow file-write*").unwrap();
        let deny = text.find("(deny file-write* (literal (param \"READ_ONLY_0\"))").unwrap();
        assert!(deny > allow);
        // The repository folder above the hooks can't be renamed away.
        assert!(text.contains("PROTECTED_ANCESTOR_0"));
    }

    #[test]
    fn read_only_outside_every_root_needs_no_rule() {
        let (text, params) = profile(&policy("/w", &["/w"], &["/Users/me/.prism"], true));
        assert!(!text.contains("READ_ONLY_"));
        assert!(!params.iter().any(|(n, _)| n.starts_with("READ_ONLY")));
    }

    #[test]
    fn scratch_folder_inside_prism_home() {
        // The usual case: Prism's folder is outside every root, the scratch
        // folder is a root of its own.
        let home = tempfile::tempdir().unwrap();
        let home = crate::sandbox::real_path(home.path());
        let scratch = home.join(".prism/scratch/1234");
        std::fs::create_dir_all(&scratch).unwrap();
        let places = Places { home: Some(home.clone()), prism_home: Some(home.join(".prism")), ..Default::default() };
        let p = SandboxPolicy::workspace_write(&scratch, &SandboxConfig::default(), &places);
        let (text, params) = profile(&p);
        assert_eq!(param(&params, "WRITABLE_ROOT_0"), scratch);
        assert!(!text.contains("READ_ONLY_"));
        // With all of home writable, Prism's folder is read-only except the scratch folder.
        let cfg = SandboxConfig { writable_roots: vec!["~".into()], ..Default::default() };
        let p = SandboxPolicy::workspace_write(&scratch, &cfg, &places);
        let (text, params) = profile(&p);
        assert!(text.contains(
            "(deny file-write* (literal (param \"READ_ONLY_0\")) (require-all (subpath (param \"READ_ONLY_0\")) (require-not (subpath (param \"READ_ONLY_0_KEEP_0\")))))"
        ));
        assert_eq!(param(&params, "READ_ONLY_0"), home.join(".prism"));
        assert_eq!(param(&params, "READ_ONLY_0_KEEP_0"), scratch);
        assert!(balanced(&text));
    }
}
