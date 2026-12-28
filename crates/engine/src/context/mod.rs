//! Context management: token estimation, usage/cost accounting, tool-output
//! truncation, `AGENTS.md` loading and history compaction helpers.
//!
//! The actual model call used for summarization lives in the agent loop; this
//! module only contains pure (easily testable) functions.

use std::path::Path;

use prism_protocol::{Message, ModelInfo, Part, Role, ToolSpec, Usage};

pub mod breakdown;
pub mod compact;

/// Default context window when neither Models.dev nor config know the model.
pub const DEFAULT_CONTEXT_WINDOW: u64 = 128_000;

/// Rough token estimate for a piece of text: ~4 ASCII chars per token, ~1 token
/// per non-ASCII char (CJK is roughly one token per character).
pub fn estimate_text_tokens(text: &str) -> u64 {
    let mut ascii = 0u64;
    let mut other = 0u64;
    for c in text.chars() {
        if c.is_ascii() {
            ascii += 1;
        } else {
            other += 1;
        }
    }
    ascii.div_ceil(4) + other
}

/// Rough token estimate for a single message (includes a small per-message overhead).
pub fn estimate_message_tokens(m: &Message) -> u64 {
    let mut n = 4u64;
    for p in &m.parts {
        n += match p {
            Part::Text { text } => estimate_text_tokens(text),
            Part::Image { .. } => 1_000,
            Part::Reasoning { text, signature } => {
                estimate_text_tokens(text)
                    + signature
                        .as_ref()
                        .map(|s| (s.len() / 4) as u64)
                        .unwrap_or(0)
            }
            Part::ToolCall {
                name, arguments, ..
            } => 8 + estimate_text_tokens(name) + estimate_text_tokens(&arguments.to_string()),
            Part::ToolResult { content, .. } => 8 + estimate_text_tokens(content),
            // A copy of the parts above in the provider's own shape: not counted twice.
            Part::Native { .. } => 0,
        };
    }
    n
}

pub fn estimate_messages_tokens(msgs: &[Message]) -> u64 {
    msgs.iter().map(estimate_message_tokens).sum()
}

/// Estimate of a full request: system prompt + tools + messages.
pub fn estimate_request_tokens(system: Option<&str>, tools: &[ToolSpec], msgs: &[Message]) -> u64 {
    let sys = system.map(estimate_text_tokens).unwrap_or(0);
    let tools: u64 = tools.iter().map(estimate_tool_tokens).sum();
    sys + tools + estimate_messages_tokens(msgs)
}

/// Estimate of one tool's definition in a request.
pub fn estimate_tool_tokens(t: &ToolSpec) -> u64 {
    10 + estimate_text_tokens(&t.name)
        + estimate_text_tokens(&t.description)
        + estimate_text_tokens(&t.parameters.to_string())
}

/// Merge several `Usage` reports of one request. Adapters may report usage once
/// (cumulative), or split (input at start, output at end); a field-wise max
/// handles both.
pub fn merge_usage(acc: &mut Option<Usage>, u: &Usage) {
    let a = acc.get_or_insert_with(Usage::default);
    a.input_tokens = a.input_tokens.max(u.input_tokens);
    a.output_tokens = a.output_tokens.max(u.output_tokens);
    a.cached_input_tokens = a.cached_input_tokens.max(u.cached_input_tokens);
    a.reasoning_tokens = a.reasoning_tokens.max(u.reasoning_tokens);
    a.cache_write_tokens = a.cache_write_tokens.max(u.cache_write_tokens);
}

/// What one round of a request read, where the server searches while it answers
/// and reports the tokens of all its rounds together: each sends the whole
/// conversation again, so the total is about a multiple of `estimate`.
pub fn input_of_one_round(input: u64, estimate: u64) -> u64 {
    if estimate == 0 {
        return input;
    }
    let rounds = (input as f64 / estimate as f64).round().max(1.0);
    (input as f64 / rounds) as u64
}

/// Cost in USD of `usage` given per-million-token prices, if the input price is
/// known. `input_tokens` is the whole prompt: the part read from the prompt
/// cache and the part written to it are priced at their own rates (a cache
/// read is a small fraction of the input price, which in long agent runs is
/// most of the input), falling back to the input price where unknown.
pub fn cost_usd(usage: &Usage, info: Option<&ModelInfo>) -> Option<f64> {
    let info = info?;
    let pin = info.input_price_per_mtok?;
    let pout = info.output_price_per_mtok.unwrap_or(pin);
    let read = usage.cached_input_tokens.min(usage.input_tokens);
    let write = usage.cache_write_tokens.min(usage.input_tokens - read);
    let plain = usage.input_tokens - read - write;
    let m = |n: u64, p: f64| n as f64 * p / 1e6;
    Some(
        m(plain, pin)
            + m(read, info.cache_read_price_per_mtok.unwrap_or(pin))
            + m(write, info.cache_write_price_per_mtok.unwrap_or(pin))
            + m(usage.output_tokens, pout),
    )
}

