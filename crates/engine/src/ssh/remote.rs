//! What runs on the host: POSIX `sh` scripts for commands, file reads and
//! writes, process-group kills and the first-contact facts, and the parsing
//! of what they print. Pure functions (tested by running the scripts through
//! the local `/bin/sh`).
//!
//! Every script is sent as one argument, `/bin/sh -c '<script>'`, so it runs
//! the same whatever the user's login shell is.

use prism_protocol::SshFacts;

/// Exit code of the command wrapper when its directory doesn't exist.
pub const EXIT_NO_DIR: i32 = 97;
/// Exit code of a write / remove whose file changed since it was read.
pub const EXIT_STALE: i32 = 98;
/// Exit code of a write that could not be done.
pub const EXIT_WRITE_FAILED: i32 = 96;
/// Exit code of the command wrapper when sudo didn't take the password (nothing ran).
pub const EXIT_SUDO: i32 = 95;
/// Most bytes a read brings back (and the largest file that can be edited).
pub const MAX_READ: usize = 2 * 1024 * 1024;

/// POSIX single quotes: `it's` → `'it'\''s'`.
pub fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// A path on a host: absolute, or under the remote user's `$HOME`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RemotePath {
    /// Relative to `$HOME` (`~/…`).
    pub home: bool,
    /// The absolute path, or the part after `~/`.
    pub path: String,
}

impl RemotePath {
    /// `path` as the agent gave it: absolute, `~`, `~/…`, or relative to the
    /// host's default folder (`default_dir`; empty = the login folder).
    pub fn resolve(path: &str, default_dir: &str) -> Result<RemotePath, String> {
        let p = path.trim();
        if p.is_empty() {
            return Err("the path is empty".into());
        }
        if p.chars().any(char::is_control) {
            return Err("the path contains control characters".into());
        }
        if p.starts_with('/') {
            return Ok(RemotePath { home: false, path: tidy(p) });
        }
        if p == "~" {
            return Ok(RemotePath { home: true, path: String::new() });
        }
        if let Some(rest) = p.strip_prefix("~/") {
            return Ok(RemotePath { home: true, path: tidy(rest) });
        }
        if p.starts_with('~') {
            return Err(format!("{p}: other users' home folders (~user) are not supported; use an absolute path"));
        }
        let base = if default_dir.is_empty() { RemotePath { home: true, path: String::new() } } else { RemotePath::resolve(default_dir, "")? };
        let rel = p.strip_prefix("./").unwrap_or(p);
        let joined = if base.path.is_empty() || base.path == "/" { format!("{}{rel}", base.path) } else { format!("{}/{rel}", base.path) };
        Ok(RemotePath { home: base.home, path: tidy(&joined) })
    }

    /// The default folder of a host (`""` = the login folder).
    pub fn dir(default_dir: &str) -> RemotePath {
        if default_dir.is_empty() {
            RemotePath { home: true, path: String::new() }
        } else {
            RemotePath::resolve(default_dir, "").unwrap_or(RemotePath { home: true, path: String::new() })
        }
    }

    /// As a shell word: `'/srv/app'` or `"$HOME"/'www'`.
    pub fn shell(&self) -> String {
        if self.home {
            format!("\"$HOME\"/{}", quote(&self.path))
        } else {
            quote(&self.path)
        }
    }

    /// As shown to the user and the model: `/srv/app` or `~/www`.
    pub fn display(&self) -> String {
        if self.home {
            if self.path.is_empty() {
                "~".into()
            } else {
                format!("~/{}", self.path)
            }
        } else {
            self.path.clone()
        }
    }
}

/// Collapse `//` and a trailing `/` (but keep `/`).
fn tidy(p: &str) -> String {
    let mut out = String::with_capacity(p.len());
    for c in p.chars() {
        if c == '/' && out.ends_with('/') {
            continue;
        }
        out.push(c);
    }
    while out.len() > 1 && out.ends_with('/') {
        out.pop();
    }
    out
}

