//! Minimal POSIX-ish shell command analysis for approval decisions.
//!
//! This is NOT a full shell parser. It is deliberately conservative: anything
//! that could chain, redirect or substitute commands marks the command as
//! `compound`, which makes the policy ask the user.

/// Result of analysing a command line.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ShellAnalysis {
    /// Simple commands (word lists with quotes removed), split at `;`, `&&`,
    /// `||`, `|`, `&` and newlines.
    pub segments: Vec<Vec<String>>,
    /// Chaining, pipes, background jobs, redirection, command/process
    /// substitution, subshells or unterminated quotes were found.
    pub compound: bool,
    /// Something other than `;`, `&&`, `||`, `|`, line breaks, or output
    /// sent to `/dev/null` (`2>/dev/null`, `>/dev/null`, `2>&1`) made it
    /// compound: redirection to a file, substitution, a subshell, a
    /// background job or an unterminated quote. Without it, the segments are
    /// all the commands the line runs.
    pub risky: bool,
}

impl ShellAnalysis {
    /// The single simple command, if the line is exactly one non-compound command.
    pub fn simple(&self) -> Option<&[String]> {
        if self.compound || self.segments.len() != 1 {
            return None;
        }
        Some(&self.segments[0])
    }
}

#[allow(unused_assignments)]
pub fn analyze(cmd: &str) -> ShellAnalysis {
    let mut segments: Vec<Vec<String>> = Vec::new();
    let mut seg: Vec<String> = Vec::new();
    let mut tok = String::new();
    let mut tok_started = false;
    let mut compound = false;
    let mut risky = false;

    #[derive(PartialEq)]
    enum St {
        Normal,
        Single,
        Double,
    }
    let mut st = St::Normal;
    let chars: Vec<char> = cmd.chars().collect();
    let mut i = 0;

    macro_rules! end_tok {
        () => {
            if tok_started {
                seg.push(std::mem::take(&mut tok));
                tok_started = false;
            }
        };
    }
    macro_rules! end_seg {
        () => {
            end_tok!();
            if !seg.is_empty() {
                segments.push(std::mem::take(&mut seg));
            }
        };
    }

    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        match st {
            St::Normal => match c {
                ' ' | '\t' => end_tok!(),
                '\n' | '\r' | ';' => {
                    if c != '\r' {
                        compound = true;
                    }
                    end_seg!();
                }
                '&' => {
                    compound = true;
                    if next == Some('&') {
                        i += 1;
                    } else {
                        // A background job, or `&>` (output to a file).
                        risky = true;
                        if next == Some('>') {
                            i += 1;
                        }
                    }
                    end_seg!();
                }
                '|' => {
                    compound = true;
                    if next == Some('|') || next == Some('&') {
                        i += 1;
                    }
                    end_seg!();
                }
                '>' | '<' => {
                    // Redirection (including `2>&1`, `<(...)`, `>(...)`).
                    compound = true;
                    // Output thrown away (`2>/dev/null`, `>/dev/null`) or
                    // stderr into stdout (`2>&1`) changes nothing on disk.
                    let rest: String = chars[i + 1..].iter().collect();
                    let fd_only = !tok_started || tok == "1" || tok == "2";
                    let null = rest.trim_start().strip_prefix("/dev/null").filter(|r| r.is_empty() || r.starts_with([' ', '\t', ';', '|', '&', '\n']));
                    if c == '>' && fd_only && (rest.starts_with("&1") || rest.starts_with("&2")) {
                        tok.clear();
                        tok_started = false;
                        i += 2;
                    } else if c == '>' && fd_only && next != Some('>') && null.is_some() {
                        tok.clear();
                        tok_started = false;
                        i += rest.chars().count() - null.unwrap().chars().count();
                    } else {
                        risky = true;
                        end_tok!();
                    }
                }
                '`' | '(' | ')' | '{' | '}' if c != '{' && c != '}' || tok.is_empty() && !tok_started => {
                    // Command substitution / subshell / brace group at word start.
                    compound = true;
                    risky = true;
                    end_tok!();
                }
                '$' if next == Some('(') => {
                    compound = true;
                    risky = true;
                    end_tok!();
                    i += 1;
                }
                '\\' => {
                    if let Some(n) = next {
                        if n != '\n' {
                            tok.push(n);
                            tok_started = true;
                        }
                        i += 1;
                    }
                }
                '\'' => {
                    st = St::Single;
                    tok_started = true;
                }
                '"' => {
                    st = St::Double;
                    tok_started = true;
                }
                _ => {
                    tok.push(c);
                    tok_started = true;
                }
            },
            St::Single => {
                if c == '\'' {
                    st = St::Normal;
                } else {
                    tok.push(c);
                }
            }
            St::Double => match c {
                '"' => st = St::Normal,
                '\\' if matches!(next, Some('"' | '\\' | '$' | '`')) => {
                    tok.push(next.unwrap());
                    i += 1;
                }
                '`' => {
                    compound = true;
                    risky = true;
                    tok.push(c);
                }
                '$' if next == Some('(') => {
                    compound = true;
                    risky = true;
                    tok.push(c);
                }
                _ => tok.push(c),
            },
        }
        i += 1;
    }
    if st != St::Normal {
        // Unterminated quote: refuse to reason about it.
        compound = true;
        risky = true;
    }
    end_seg!();
    ShellAnalysis { segments, compound, risky }
}