/// Truncate tool output to at most `limit` bytes, keeping head and tail and
/// inserting a marker in the middle. Returns `(text, truncated)`.
pub fn truncate_output(s: &str, limit: usize) -> (String, bool) {
    if s.len() <= limit || limit == 0 {
        return (s.to_string(), false);
    }
    let marker_reserve = 80.min(limit / 2);
    let budget = limit.saturating_sub(marker_reserve);
    let head_len = budget * 6 / 10;
    let tail_len = budget - head_len;
    let head_end = floor_char_boundary(s, head_len);
    let tail_start = ceil_char_boundary(s, s.len() - tail_len);
    let omitted = tail_start - head_end;
    let omitted_lines = s[head_end..tail_start].matches('\n').count();
    let mut out = String::with_capacity(limit + 16);
    out.push_str(&s[..head_end]);
    out.push_str(&format!(
        "\n\n[... output truncated: {omitted} bytes, {omitted_lines} lines omitted ...]\n\n"
    ));
    out.push_str(&s[tail_start..]);
    (out, true)
}

fn floor_char_boundary(s: &str, mut i: usize) -> usize {
    if i >= s.len() {
        return s.len();
    }
    while !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_char_boundary(s: &str, mut i: usize) -> usize {
    if i >= s.len() {
        return s.len();
    }
    while !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

/// Maximum bytes of `AGENTS.md` included in the system prompt.
pub const AGENTS_MD_LIMIT: usize = 32 * 1024;

/// Read `AGENTS.md` from `cwd` (if present), truncated to [`AGENTS_MD_LIMIT`].
pub fn load_agents_md(cwd: &Path) -> Option<String> {
    for name in ["AGENTS.md", "agents.md"] {
        let p = cwd.join(name);
        if let Ok(s) = std::fs::read_to_string(&p) {
            let s = s.trim();
            if s.is_empty() {
                return None;
            }
            return Some(truncate_output(s, AGENTS_MD_LIMIT).0);
        }
    }
    None
}

/// A link to a note as a title says it: its words, else the note's name
/// (without its folder and the part of the note), else the part.
fn link_words(link: &str) -> &str {
    let (target, words) = link.split_once('|').unwrap_or((link, ""));
    let (note, part) = match target.split_once('#') {
        Some((n, p)) if !p.is_empty() => (n, p.trim_start_matches('^')),
        _ => (target, ""),
    };
    let name = note.rsplit('/').next().unwrap_or(note);
    let name = name.strip_suffix(".md").unwrap_or(name);
    [words, name, part].into_iter().map(str::trim).find(|w| !w.is_empty()).unwrap_or(link)
}

/// `line` with the words of its links to notes: a title has no brackets.
/// What isn't written like a link (`[[ -f x ]]`) stays.
pub fn plain_links(line: &str) -> String {
    let mut out = String::new();
    let mut rest = line;
    while let Some((before, after)) = rest.split_once("[[") {
        out.push_str(before);
        match after.split_once("]]") {
            Some((link, tail)) if !link.is_empty() && link.trim() == link && !link.contains(['[', ']']) => {
                out.push_str(link_words(link));
                rest = tail;
            }
            _ => {
                out.push_str("[[");
                rest = after;
            }
        }
    }
    out + rest
}

/// Title derived from the first user message: first non-empty line, at most 60 chars.
pub fn title_from_message(text: &str) -> String {
    // Skip code-fence markers so a message that opens with ```lang is titled
    // by its first real line instead, and attached files (the UI wraps them in
    // `<attachment name="…">…</attachment>`, see docs/BRIDGE.md): a message
    // that is only attachments is titled by the first file's name.
    let mut inside = false;
    let mut first_file: Option<String> = None;
    let mut line = "";
    for l in text.lines().map(str::trim) {
        if inside {
            inside = l != "</attachment>";
            continue;
        }
        if let Some(rest) = l.strip_prefix("<attachment ") {
            if first_file.is_none() {
                first_file = rest
                    .split_once("name=\"")
                    .and_then(|(_, r)| r.split_once('"'))
                    .map(|(n, _)| {
                        n.replace("&quot;", "\"")
                            .replace("&lt;", "<")
                            .replace("&gt;", ">")
                            .replace("&amp;", "&")
                    });
            }
            inside = !l.ends_with("/>");
            continue;
        }
        if !l.is_empty() && !l.starts_with("```") {
            line = l;
            break;
        }
    }
    let owned;
    if line.is_empty() {
        if let Some(f) = first_file {
            owned = f;
            line = &owned;
        }
    }
    let line = plain_links(line);
    let mut title: String = line.chars().take(60).collect();
    if line.chars().count() > 60 {
        title = title.trim_end().to_string();
        title.push('…');
    }
    if title.is_empty() {
        "New thread".into()
    } else {
        title
    }
}

/// Whether `m` is a real user message (as opposed to tool results).
pub fn is_user(m: &Message) -> bool {
    m.role == Role::User
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimate_basic() {
        assert_eq!(estimate_text_tokens(""), 0);
        assert_eq!(estimate_text_tokens("abcd"), 1);
        assert_eq!(estimate_text_tokens("abcde"), 2);
        assert_eq!(estimate_text_tokens("中文"), 2);
    }

    #[test]
    fn truncate_keeps_head_and_tail() {
        let s: String = (0..1000).map(|i| format!("line {i}\n")).collect();
        let (t, tr) = truncate_output(&s, 500);
        assert!(tr);
        assert!(t.len() <= 600, "len {}", t.len());
        assert!(t.starts_with("line 0\n"));
        assert!(t.trim_end().ends_with("line 999"));
        assert!(t.contains("output truncated"));
        let (t2, tr2) = truncate_output("short", 500);
        assert_eq!((t2.as_str(), tr2), ("short", false));
    }

    #[test]
    fn truncate_utf8_safe() {
        let s = "中".repeat(1000);
        let (t, tr) = truncate_output(&s, 301);
        assert!(tr);
        assert!(t.contains("truncated"));
    }

    #[test]
    fn title_skips_attachments() {
        let msg = "<attachment name=\"a &amp; b.pdf\" type=\"pdf\" pages=\"2\">\nsecret body\n</attachment>";
        assert_eq!(title_from_message(msg), "a & b.pdf");
        let msg =
            "summarise this\n\n<attachment name=\"x.md\" type=\"text\">\n# head\n</attachment>";
        assert_eq!(title_from_message(msg), "summarise this");
        assert_eq!(
            title_from_message("<attachment name=\"shot.png\" type=\"image\" />"),
            "shot.png"
        );
    }

    #[test]
    fn title() {
        assert_eq!(title_from_message("\n  fix the bug\nmore"), "fix the bug");
        assert_eq!(title_from_message("[[Costs]] and [[Shop/Menu|the menu]]: enough?"), "Costs and the menu: enough?");
        assert_eq!(title_from_message("[[Shop/Menu.md]], [[Menu#Drinks]], [[#Drinks]], [[C#]], [[Menu|]]"), "Menu, Menu, Drinks, C#, Menu");
        assert_eq!(title_from_message("why does [[ -f x ]] fail, and [[this"), "why does [[ -f x ]] fail, and [[this");
        let long = "x".repeat(100);
        assert_eq!(title_from_message(&long).chars().count(), 61);
    }

    #[test]
    fn usage_merge_and_cost() {
        let mut acc = None;
        merge_usage(
            &mut acc,
            &Usage {
                input_tokens: 100,
                ..Default::default()
            },
        );
        merge_usage(
            &mut acc,
            &Usage {
                output_tokens: 20,
                ..Default::default()
            },
        );
        let u = acc.unwrap();
        assert_eq!((u.input_tokens, u.output_tokens), (100, 20));
        let info = ModelInfo {
            input_price_per_mtok: Some(1.0),
            output_price_per_mtok: Some(2.0),
            ..Default::default()
        };
        let c = cost_usd(&u, Some(&info)).unwrap();
        assert!((c - (100.0 + 40.0) / 1e6).abs() < 1e-12);
        assert!(cost_usd(&u, None).is_none());
    }

    #[test]
    fn cache_reads_and_writes_have_their_own_price() {
        // Opus 5.5 rates; a long agent step: almost all of the prompt from the cache.
        let info = ModelInfo {
            input_price_per_mtok: Some(4.0),
            output_price_per_mtok: Some(20.0),
            cache_read_price_per_mtok: Some(0.2),
            cache_write_price_per_mtok: Some(5.0),
            ..Default::default()
        };
        let u = Usage { input_tokens: 1_000_000, cached_input_tokens: 900_000, cache_write_tokens: 50_000, output_tokens: 10_000, ..Default::default() };
        let c = cost_usd(&u, Some(&info)).unwrap();
        // 50k plain × 4 + 900k × 0.2 + 50k × 5 + 10k × 20 = 0.2 + 0.18 + 0.25 + 0.2
        assert!((c - 0.83).abs() < 1e-9, "{c}");
        // No cache prices known: everything at the input price (as before).
        let plain = ModelInfo { input_price_per_mtok: Some(4.0), output_price_per_mtok: Some(20.0), ..Default::default() };
        assert!((cost_usd(&u, Some(&plain)).unwrap() - 4.2).abs() < 1e-9);
    }
}