/// What to do on the host.
#[derive(Debug, Clone, PartialEq)]
pub enum RemoteOp {
    /// Run a command in `cwd` (output: the command's own stdout and stderr):
    /// in bash where the host has it, else `/bin/sh`, with `path` as `PATH`
    /// (the login shell's, from the facts). `login_shell`: through
    /// `"$SHELL" -l` instead (an explicit host setting). `sudo`: the user's
    /// password is the first line of stdin; sudo checks it once, and what
    /// the command runs with sudo goes on from there.
    Command { command: String, cwd: RemotePath, login_shell: bool, path: Option<String>, sudo: bool },
    /// Whether sudo works: with the password on stdin, or (`false`) without one.
    Sudo { password: bool },
    /// Type, size, hash and the first `max` bytes of a file (a directory: its listing).
    Read { path: RemotePath, max: usize },
    /// Replace a file with stdin. `expect`: the hash it must still have
    /// (`absent`: it must not exist), else nothing is written (exit 98).
    Write { path: RemotePath, expect: Option<String>, create_dirs: bool },
    /// Delete a file (same `expect` check).
    Remove { path: RemotePath, expect: Option<String> },
    /// Signal the process group of a command started earlier. `sudo`: as root
    /// too (the command ran things with sudo), with the password on stdin.
    Kill { pid: u32, signal: &'static str, sudo: bool },
    /// OS, architecture, shell and tools of the host.
    Facts,
}

/// `h FILE` prints the file's hash: SHA-256 where a tool for it exists,
/// else POSIX `cksum`. The same host always picks the same one, so a hash
/// read earlier compares with one made now.
const HASH_FN: &str = r#"h() {
  if command -v sha256sum >/dev/null 2>&1; then set -- "$(sha256sum < "$1")"; echo "sha256:${1%% *}"
  elif command -v shasum >/dev/null 2>&1; then set -- "$(shasum -a 256 < "$1")"; echo "sha256:${1%% *}"
  elif command -v openssl >/dev/null 2>&1; then set -- "$(openssl dgst -sha256 < "$1")"; echo "sha256:${1##* }"
  else set -- $(cksum < "$1"); echo "cksum:$1:$2"; fi
}"#;

/// The check a write or remove starts with.
fn expect_check(expect: Option<&str>) -> String {
    match expect {
        None => String::new(),
        Some("absent") => format!(
            "if [ -e \"$f\" ] || [ -L \"$f\" ]; then echo 'prism: the file was created on the host after it was read' >&2; exit {EXIT_STALE}; fi\n"
        ),
        Some(h) => format!(
            "if [ ! -f \"$f\" ]; then echo 'prism: the file was removed on the host after it was read' >&2; exit {EXIT_STALE}; fi\n\
             if [ \"$(h \"$f\")\" != {} ]; then echo 'prism: the file changed on the host after it was read' >&2; exit {EXIT_STALE}; fi\n",
            quote(h)
        ),
    }
}

/// Tells Prism the pid of the command (see [`PidFilter`]).
const PID_MARK: &str = "printf '\\036PRISM-PID %s\\036\\n' \"$$\" >&2\n";

/// Run `command` once sudo has taken the password on stdin.
///
/// sudo remembers a password for a terminal, so this runs on one of its own
/// (`ssh -tt`): then every sudo of the command counts, in scripts and
/// subshells too. The terminal is only there for that: it is raw, without
/// echo, before the password is sent (`PRISM-READY`), and the command itself
/// gets no stdin and a pipe for its output. Where the host gives no terminal,
/// sudo remembers it for the process that starts it, so `exec` keeps this
/// one, and a line after the command keeps the shell from becoming it.
fn sudo_script(command: &str, login_shell: bool) -> String {
    let shell = if login_shell {
        "set -- \"${SHELL:-/bin/sh}\" -l -c"
    } else {
        "if command -v bash >/dev/null 2>&1; then set -- bash -c; else set -- /bin/sh -c; fi"
    };
    format!(
        "c={c}\n{shell}\n\
         t=; if [ -t 0 ]; then stty raw -echo && t=1 || exit {EXIT_SUDO}; fi\n\
         printf '\\036PRISM-READY\\036\\n' >&2\n\
         sudo -S -p '' -v >/dev/null 2>&1 || {{ echo 'prism: sudo refused the password' >&2; exit {EXIT_SUDO}; }}\n\
         {PID_MARK}\
         if [ \"$t\" ]; then\n\
         \x20 exec 3>&1\n\
         \x20 s=$({{ {{ \"$@\" \"$c\" </dev/null 2>&1 3>&- 4>&-; echo $? >&4; }} | cat >&3; }} 4>&1)\n\
         \x20 exit \"${{s:-1}}\"\n\
         fi\n\
         case \"$1\" in *fish) e='exit $status' ;; *) e='exit $?' ;; esac\n\
         exec \"$@\" \"$c\n$e\" </dev/null",
        c = quote(command),
    )
}