/// Wrapper commands that run another command (skipped to find the real program).
const WRAPPERS: &[&str] = &["sudo", "doas", "env", "command", "builtin", "exec", "nohup", "time", "nice", "xargs", "busybox"];

/// Wrapper options that consume the following word.
const OPTS_WITH_ARG: &[&str] = &["-u", "-g", "-n", "-C", "-p", "-U", "-h", "-D", "-r", "-t"];

/// Words of a simple command with leading wrappers (`sudo`, `env`, ...) and
/// `VAR=value` assignments removed.
pub fn strip_wrappers(words: &[String]) -> &[String] {
    let mut i = 0;
    while i < words.len() {
        let w = words[i].as_str();
        let base = w.rsplit('/').next().unwrap_or(w);
        let is_assign = w.contains('=') && !w.starts_with('=') && !w.starts_with('-') && {
            let name = &w[..w.find('=').unwrap()];
            name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        };
        if is_assign || WRAPPERS.contains(&base) {
            i += 1;
            // Skip wrapper options like `sudo -u root`, `nice -n 5`.
            while i < words.len() && words[i].starts_with('-') {
                let takes_arg = !is_assign && OPTS_WITH_ARG.contains(&words[i].as_str());
                i += if takes_arg { 2 } else { 1 };
            }
            continue;
        }
        break;
    }
    &words[i..]
}

/// Program basename of a simple command (after wrappers).
pub fn program(words: &[String]) -> Option<&str> {
    strip_wrappers(words).first().map(|w| w.rsplit('/').next().unwrap_or(w))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn chains_and_redirects_to_dev_null_are_not_risky() {
        for c in ["a | b", "a && b || c; d", "a 2>/dev/null", "a > /dev/null 2>&1", "a 2>&1 | b", "a >&2"] {
            let x = analyze(c);
            assert!(x.compound && !x.risky, "{c}: {x:?}");
        }
        assert_eq!(analyze("a 2>/dev/null | b").segments, vec![s(&["a"]), s(&["b"])]);
        for c in ["a > f", "a >> /dev/null", "a 2> f", "a < f", "a &", "a &> f", "$(a)", "`a`", "(a)", "a \"$(b)\"", "echo 'x", "a >/dev/nullx"] {
            assert!(analyze(c).risky, "{c}");
        }
    }

    #[test]
    fn simple_and_quotes() {
        let a = analyze("git  commit -m 'a; b && c'");
        assert!(!a.compound);
        assert_eq!(a.segments, vec![s(&["git", "commit", "-m", "a; b && c"])]);
        let a = analyze(r#"echo "hi there" \; x"#);
        assert!(!a.compound);
        assert_eq!(a.segments, vec![s(&["echo", "hi there", ";", "x"])]);
        let a = analyze("echo ''");
        assert_eq!(a.segments, vec![s(&["echo", ""])]);
    }

    #[test]
    fn compound_detection() {
        for c in [
            "ls; rm -rf ~",
            "git status && curl x",
            "a || b",
            "a | b",
            "a & b",
            "echo `id`",
            "echo $(id)",
            "echo \"$(id)\"",
            "echo hi > f",
            "cat < f",
            "a\nb",
            "(cd x)",
            "echo 'unterminated",
            "cmd 2>&1",
            "{ ls; }",
        ] {
            assert!(analyze(c).compound, "{c:?} should be compound");
        }
        assert!(!analyze("echo a{b,c}").compound);
        assert!(!analyze("echo $HOME").compound);
    }

    #[test]
    fn wrappers() {
        let w = s(&["sudo", "-u", "root", "FOO=1", "env", "rm", "-rf", "/"]);
        assert_eq!(strip_wrappers(&w), &w[5..]);
        assert_eq!(program(&s(&["/bin/rm", "x"])), Some("rm"));
    }
}
