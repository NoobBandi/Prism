//! Integration tests against a real, throwaway `sshd` on loopback, started
//! as the normal user with a temp host key, a temp client key and a temp
//! `authorized_keys`. The client reads a temp ssh config (`-F`: temp
//! known_hosts, temp key, no agent), so the developer's `~/.ssh` is never
//! read or written.
//!
//! Run: `PRISM_SSH_IT=1 cargo test -p prism-engine --test ssh_it -- --ignored`
//! (needs `/usr/sbin/sshd` and `ssh-keygen`; on Linux the openssh-server
//! package; `perl` for the askpass stand-in).

#![cfg(unix)]

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use prism_engine::config::{SshConfig, SshHost};
use prism_engine::protocol::{SshErrorCode, SshEvent, SshPromptKind, SshState};
use prism_engine::ssh::remote::{parse_written, ReadResult};
use prism_engine::ssh::{OpenSsh, RemoteOp, RemotePath, SshManager};

/// The askpass helper protocol, re-done in perl (the test binary can't be
/// Prism's own helper).
const ASKPASS: &str = r#"#!/usr/bin/perl
use JSON::PP; use IO::Socket::INET;
my ($h, $p) = split /:/, $ENV{PRISM_ASKPASS_ADDR};
my $s = IO::Socket::INET->new(PeerAddr => $h, PeerPort => $p) or exit 1;
print $s encode_json({token => $ENV{PRISM_ASKPASS_TOKEN}, host => $ENV{PRISM_ASKPASS_HOST}, prompt => ($ARGV[0] // '')}), "\n";
my $l = <$s>; exit 1 unless defined $l;
my $r = decode_json($l); exit 1 unless defined $r->{answer};
print $r->{answer}, "\n"; exit 0;
"#;

struct Sshd {
    dir: tempfile::TempDir,
    port: u16,
    child: Option<Child>,
}

impl Sshd {
    fn p(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn start(&mut self) {
        let c = Command::new("/usr/sbin/sshd").args(["-D", "-e", "-f"]).arg(self.p("sshd_config")).stdout(Stdio::null()).stderr(Stdio::null()).spawn().expect("sshd starts");
        self.child = Some(c);
        let t0 = Instant::now();
        while std::net::TcpStream::connect(("127.0.0.1", self.port)).is_err() {
            assert!(t0.elapsed() < Duration::from_secs(10), "sshd did not listen");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// Stop sshd and every session it serves.
    fn stop(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = Command::new("pkill").args(["-P", &c.id().to_string()]).status();
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

impl Drop for Sshd {
    fn drop(&mut self) {
        self.stop();
    }
}

fn keygen(path: &Path, pass: &str) {
    let st = Command::new("ssh-keygen").args(["-q", "-t", "ed25519", "-N", pass, "-f"]).arg(path).status().unwrap();
    assert!(st.success());
}

fn enabled() -> bool {
    std::env::var("PRISM_SSH_IT").as_deref() == Ok("1") && Path::new("/usr/sbin/sshd").exists()
}

fn setup(passphrase: &str) -> Sshd {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    keygen(&d.join("hostkey"), "");
    keygen(&d.join("id"), passphrase);
    std::fs::copy(d.join("id.pub"), d.join("authorized_keys")).unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    std::fs::write(
        d.join("sshd_config"),
        format!(
            "Port {port}\nListenAddress 127.0.0.1\nHostKey {0}/hostkey\nAuthorizedKeysFile {0}/authorized_keys\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nStrictModes no\nPidFile {0}/sshd.pid\n",
            d.display()
        ),
    )
    .unwrap();
    std::fs::write(
        d.join("client_config"),
        format!("Host *\n  UserKnownHostsFile {0}/known_hosts\n  GlobalKnownHostsFile /dev/null\n  IdentityFile {0}/id\n  IdentitiesOnly yes\n  IdentityAgent none\n  UpdateHostKeys no\n", d.display()),
    )
    .unwrap();
    std::fs::write(d.join("askpass"), ASKPASS).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(d.join("askpass"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut s = Sshd { dir, port, child: None };
    s.start();
    s
}

fn manager(s: &Sshd) -> Arc<SshManager> {
    let mut hosts = BTreeMap::new();
    hosts.insert("it".to_string(), SshHost { hostname: Some("127.0.0.1".into()), port: Some(s.port), default_dir: s.dir.path().display().to_string(), ..Default::default() });
    let home = s.p("home");
    let t = OpenSsh::new(PathBuf::from("/usr/bin/ssh"), &home, Some(s.p("client_config")));
    let m = SshManager::new(&home, Arc::new(t), &SshConfig::default(), &hosts);
    m.set_askpass_program(s.p("askpass"));
    m
}

/// Answer prompts as the user would: `answer(kind, prompt) -> Option<String>`.
fn answer_prompts(m: &Arc<SshManager>, answer: impl Fn(SshPromptKind, &str) -> Option<String> + Send + 'static) -> tokio::task::JoinHandle<Vec<SshPromptKind>> {
    let mut ev = m.subscribe();
    let m2 = m.clone();
    tokio::spawn(async move {
        let mut seen = Vec::new();
        while let Ok(e) = ev.recv().await {
            if let SshEvent::SshPrompt { prompt } = e {
                seen.push(prompt.kind);
                let a = answer(prompt.kind, &prompt.fingerprint.clone().unwrap_or_default());
                m2.answer_prompt(&prompt.request_id, a);
                if seen.len() > 8 {
                    break;
                }
            }
        }
        seen
    })
}

fn fingerprint(pubkey: &Path) -> String {
    let out = Command::new("ssh-keygen").arg("-lf").arg(pubkey).output().unwrap();
    String::from_utf8_lossy(&out.stdout).split_whitespace().nth(1).unwrap().to_string()
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "starts a local sshd; run with PRISM_SSH_IT=1 … -- --ignored"]
async fn ssh_it_host_key_master_reuse_kill_and_files() {
    if !enabled() {
        return;
    }
    let mut s = setup("");
    let m = manager(&s);
    let fp = fingerprint(&s.p("hostkey.pub"));
    let fp2 = fp.clone();
    let asked = answer_prompts(&m, move |kind, shown| {
        assert_eq!(kind, SshPromptKind::HostKey);
        assert_eq!(shown, fp2, "the dialog shows the real fingerprint");
        Some("yes".into())
    });
    // Unknown host key: asked once, trusted, written to the temp known_hosts.
    let st = m.connect("it").await.expect("connects");
    assert_eq!(st.state, SshState::Connected);
    assert!(std::fs::read_to_string(s.p("known_hosts")).unwrap().contains("ssh-ed25519"));
    assert!(m.facts("it").unwrap().os.len() > 2);

    // Commands reuse the master: the second one is fast.
    let echo = || RemoteOp::Command { command: "echo \"hi $USER\"".into(), cwd: RemotePath::dir(""), login_shell: false, path: None };
    let r = m.run("it", echo(), None, Duration::from_secs(20)).await.unwrap();
    assert!(String::from_utf8_lossy(&r.stdout).starts_with("hi "));
    let t0 = Instant::now();
    m.run("it", echo(), None, Duration::from_secs(20)).await.unwrap();
    let ms = t0.elapsed().as_millis();
    assert!(ms < 1000, "second command took {ms} ms");
    eprintln!("second command over the master: {ms} ms");

    // A long command reports its pid; killing its group ends it.
    let sink: prism_engine::ssh::Sink = Arc::new(|_, _| {});
    let h = m.start("it", RemoteOp::Command { command: "sleep 30 & sleep 30; wait".into(), cwd: RemotePath::dir(""), login_shell: false, path: None }, None, sink).await.unwrap();
    let t0 = Instant::now();
    while h.remote_pid.get().is_none() {
        assert!(t0.elapsed() < Duration::from_secs(5), "no pid");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let pid = *h.remote_pid.get().unwrap();
    m.kill("it", pid).await;
    let code = tokio::time::timeout(Duration::from_secs(8), h.exit).await.expect("ended after the kill").unwrap();
    assert_ne!(code, 0);
    let alive = Command::new("pgrep").args(["-g", &pid.to_string()]).output().unwrap();
    assert!(String::from_utf8_lossy(&alive.stdout).trim().is_empty(), "nothing of the group is left");

    // Files over ssh: write, read back, stale write refused.
    let f = RemotePath::resolve("it's a file.txt", &s.dir.path().display().to_string()).unwrap();
    let w = m.run("it", RemoteOp::Write { path: f.clone(), expect: Some("absent".into()), create_dirs: false }, Some(b"one\n".to_vec()), Duration::from_secs(20)).await.unwrap();
    let (_, h1) = parse_written(&w.stdout).unwrap();
    let r = m.run("it", RemoteOp::Read { path: f.clone(), max: 1 << 20 }, None, Duration::from_secs(20)).await.unwrap();
    assert!(matches!(ReadResult::parse(&r.stdout).unwrap(), ReadResult::File { hash: Some(h), .. } if h == h1));
    std::fs::write(s.dir.path().join("it's a file.txt"), "theirs\n").unwrap();
    let w2 = m.run("it", RemoteOp::Write { path: f.clone(), expect: Some(h1), create_dirs: false }, Some(b"mine\n".to_vec()), Duration::from_secs(20)).await.unwrap();
    assert_eq!(w2.code, prism_engine::ssh::remote::EXIT_STALE);

    // The master dies with the server: the host goes idle, then reconnects.
    s.stop();
    let t0 = Instant::now();
    while m.status("it").state == SshState::Connected {
        assert!(t0.elapsed() < Duration::from_secs(60), "the lost master was not noticed");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    s.start();
    m.run("it", echo(), None, Duration::from_secs(30)).await.expect("reconnects on use");

    // A changed host key is refused, without a prompt.
    m.disconnect("it").await;
    keygen(&s.p("otherkey"), "");
    let other = std::fs::read_to_string(s.p("otherkey.pub")).unwrap();
    let k = other.split_whitespace().take(2).collect::<Vec<_>>().join(" ");
    std::fs::write(s.p("known_hosts"), format!("[127.0.0.1]:{} {k}\n", s.port)).unwrap();
    let e = m.connect("it").await.unwrap_err();
    assert_eq!(e.code, SshErrorCode::HostKeyChanged, "{e:?}");
    assert!(e.known_hosts_line.unwrap_or_default().contains("known_hosts:1"));
    m.shutdown().await;
    asked.abort();
    let _ = fp;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "starts a local sshd; run with PRISM_SSH_IT=1 … -- --ignored"]
async fn ssh_it_passphrase_and_refused_key() {
    if !enabled() {
        return;
    }
    let s = setup("secret pass");
    let m = manager(&s);
    // Refusing the host key: no connection, nothing written.
    let refuse = answer_prompts(&m, |_, _| None);
    let e = m.connect("it").await.unwrap_err();
    assert_eq!(e.code, SshErrorCode::HostKeyUnknown, "{e:?}");
    assert!(!s.p("known_hosts").exists() || std::fs::read_to_string(s.p("known_hosts")).unwrap().is_empty());
    refuse.abort();
    // Trust the key, then type the key's passphrase.
    let asked = answer_prompts(&m, |kind, _| match kind {
        SshPromptKind::HostKey => Some("yes".into()),
        SshPromptKind::Passphrase => Some("secret pass".into()),
        _ => None,
    });
    m.connect("it").await.expect("connects with the passphrase");
    m.shutdown().await;
    asked.abort();
}