impl RemoteOp {
    /// The `sh` script for this operation.
    pub fn script(&self) -> String {
        match self {
            RemoteOp::Command { command, cwd, login_shell, path, sudo } => {
                let run = if *sudo {
                    sudo_script(command, *login_shell)
                } else if *login_shell {
                    format!("{PID_MARK}exec \"${{SHELL:-/bin/sh}}\" -l -c {}", quote(command))
                } else {
                    format!("{PID_MARK}if command -v bash >/dev/null 2>&1; then exec bash -c {c}; else exec /bin/sh -c {c}; fi", c = quote(command))
                };
                let path = match path.as_deref().filter(|p| !*login_shell && p.contains('/')) {
                    Some(p) => format!("export PATH={}\n", quote(p)),
                    None => String::new(),
                };
                format!(
                    "export PAGER=cat GIT_PAGER=cat SYSTEMD_PAGER=cat MANPAGER=cat TERM=dumb DEBIAN_FRONTEND=noninteractive GIT_TERMINAL_PROMPT=0 NO_COLOR=1\n\
                     {path}\
                     cd -- {dir} 2>/dev/null || {{ echo 'prism: no such directory: '{disp} >&2; exit {EXIT_NO_DIR}; }}\n\
                     {run}",
                    dir = cwd.shell(),
                    disp = quote(&cwd.display()),
                )
            }
            RemoteOp::Read { path, max } => format!(
                "f={f}\n{HASH_FN}\n\
                 if [ -d \"$f\" ]; then echo PRISM-DIR; ls -la -- \"$f\"; exit 0; fi\n\
                 if [ ! -e \"$f\" ]; then echo PRISM-MISSING; exit 0; fi\n\
                 if [ ! -r \"$f\" ]; then echo PRISM-DENIED; exit 0; fi\n\
                 s=$(wc -c < \"$f\" | tr -d ' ')\n\
                 if [ \"$s\" -le {max} ]; then x=$(h \"$f\"); else x=-; fi\n\
                 echo \"PRISM-FILE $s $x\"\n\
                 head -c {max} < \"$f\" 2>/dev/null || dd bs={max} count=1 < \"$f\" 2>/dev/null\n",
                f = path.shell(),
            ),
            RemoteOp::Write { path, expect, create_dirs } => {
                let mk = if *create_dirs {
                    format!("mkdir -p -- \"$d\" || {{ echo \"prism: could not create $d\" >&2; exit {EXIT_NO_DIR}; }}")
                } else {
                    format!("echo \"prism: no such directory: $d\" >&2; exit {EXIT_NO_DIR}")
                };
                format!(
                    "f={f}\n{HASH_FN}\n{check}\
                     d=$(dirname -- \"$f\")\n\
                     if [ ! -d \"$d\" ]; then {mk}; fi\n\
                     t=\"$d/.prism-$$.tmp\"\n\
                     if [ -L \"$f\" ] || ! ( : > \"$t\" ) 2>/dev/null; then\n\
                     \x20 rm -f -- \"$t\" 2>/dev/null\n\
                     \x20 cat > \"$f\" || {{ echo 'prism: could not write the file' >&2; exit {EXIT_WRITE_FAILED}; }}\n\
                     else\n\
                     \x20 cat > \"$t\" || {{ rm -f -- \"$t\"; echo 'prism: could not write the file' >&2; exit {EXIT_WRITE_FAILED}; }}\n\
                     \x20 if [ -e \"$f\" ]; then chmod \"$(stat -c %a -- \"$f\" 2>/dev/null || stat -f %Lp -- \"$f\" 2>/dev/null || echo 644)\" \"$t\" 2>/dev/null; fi\n\
                     \x20 mv -f -- \"$t\" \"$f\" || {{ rm -f -- \"$t\"; echo 'prism: could not replace the file' >&2; exit {EXIT_WRITE_FAILED}; }}\n\
                     fi\n\
                     echo \"PRISM-WROTE $(wc -c < \"$f\" | tr -d ' ') $(h \"$f\")\"\n",
                    f = path.shell(),
                    check = expect_check(expect.as_deref()),
                )
            }
            RemoteOp::Remove { path, expect } => format!(
                "f={f}\n{HASH_FN}\n{check}rm -f -- \"$f\" || exit {EXIT_WRITE_FAILED}\necho PRISM-REMOVED\n",
                f = path.shell(),
                check = expect_check(expect.as_deref()),
            ),
            RemoteOp::Sudo { password: true } => "LC_ALL=C; export LC_ALL\nexec sudo -S -p '' -v\n".to_string(),
            RemoteOp::Sudo { password: false } => "LC_ALL=C; export LC_ALL\nexec sudo -n true </dev/null\n".to_string(),
            RemoteOp::Kill { pid, signal, sudo: true } => format!(
                "p={pid}; g=$(ps -o pgid= -p \"$p\" 2>/dev/null | tr -d ' ')\n\
                 kill -{signal} -- -\"${{g:-$p}}\" 2>/dev/null\n\
                 sudo -S -p '' kill -{signal} -- -\"${{g:-$p}}\" >/dev/null 2>&1\ntrue\n"
            ),
            RemoteOp::Kill { pid, signal, sudo: false } => format!(
                "p={pid}; g=$(ps -o pgid= -p \"$p\" 2>/dev/null | tr -d ' ')\n\
                 kill -{signal} -- -\"${{g:-$p}}\" 2>/dev/null || kill -{signal} \"$p\" 2>/dev/null\ntrue\n"
            ),
            RemoteOp::Facts => "printf 'os=%s\\n' \"$(uname -s 2>/dev/null)\"\n\
                 printf 'arch=%s\\n' \"$(uname -m 2>/dev/null)\"\n\
                 if [ -r /etc/os-release ]; then sed -n 's/^PRETTY_NAME=//p' /etc/os-release | head -n 1 | sed 's/^\"//;s/\"$//;s/^/pretty=/'; fi\n\
                 if command -v sw_vers >/dev/null 2>&1; then printf 'pretty=macOS %s\\n' \"$(sw_vers -productVersion)\"; fi\n\
                 printf 'shell=%s\\n' \"${SHELL:-}\"\n\
                 for t in rg git sudo bash sha256sum shasum python3 docker systemctl; do command -v \"$t\" >/dev/null 2>&1 && printf 'has=%s\\n' \"$t\"; done\n\
                 t=$(mktemp 2>/dev/null || echo \"/tmp/.prism-path-$$\")\n\
                 \"${SHELL:-/bin/sh}\" -i -l -c env </dev/null >\"$t\" 2>/dev/null & p=$!\n\
                 i=0; while kill -0 \"$p\" 2>/dev/null && [ \"$i\" -lt 40 ]; do sleep 0.1 2>/dev/null || sleep 1; i=$((i+1)); done\n\
                 kill -9 \"$p\" 2>/dev/null\n\
                 sed -n 's/^PATH=/login_path=/p' \"$t\" 2>/dev/null | head -n 1; rm -f -- \"$t\"\n\
                 true\n"
                .to_string(),
        }
    }

