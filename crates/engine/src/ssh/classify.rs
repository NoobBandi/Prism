//! ssh's stderr and exit code → a stable error code with a plain message.
//! ssh exits with 255 for its own failures; any other code is the remote
//! command's.

use prism_protocol::{SshErrorCode, SshErrorInfo};

/// Lines of ssh noise that say nothing about the failure.
fn noise(l: &str) -> bool {
    let l = l.trim();
    l.is_empty() || l.starts_with("@@@@") || l.starts_with("Warning: Permanently added")
}

/// Classify a failed connection or command. `None`: not an ssh failure
/// (a command that exited with its own code).
pub fn classify(stderr: &str, exit: Option<i32>) -> Option<SshErrorInfo> {
    if exit.is_some_and(|c| c != 255) {
        return None;
    }
    let s = stderr;
    let has = |p: &str| s.contains(p);
    let lower = s.to_lowercase();
    let detail: String = s.lines().filter(|l| !noise(l)).collect::<Vec<_>>().join("\n");
    let info = |code: SshErrorCode, msg: &str| SshErrorInfo::new(code, msg).with_detail(detail.clone());
    let out = if has("REMOTE HOST IDENTIFICATION HAS CHANGED") || (has("Host key for") && has("has changed")) {
        let mut i = info(
            SshErrorCode::HostKeyChanged,
            "The host's key is not the one this computer knows. This can mean someone is intercepting the connection, or that the server was reinstalled. Prism won't connect; check with the server's admin, then remove the old key in a terminal (ssh-keygen -R <host>).",
        );
        i.known_hosts_line = s.lines().find_map(|l| {
            let l = l.trim().strip_prefix("Offending ")?;
            let at = l.find(" key in ")?;
            Some(l[at + 8..].trim().to_string())
        });
        i
    } else if has("Host key verification failed") || has("No ") && has("host key is known for") {
        info(SshErrorCode::HostKeyUnknown, "The host's key wasn't trusted, so the connection was not made.")
    } else if has("Could not resolve hostname") || lower.contains("name or service not known") || lower.contains("nodename nor servname") || lower.contains("temporary failure in name resolution") {
        info(SshErrorCode::Dns, "The host name could not be found. Check the spelling, or your network and VPN.")
    } else if has("Connection refused") {
        info(SshErrorCode::Refused, "The host refused the connection: nothing listens for SSH on that port, or a firewall blocks it.")
    } else if has("No route to host") || has("Network is unreachable") || has("Host is down") {
        info(SshErrorCode::Refused, "The host can't be reached from this network (no route to host).")
    } else if lower.contains("timed out") || has("Connection timeout") {
        info(SshErrorCode::Timeout, "The host didn't answer in time.")
    } else if has("Permission denied (") || has("Too many authentication failures") || has("Authentication failed") {
        info(SshErrorCode::AuthFailed, "The server didn't accept any of your keys or the password. Check the user name, and that your key is loaded (ssh-add -l) or set in the host's settings.")
    } else if has("Control socket connect") || has("mux_client") || has("Connection closed by") || has("Connection reset") || has("Broken pipe") || has("client_loop") || has("kex_exchange_identification") || has("closed by remote host") {
        info(SshErrorCode::ConnectionLost, "The connection to the host was lost.")
    } else {
        let first = detail.lines().next().unwrap_or("").trim();
        let msg = if first.is_empty() { "ssh failed without saying why.".to_string() } else { first.trim_start_matches("ssh: ").to_string() };
        info(SshErrorCode::Other, &msg)
    };
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn code(stderr: &str) -> SshErrorCode {
        classify(stderr, Some(255)).unwrap().code
    }

    #[test]
    fn recorded_openssh_messages() {
        assert_eq!(code("ssh: connect to host 10.0.0.9 port 22: Connection refused\r\n"), SshErrorCode::Refused);
        assert_eq!(code("ssh: Could not resolve hostname nope.invalid: nodename nor servname provided, or not known\n"), SshErrorCode::Dns);
        assert_eq!(code("ssh: Could not resolve hostname x: Name or service not known\n"), SshErrorCode::Dns);
        assert_eq!(code("ssh: connect to host 203.0.113.1 port 22: Operation timed out\n"), SshErrorCode::Timeout);
        assert_eq!(code("ssh: connect to host 203.0.113.1 port 22: Connection timed out\n"), SshErrorCode::Timeout);
        assert_eq!(code("deploy@web: Permission denied (publickey,password).\n"), SshErrorCode::AuthFailed);
        assert_eq!(code("Received disconnect from 1.2.3.4 port 22:2: Too many authentication failures\n"), SshErrorCode::AuthFailed);
        assert_eq!(code("No ED25519 host key is known for web and you have requested strict checking.\nHost key verification failed.\n"), SshErrorCode::HostKeyUnknown);
        assert_eq!(code("Host key verification failed.\n"), SshErrorCode::HostKeyUnknown);
        assert_eq!(code("kex_exchange_identification: read: Connection reset by peer\n"), SshErrorCode::ConnectionLost);
        assert_eq!(code("Control socket connect(/tmp/prism-501/abc): No such file or directory\n"), SshErrorCode::ConnectionLost);
        assert_eq!(code("Connection to web closed by remote host.\n"), SshErrorCode::ConnectionLost);
        assert_eq!(code("ssh: connect to host 10.1.1.1 port 22: No route to host\n"), SshErrorCode::Refused);
        let other = classify("ssh: something new\n", Some(255)).unwrap();
        assert_eq!((other.code, other.message.as_str()), (SshErrorCode::Other, "something new"));
        // A command's own failure is not an ssh error.
        assert!(classify("grep: x: No such file", Some(2)).is_none());
    }

    #[test]
    fn changed_key_names_the_known_hosts_line() {
        let s = "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\nIT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\nThe fingerprint for the ED25519 key sent by the remote host is\nSHA256:abc.\nPlease contact your system administrator.\nAdd correct host key in /Users/me/.ssh/known_hosts to get rid of this message.\nOffending ED25519 key in /Users/me/.ssh/known_hosts:12\nHost key for web has changed and you have requested strict checking.\nHost key verification failed.\n";
        let i = classify(s, Some(255)).unwrap();
        assert_eq!(i.code, SshErrorCode::HostKeyChanged);
        assert_eq!(i.known_hosts_line.as_deref(), Some("/Users/me/.ssh/known_hosts:12"));
        assert!(!i.detail.unwrap().contains("@@@@"));
    }
}