    /// It runs on a terminal of its own, and takes its stdin only once it says so.
    pub fn wants_terminal(&self) -> bool {
        matches!(self, RemoteOp::Command { sudo: true, .. })
    }

    /// The remote command line ssh sends: the script, run by `/bin/sh`.
    pub fn remote_command(&self) -> String {
        format!("/bin/sh -c {}", quote(&self.script()))
    }

    /// The command of a `Command` op (for logs and errors).
    pub fn label(&self) -> String {
        match self {
            RemoteOp::Command { command, .. } => command.clone(),
            RemoteOp::Read { path, .. } => format!("read {}", path.display()),
            RemoteOp::Write { path, .. } => format!("write {}", path.display()),
            RemoteOp::Remove { path, .. } => format!("remove {}", path.display()),
            RemoteOp::Kill { pid, signal, .. } => format!("kill -{signal} {pid}"),
            RemoteOp::Sudo { .. } => "sudo".into(),
            RemoteOp::Facts => "facts".into(),
        }
    }
}

/// What sudo prints when it wants a password it can't ask for.
pub fn sudo_needs_password(out: &str) -> bool {
    let o = out.to_lowercase();
    ["a password is required", "interactive authentication is required", "a terminal is required"].iter().any(|t| o.contains(t))
}

/// sudo's stderr after a password: it was wrong (typing it again helps).
pub fn sudo_wrong_password(err: &str) -> bool {
    let e = err.to_lowercase();
    !["not in the sudoers", "may not run sudo", "not allowed", "must have a tty"].iter().any(|t| e.contains(t))
        && ["try again", "incorrect", "no password was provided", "authentication failed"].iter().any(|t| e.contains(t))
}

/// Takes the `PRISM-PID` marker the command wrapper prints first to stderr
/// out of the stream (it may come split across chunks) and keeps the pid.
#[derive(Debug, Default)]
pub struct PidFilter {
    buf: Vec<u8>,
    done: bool,
    pub pid: Option<u32>,
}

impl PidFilter {
    const MARK: &'static [u8] = b"\x1ePRISM-PID ";

    /// What of `chunk` is the command's own output.
    pub fn push(&mut self, chunk: &[u8]) -> Vec<u8> {
        if self.done {
            return chunk.to_vec();
        }
        self.buf.extend_from_slice(chunk);
        let start = find(&self.buf, Self::MARK);
        match start {
            Some(s) => {
                let rest = &self.buf[s + Self::MARK.len()..];
                if let Some(e) = rest.iter().position(|&b| b == 0x1e) {
                    self.pid = std::str::from_utf8(&rest[..e]).ok().and_then(|p| p.trim().parse().ok());
                    let mut end = s + Self::MARK.len() + e + 1;
                    if self.buf.get(end) == Some(&b'\n') {
                        end += 1;
                    }
                    let mut out = self.buf[..s].to_vec();
                    out.extend_from_slice(&self.buf[end..]);
                    self.done = true;
                    self.buf.clear();
                    out
                } else if self.buf.len() > 256 {
                    self.give_up()
                } else {
                    Vec::new()
                }
            }
            None if self.buf.len() > 256 || !Self::MARK.starts_with(&self.buf[..self.buf.len().min(Self::MARK.len())]) => self.give_up(),
            None => Vec::new(),
        }
    }

    /// The stream ended: whatever is held back is output after all.
    pub fn finish(&mut self) -> Vec<u8> {
        if self.done {
            return Vec::new();
        }
        self.give_up()
    }

    fn give_up(&mut self) -> Vec<u8> {
        self.done = true;
        std::mem::take(&mut self.buf)
    }
}

/// The same for a command with sudo ([`sudo_script`]), whose marks come on
/// stdout when it has a terminal: nothing before the pid is the command's.
#[derive(Debug, Default)]
pub struct Opening {
    held: [Vec<u8>; 2],
    done: bool,
    /// The host waits for the password, which no terminal shows.
    pub ready: bool,
    pub pid: Option<u32>,
}

impl Opening {
    const READY: &'static [u8] = b"\x1ePRISM-READY\x1e";

    /// What of `chunk` (`stream`: 0 stdout, 1 stderr) is the command's own output.
    pub fn push(&mut self, stream: usize, chunk: &[u8]) -> Vec<u8> {
        let mut buf = std::mem::take(&mut self.held[stream]);
        buf.extend_from_slice(chunk);
        if self.done {
            return buf;
        }
        self.ready |= find(&buf, Self::READY).is_some();
        if let Some(s) = find(&buf, PidFilter::MARK) {
            let rest = &buf[s + PidFilter::MARK.len()..];
            if let Some(e) = rest.iter().position(|&b| b == 0x1e) {
                self.pid = std::str::from_utf8(&rest[..e]).ok().and_then(|p| p.trim().parse().ok());
                self.done = true;
                let rest = &rest[e + 1..];
                return rest.strip_prefix(b"\n").unwrap_or(rest).to_vec();
            }
        }
        self.held[stream] = buf;
        Vec::new()
    }

    /// The stream ended: what is held back says why nothing ran.
    pub fn finish(&mut self, stream: usize) -> Vec<u8> {
        let buf = std::mem::take(&mut self.held[stream]);
        match find(&buf, Self::READY) {
            Some(s) => {
                let rest = &buf[s + Self::READY.len()..];
                rest.strip_prefix(b"\n").unwrap_or(rest).to_vec()
            }
            None => buf,
        }
    }
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// What a `Read` op found.
#[derive(Debug, Clone, PartialEq)]
pub enum ReadResult {
    /// A directory, with its `ls -la` listing.
    Dir(String),
    Missing,
    Denied,
    File {
        size: u64,
        /// `None` when the file is larger than what was read (not hashed).
        hash: Option<String>,
        /// The first `max` bytes.
        bytes: Vec<u8>,
    },
}

impl ReadResult {
    pub fn parse(out: &[u8]) -> Result<ReadResult, String> {
        let nl = out.iter().position(|&b| b == b'\n').unwrap_or(out.len());
        let head = String::from_utf8_lossy(&out[..nl]).trim().to_string();
        let rest = out.get(nl + 1..).unwrap_or(&[]);
        let mut words = head.split_whitespace();
        match words.next() {
            Some("PRISM-DIR") => Ok(ReadResult::Dir(String::from_utf8_lossy(rest).into_owned())),
            Some("PRISM-MISSING") => Ok(ReadResult::Missing),
            Some("PRISM-DENIED") => Ok(ReadResult::Denied),
            Some("PRISM-FILE") => {
                let size = words.next().and_then(|s| s.parse().ok()).ok_or("bad size")?;
                let hash = words.next().filter(|h| *h != "-").map(str::to_string);
                Ok(ReadResult::File { size, hash, bytes: rest.to_vec() })
            }
            _ => Err(format!("unexpected reply from the host: {}", head.chars().take(200).collect::<String>())),
        }
    }
}

/// `PRISM-WROTE <size> <hash>` → (size, hash).
pub fn parse_written(out: &[u8]) -> Option<(u64, String)> {
    let text = String::from_utf8_lossy(out);
    let line = text.lines().find(|l| l.starts_with("PRISM-WROTE "))?;
    let mut w = line.split_whitespace().skip(1);
    Some((w.next()?.parse().ok()?, w.next()?.to_string()))
}

/// The output of `Facts`.
pub fn parse_facts(out: &str) -> SshFacts {
    let mut f = SshFacts::default();
    for line in out.lines() {
        let Some((k, v)) = line.split_once('=') else { continue };
        let v = v.trim();
        match k {
            "os" => f.os = v.to_string(),
            "arch" => f.arch = v.to_string(),
            "pretty" if !v.is_empty() && f.pretty.is_none() => f.pretty = Some(v.to_string()),
            "shell" => f.shell = v.to_string(),
            "has" => f.tools.push(v.to_string()),
            "login_path" if v.contains('/') => f.login_path = Some(v.to_string()),
            _ => {}
        }
    }
    f
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_resolve_against_the_default_folder() {
        let r = |p: &str, d: &str| RemotePath::resolve(p, d).map(|x| x.display());
        assert_eq!(r("/etc/nginx/nginx.conf", "/srv").unwrap(), "/etc/nginx/nginx.conf");
        assert_eq!(r("src/app.py", "/srv/app").unwrap(), "/srv/app/src/app.py");
        assert_eq!(r("./x", "/srv/app/").unwrap(), "/srv/app/x");
        assert_eq!(r("x", "").unwrap(), "~/x");
        assert_eq!(r("x", "~/www").unwrap(), "~/www/x");
        assert_eq!(r("~", "/srv").unwrap(), "~");
        assert_eq!(r("~/a//b/", "/srv").unwrap(), "~/a/b");
        assert_eq!(r("x", "/").unwrap(), "/x");
        assert!(r("~root/x", "").is_err());
        assert!(r("a\nb", "").is_err());
        assert!(r("  ", "").is_err());
        assert_eq!(RemotePath::resolve("~/w", "").unwrap().shell(), "\"$HOME\"/'w'");
        assert_eq!(RemotePath::dir("").display(), "~");
    }

    #[test]
    fn pid_marker_is_taken_out_even_when_split() {
        let mut f = PidFilter::default();
        let mut out = f.push(b"\x1ePRISM-");
        out.extend(f.push(b"PID 4321\x1e\nerr line\n"));
        out.extend(f.push(b"more\n"));
        assert_eq!(f.pid, Some(4321));
        assert_eq!(out, b"err line\nmore\n");
        // No marker: everything passes through.
        let mut f = PidFilter::default();
        let mut out = f.push(b"ssh: connect to host x port 22: Connection refused\n");
        out.extend(f.finish());
        assert_eq!(f.pid, None);
        assert!(String::from_utf8_lossy(&out).contains("Connection refused"));
    }

    #[test]
    fn replies_parse() {
        assert_eq!(ReadResult::parse(b"PRISM-MISSING\n").unwrap(), ReadResult::Missing);
        assert_eq!(
            ReadResult::parse(b"PRISM-FILE 3 sha256:abc\nhi\n").unwrap(),
            ReadResult::File { size: 3, hash: Some("sha256:abc".into()), bytes: b"hi\n".to_vec() }
        );
        assert!(matches!(ReadResult::parse(b"PRISM-FILE 9999999 -\nxx").unwrap(), ReadResult::File { hash: None, .. }));
        assert!(ReadResult::parse(b"garbage").is_err());
        assert_eq!(parse_written(b"PRISM-WROTE 12 sha256:ff\n"), Some((12, "sha256:ff".into())));
        let f = parse_facts("os=Linux\narch=x86_64\npretty=Ubuntu 24.04.1 LTS\nshell=/bin/bash\nhas=git\nhas=sudo\n");
        assert_eq!(f.summary(), "Ubuntu 24.04.1 LTS x86_64, bash");
        assert_eq!(f.tools, ["git", "sudo"]);
    }

    /// The scripts, run by the local `/bin/sh` against a temp folder (the
    /// host is this computer): quoting, reads, stale-write refusal,
    /// symlinks, modes, removes, kills.
    #[cfg(unix)]
    mod sh {
        use super::*;
        use std::process::{Command, Stdio};

        fn run(op: &RemoteOp, stdin: &[u8]) -> (i32, Vec<u8>, String) {
            use std::io::Write;
            let mut c = Command::new("/bin/sh")
                .args(["-c", &op.remote_command()])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            // A refused write ends before it reads what it was sent.
            match c.stdin.take().unwrap().write_all(stdin) {
                Err(e) if e.kind() != std::io::ErrorKind::BrokenPipe => panic!("{e}"),
                _ => {}
            }
            let o = c.wait_with_output().unwrap();
            (o.status.code().unwrap_or(-1), o.stdout, String::from_utf8_lossy(&o.stderr).into_owned())
        }

        fn abs(p: &std::path::Path) -> RemotePath {
            RemotePath { home: false, path: p.to_string_lossy().into_owned() }
        }

        #[test]
        fn quoting_round_trips_through_sh() {
            for s in ["plain", "it's", "a'b'c", "$HOME `id` $(id)", "new\nline", "tab\there", "雙引號\"與'單引號'", "\\back\\slash", "", "'", "!x"] {
                let out = Command::new("/bin/sh").args(["-c", &format!("printf %s {}", quote(s))]).output().unwrap();
                assert_eq!(String::from_utf8_lossy(&out.stdout), s, "{s:?}");
            }
        }

        #[test]
        fn command_wrapper_runs_in_its_folder_and_reports_its_pid() {
            let dir = tempfile::tempdir().unwrap();
            let op = RemoteOp::Command { command: "pwd; echo \"it's $((1+1))\"; echo err >&2; exit 3".into(), cwd: abs(dir.path()), login_shell: false, path: None, sudo: false };
            let (code, out, err) = run(&op, b"");
            assert_eq!(code, 3);
            let out = String::from_utf8_lossy(&out);
            assert!(out.contains(&*dir.path().canonicalize().unwrap().to_string_lossy()) || out.contains(&*dir.path().to_string_lossy()), "{out}");
            assert!(out.contains("it's 2"), "{out}");
            let mut f = PidFilter::default();
            let mut e = f.push(err.as_bytes());
            e.extend(f.finish());
            assert!(f.pid.is_some(), "{err:?}");
            assert_eq!(String::from_utf8_lossy(&e), "err\n");
            let missing = RemoteOp::Command { command: "true".into(), cwd: abs(&dir.path().join("nope")), login_shell: false, path: None, sudo: false };
            let (code, _, err) = run(&missing, b"");
            assert_eq!(code, EXIT_NO_DIR, "{err}");
            assert!(err.contains("no such directory"));
        }

        #[test]
        fn commands_run_in_bash_with_the_login_path() {
            let dir = tempfile::tempdir().unwrap();
            let bin = dir.path().join("bin");
            std::fs::create_dir(&bin).unwrap();
            let tool = bin.join("prism-only-here");
            std::fs::write(&tool, "#!/bin/sh\necho found-it\n").unwrap();
            std::fs::set_permissions(&tool, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
            let path = format!("{}:/usr/bin:/bin", bin.display());
            // bash syntax works, and the login PATH finds the tool.
            let op = RemoteOp::Command { command: "a=(x y); echo ${#a[@]} $BASH_VERSION | cut -c1-1; prism-only-here".into(), cwd: abs(dir.path()), login_shell: false, path: Some(path), sudo: false };
            let (code, out, err) = run(&op, b"");
            assert_eq!(code, 0, "{err}");
            assert_eq!(String::from_utf8_lossy(&out), "2\nfound-it\n");
        }

        /// A stand-in for sudo without a terminal: it remembers a password
        /// for the process that started it.
        #[test]
        fn without_a_terminal_a_password_counts_for_each_direct_sudo() {
            let dir = tempfile::tempdir().unwrap();
            let bin = dir.path().join("bin");
            std::fs::create_dir(&bin).unwrap();
            let sudo = bin.join("sudo");
            let seen = dir.path().join("ticket").display().to_string();
            std::fs::write(&sudo, format!("#!/bin/sh\nif [ \"$1\" = -S ]; then IFS= read -r p; [ \"$p\" = 'it'\\''s \"it\"' ] || exit 1; echo $PPID > '{seen}'; exit 0; fi\n[ \"$(cat '{seen}' 2>/dev/null)\" = $PPID ] || {{ echo 'sudo: a password is required' >&2; exit 1; }}\n\"$@\"\n")).unwrap();
            std::fs::set_permissions(&sudo, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
            let path = Some(format!("{}:/usr/bin:/bin", bin.display()));
            let op = |c: &str| RemoteOp::Command { command: c.into(), cwd: abs(dir.path()), login_shell: false, path: path.clone(), sudo: true };
            let right = b"it's \"it\"\nrest";
            for (c, want, exit) in [
                ("sudo echo one", "one\n", 0),
                ("echo two | sudo cat && for i in 3; do sudo echo $i; done", "two\n3\n", 0),
                ("sudo sh -c 'exit 3'", "", 3),
                ("cat; sudo echo no-password-on-stdin # done", "no-password-on-stdin\n", 0),
                ("cat <<X | sudo cat\nhere\nX", "here\n", 0),
            ] {
                let (code, out, err) = run(&op(c), right);
                assert_eq!((String::from_utf8_lossy(&out).as_ref(), code), (want, exit), "{c}: {err}");
            }
            // Wrong: nothing of the command runs.
            let (code, out, err) = run(&op("echo ran"), b"nope\n");
            assert!(code == EXIT_SUDO && out.is_empty() && !err.contains("PRISM-PID"), "{code} {err}");
        }

        #[test]
        fn what_sudo_says() {
            assert!(sudo_needs_password("sudo: a password is required") && sudo_needs_password("sudo: interactive authentication is required") && sudo_needs_password("sudo: A terminal is required to authenticate"));
            assert!(sudo_wrong_password("Sorry, try again.\nsudo: no password was provided\nsudo: 1 incorrect password attempt"));
            assert!(!sudo_wrong_password("Sorry, user bob may not run sudo on web.") && !sudo_wrong_password("bob is not in the sudoers file."));
        }

        #[test]
        fn facts_include_the_login_path() {
            let (code, out, err) = run(&RemoteOp::Facts, b"");
            assert_eq!(code, 0, "{err}");
            let f = parse_facts(&String::from_utf8_lossy(&out));
            assert!(f.tools.iter().any(|t| t == "bash"), "{f:?}");
            assert!(f.login_path.as_deref().is_some_and(|p| p.contains("/bin")), "{f:?}");
        }

        #[test]
        fn read_write_remove_with_stale_checks() {
            let dir = tempfile::tempdir().unwrap();
            let file = dir.path().join("it's here.txt");
            let p = abs(&file);
            // Missing, then created with expect = absent.
            let (_, out, _) = run(&RemoteOp::Read { path: p.clone(), max: MAX_READ }, b"");
            assert_eq!(ReadResult::parse(&out).unwrap(), ReadResult::Missing);
            let (code, out, err) = run(&RemoteOp::Write { path: p.clone(), expect: Some("absent".into()), create_dirs: false }, b"one\n");
            assert_eq!(code, 0, "{err}");
            let (size, h1) = parse_written(&out).unwrap();
            assert_eq!(size, 4);
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "one\n");
            // The read's hash matches the write's.
            let (_, out, _) = run(&RemoteOp::Read { path: p.clone(), max: MAX_READ }, b"");
            let ReadResult::File { hash, bytes, .. } = ReadResult::parse(&out).unwrap() else { panic!() };
            assert_eq!(hash.as_deref(), Some(h1.as_str()));
            assert_eq!(bytes, b"one\n");
            // Someone else changes it: a write based on the old read is refused.
            std::fs::write(&file, "theirs\n").unwrap();
            let (code, _, err) = run(&RemoteOp::Write { path: p.clone(), expect: Some(h1.clone()), create_dirs: false }, b"mine\n");
            assert_eq!(code, EXIT_STALE, "{err}");
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "theirs\n", "nothing written");
            // expect = absent on an existing file: refused too.
            let (code, _, _) = run(&RemoteOp::Write { path: p.clone(), expect: Some("absent".into()), create_dirs: false }, b"x");
            assert_eq!(code, EXIT_STALE);
            // The mode of the old file is kept.
            #[cfg(target_family = "unix")]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o750)).unwrap();
                let (code, _, err) = run(&RemoteOp::Write { path: p.clone(), expect: None, create_dirs: false }, b"new\n");
                assert_eq!(code, 0, "{err}");
                assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o750);
            }
            // Missing folders: refused, or made with create_dirs.
            let deep = abs(&dir.path().join("a/b/c.txt"));
            let (code, _, _) = run(&RemoteOp::Write { path: deep.clone(), expect: None, create_dirs: false }, b"x");
            assert_eq!(code, EXIT_NO_DIR);
            let (code, _, _) = run(&RemoteOp::Write { path: deep.clone(), expect: None, create_dirs: true }, b"x");
            assert_eq!(code, 0);
            // A symlink is written through, not replaced.
            let target = dir.path().join("target.conf");
            std::fs::write(&target, "a\n").unwrap();
            let link = dir.path().join("link.conf");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            let (code, _, _) = run(&RemoteOp::Write { path: abs(&link), expect: None, create_dirs: false }, b"b\n");
            assert_eq!(code, 0);
            assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
            assert_eq!(std::fs::read_to_string(&target).unwrap(), "b\n");
            // No temp files are left behind.
            assert!(!std::fs::read_dir(dir.path()).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with(".prism-")));
            // Remove with a stale hash: refused; with the right one: gone.
            let (_, out, _) = run(&RemoteOp::Read { path: p.clone(), max: MAX_READ }, b"");
            let ReadResult::File { hash: Some(h), .. } = ReadResult::parse(&out).unwrap() else { panic!() };
            let (code, _, _) = run(&RemoteOp::Remove { path: p.clone(), expect: Some("sha256:00".into()) }, b"");
            assert_eq!(code, EXIT_STALE);
            let (code, out, _) = run(&RemoteOp::Remove { path: p.clone(), expect: Some(h) }, b"");
            assert_eq!((code, String::from_utf8_lossy(&out).trim()), (0, "PRISM-REMOVED"));
            assert!(!file.exists());
            // A directory reads as its listing.
            let (_, out, _) = run(&RemoteOp::Read { path: abs(dir.path()), max: MAX_READ }, b"");
            assert!(matches!(ReadResult::parse(&out).unwrap(), ReadResult::Dir(l) if l.contains("target.conf")));
        }

        #[test]
        fn facts_and_kill() {
            let (code, out, _) = run(&RemoteOp::Facts, b"");
            assert_eq!(code, 0);
            let f = parse_facts(&String::from_utf8_lossy(&out));
            assert!(!f.os.is_empty() && !f.arch.is_empty(), "{f:?}");
            // Kill a process group (the child is its own group leader here).
            use std::os::unix::process::CommandExt;
            let mut child = Command::new("/bin/sh").args(["-c", "sleep 30 & sleep 30; wait"]).process_group(0).spawn().unwrap();
            let pid = child.id();
            std::thread::sleep(std::time::Duration::from_millis(200));
            let (code, _, _) = run(&RemoteOp::Kill { pid, signal: "TERM", sudo: false }, b"");
            assert_eq!(code, 0);
            let t0 = std::time::Instant::now();
            let st = loop {
                if let Some(st) = child.try_wait().unwrap() {
                    break st;
                }
                assert!(t0.elapsed().as_secs() < 5, "group not killed");
                std::thread::sleep(std::time::Duration::from_millis(50));
            };
            assert!(!st.success());
        }
    }
}
