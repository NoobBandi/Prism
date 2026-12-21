//! `apply_patch`: edit files with a patch.
//!
//! Accepted input formats (auto-detected):
//! 1. Codex-style envelope (preferred):
//!    ```text
//!    *** Begin Patch
//!    *** Add File: path/new.txt
//!    +line
//!    *** Update File: path/old.txt
//!    *** Move to: path/renamed.txt      (optional)
//!    @@ optional context line (e.g. a function signature)
//!     context
//!    -removed
//!    +added
//!    *** Delete File: path/gone.txt
//!    *** End Patch
//!    ```
//! 2. Aider-style SEARCH/REPLACE blocks, each preceded by a filename line.
//! 3. Plain unified diffs (`--- a/x` / `+++ b/x` / `@@ -1,2 +1,2 @@`).
//!
//! Matching of context/removed lines is tolerant: exact, then ignoring trailing
//! whitespace, then ignoring surrounding whitespace, then also normalizing
//! typographic punctuation. All hunks are validated in memory before anything
//! is written; if a write fails midway, already-written files are rolled back.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use async_trait::async_trait;
use prism_protocol::ApprovalKind;
use serde::Deserialize;
use serde_json::json;

use super::util::{canonical_root, display_rel, file_change, looks_binary, parse_args, resolve_in_workspace, unified_diff};
use super::{Tool, ToolContext, ToolError, ToolOutput};

pub struct ApplyPatch;

#[derive(Deserialize)]
struct Args {
    #[serde(default)]
    patch: Option<String>,
    #[serde(default)]
    input: Option<String>,
}

impl Args {
    fn text(self) -> Result<String, ToolError> {
        self.patch
            .or(self.input)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| ToolError::InvalidArgs("missing `patch`".into()))
    }
}

// ---------------------------------------------------------------------------
// Parsed representation
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct Chunk {
    /// Text after `@@` used to locate the hunk (e.g. a function signature).
    pub context: Option<String>,
    /// Lines that must currently exist (context + removed).
    pub old: Vec<String>,
    /// Replacement lines (context + added).
    pub new: Vec<String>,
    /// Hunk is anchored at the end of the file (`*** End of File`).
    pub eof: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum FileOp {
    Add { path: String, content: String },
    Delete { path: String },
    Update { path: String, move_to: Option<String>, chunks: Vec<Chunk> },
    SearchReplace { path: String, search: String, replace: String },
}

/// Parse patch text in any supported format.
pub fn parse_patch(text: &str) -> Result<Vec<FileOp>, String> {
    let text = text.replace("\r\n", "\n");
    if text.lines().any(|l| l.trim() == "*** Begin Patch") {
        parse_codex(&text)
    } else if text.lines().any(is_search_marker) {
        parse_search_replace(&text)
    } else if text.lines().any(|l| l.starts_with("+++ ")) && text.lines().any(|l| l.starts_with("--- ")) {
        parse_unified(&text)
    } else if text.lines().any(is_file_header) {
        // The envelope left out (models do): the file sections are enough.
        parse_codex(&format!("*** Begin Patch\n{text}\n*** End Patch"))
    } else {
        Err(format!("unrecognized patch format. {FORMAT_EXAMPLE}"))
    }
}

/// A short example of the expected format, for errors about the format.
const FORMAT_EXAMPLE: &str = "Send it like this (context lines start with a space, removed lines with '-', added lines with '+'):\n\
*** Begin Patch\n\
*** Update File: path/to/file\n\
@@\n\
\x20an unchanged line before the change\n\
-the old line\n\
+the new line\n\
*** End Patch\n\
(or SEARCH/REPLACE blocks: the file path on its own line, then <<<<<<< SEARCH, the exact old lines, =======, the new lines, >>>>>>> REPLACE)";

/// `*** Update File: x` / `*** Add File: x` / `*** Delete File: x`.
fn is_file_header(l: &str) -> bool {
    ["*** Update File:", "*** Add File:", "*** Delete File:"].iter().any(|p| l.trim_start().starts_with(p))
}

fn header_value<'a>(line: &'a str, prefix: &str) -> Option<&'a str> {
    line.trim_end().strip_prefix(prefix).map(|s| s.trim())
}

fn parse_codex(text: &str) -> Result<Vec<FileOp>, String> {
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.iter().position(|l| l.trim() == "*** Begin Patch").ok_or("missing '*** Begin Patch'")?;
    let end = lines[start + 1..]
        .iter()
        .position(|l| l.trim() == "*** End Patch")
        .map(|i| start + 1 + i)
        .unwrap_or(lines.len());
    let body = &lines[start + 1..end];

    let mut ops = Vec::new();
    let mut i = 0;
    while i < body.len() {
        let line = body[i];
        if let Some(p) = header_value(line, "*** Add File:") {
            i += 1;
            let mut content = String::new();
            while i < body.len() && !body[i].starts_with("*** ") {
                let l = body[i];
                content.push_str(l.strip_prefix('+').unwrap_or(l));
                content.push('\n');
                i += 1;
            }
            ops.push(FileOp::Add { path: p.to_string(), content });
        } else if let Some(p) = header_value(line, "*** Delete File:") {
            ops.push(FileOp::Delete { path: p.to_string() });
            i += 1;
        } else if let Some(p) = header_value(line, "*** Update File:") {
            i += 1;
            let mut move_to = None;
            if i < body.len() {
                if let Some(q) = header_value(body[i], "*** Move to:") {
                    move_to = Some(q.to_string());
                    i += 1;
                }
            }
            let mut chunks: Vec<Chunk> = Vec::new();
            let mut cur: Option<Chunk> = None;
            while i < body.len() {
                let l = body[i];
                if l.trim_end() == "*** End of File" {
                    if let Some(c) = cur.as_mut() {
                        c.eof = true;
                    }
                    i += 1;
                    continue;
                }
                if l.starts_with("*** ") {
                    break;
                }
                if let Some(rest) = l.strip_prefix("@@") {
                    if let Some(c) = cur.take() {
                        chunks.push(c);
                    }
                    let ctx = rest.trim();
                    // `@@ -1,3 +1,4 @@` style headers carry no usable context.
                    let ctx = if ctx.is_empty() || is_unified_range(ctx) { None } else { Some(ctx.to_string()) };
                    cur = Some(Chunk { context: ctx, old: vec![], new: vec![], eof: false });
                    i += 1;
                    continue;
                }
                let c = cur.get_or_insert_with(|| Chunk { context: None, old: vec![], new: vec![], eof: false });
                push_hunk_line(c, l);
                i += 1;
            }
            if let Some(c) = cur.take() {
                chunks.push(c);
            }
            chunks.retain(|c| !(c.old.is_empty() && c.new.is_empty()));
            if chunks.is_empty() && move_to.is_none() {
                return Err(format!("'*** Update File: {p}' has no hunks"));
            }
            ops.push(FileOp::Update { path: p.to_string(), move_to, chunks });
        } else if line.trim().is_empty() {
            i += 1;
        } else {
            return Err(format!(
                "unexpected line in patch: {line:?}; expected '*** Add File:', '*** Update File:' or '*** Delete File:'"
            ));
        }
    }
    if ops.is_empty() {
        return Err("patch contains no file operations".into());
    }
    Ok(ops)
}

fn push_hunk_line(c: &mut Chunk, l: &str) {
    if let Some(r) = l.strip_prefix('+') {
        c.new.push(r.to_string());
    } else if let Some(r) = l.strip_prefix('-') {
        c.old.push(r.to_string());
    } else if l == "\\ No newline at end of file" {
        // ignore
    } else {
        // ' ' context line; tolerate a missing leading space.
        let r = l.strip_prefix(' ').unwrap_or(l);
        c.old.push(r.to_string());
        c.new.push(r.to_string());
    }
}

fn is_unified_range(s: &str) -> bool {
    let s = s.trim_end_matches("@@").trim();
    let mut parts = s.split_whitespace();
    matches!((parts.next(), parts.next()), (Some(a), Some(b)) if a.starts_with('-') && b.starts_with('+')
        && a[1..].chars().all(|c| c.is_ascii_digit() || c == ',')
        && b[1..].chars().all(|c| c.is_ascii_digit() || c == ','))
}

fn is_search_marker(l: &str) -> bool {
    let t = l.trim();
    t.starts_with("<<<<<") && t.trim_start_matches('<').trim() == "SEARCH"
}
fn is_divider(l: &str) -> bool {
    let t = l.trim();
    t.len() >= 5 && t.chars().all(|c| c == '=')
}
fn is_replace_marker(l: &str) -> bool {
    let t = l.trim();
    t.starts_with(">>>>>") && t.trim_start_matches('>').trim() == "REPLACE"
}

fn clean_filename(l: &str) -> String {
    let t = l.trim().trim_end_matches(':');
    let t = t.trim_matches(|c| c == '`' || c == '*' || c == '"' || c == '\'');
    let t = t.trim_start_matches('#').trim();
    t.to_string()
}

fn parse_search_replace(text: &str) -> Result<Vec<FileOp>, String> {
    let lines: Vec<&str> = text.lines().collect();
    let mut ops = Vec::new();
    let mut last_file: Option<String> = None;
    let mut i = 0;
    while i < lines.len() {
        if !is_search_marker(lines[i]) {
            i += 1;
            continue;
        }
        // Filename: closest preceding non-empty, non-fence line.
        let mut file = None;
        let mut j = i;
        while j > 0 {
            j -= 1;
            let t = lines[j].trim();
            if t.is_empty() || t.starts_with("```") {
                continue;
            }
            if is_replace_marker(t) {
                break;
            }
            file = Some(clean_filename(t));
            break;
        }
        let file = file
            .filter(|f| !f.is_empty())
            .or_else(|| last_file.clone())
            .ok_or("SEARCH block without a preceding filename line")?;
        i += 1;
        let mut search = Vec::new();
        while i < lines.len() && !is_divider(lines[i]) {
            search.push(lines[i]);
            i += 1;
        }
        if i >= lines.len() {
            return Err(format!("SEARCH block for {file} is missing '======='"));
        }
        i += 1;
        let mut replace = Vec::new();
        while i < lines.len() && !is_replace_marker(lines[i]) {
            replace.push(lines[i]);
            i += 1;
        }
        if i >= lines.len() {
            return Err(format!("SEARCH block for {file} is missing '>>>>>>> REPLACE'"));
        }
        i += 1;
        let join = |v: &[&str]| if v.is_empty() { String::new() } else { format!("{}\n", v.join("\n")) };
        ops.push(FileOp::SearchReplace { path: file.clone(), search: join(&search), replace: join(&replace) });
        last_file = Some(file);
    }
    if ops.is_empty() {
        return Err("no SEARCH/REPLACE blocks found".into());
    }
    Ok(ops)
}

fn strip_diff_path(p: &str) -> Option<String> {
    let p = p.split('\t').next().unwrap_or(p).trim();
    if p == "/dev/null" {
        return None;
    }
    let p = p.strip_prefix("a/").or_else(|| p.strip_prefix("b/")).unwrap_or(p);
    Some(p.to_string())
}

fn parse_unified(text: &str) -> Result<Vec<FileOp>, String> {
    let lines: Vec<&str> = text.lines().collect();
    let mut ops = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        if !(lines[i].starts_with("--- ") && i + 1 < lines.len() && lines[i + 1].starts_with("+++ ")) {
            i += 1;
            continue;
        }
        let old = strip_diff_path(&lines[i][4..]);
        let new = strip_diff_path(&lines[i + 1][4..]);
        i += 2;
        let mut chunks = Vec::new();
        let mut cur: Option<Chunk> = None;
        while i < lines.len() {
            let l = lines[i];
            if l.starts_with("--- ") && i + 1 < lines.len() && lines[i + 1].starts_with("+++ ") {
                break;
            }
            if l.starts_with("diff --git") || l.starts_with("index ") {
                i += 1;
                continue;
            }
            if l.starts_with("@@") {
                if let Some(c) = cur.take() {
                    chunks.push(c);
                }
                cur = Some(Chunk { context: None, old: vec![], new: vec![], eof: false });
            } else if let Some(c) = cur.as_mut() {
                push_hunk_line(c, l);
            }
            i += 1;
        }
        if let Some(c) = cur.take() {
            chunks.push(c);
        }
        match (old, new) {
            (None, Some(n)) => {
                let content: String = chunks.iter().flat_map(|c| c.new.iter()).map(|l| format!("{l}\n")).collect();
                ops.push(FileOp::Add { path: n, content });
            }
            (Some(o), None) => ops.push(FileOp::Delete { path: o }),
            (Some(o), Some(n)) => {
                let move_to = if o != n { Some(n) } else { None };
                ops.push(FileOp::Update { path: o, move_to, chunks });
            }
            (None, None) => return Err("diff header with /dev/null on both sides".into()),
        }
    }
    if ops.is_empty() {
        return Err("no file diffs found".into());
    }
    Ok(ops)
}

// ---------------------------------------------------------------------------
// Applying to text
// ---------------------------------------------------------------------------

fn normalize_punct(s: &str) -> String {
    s.trim()
        .chars()
        .map(|c| match c {
            '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' => '\'',
            '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' => '"',
            '\u{2010}' | '\u{2011}' | '\u{2012}' | '\u{2013}' | '\u{2014}' | '\u{2015}' | '\u{2212}' => '-',
            '\u{00A0}' | '\u{2002}' | '\u{2003}' | '\u{2009}' | '\u{202F}' => ' ',
            c => c,
        })
        .collect()
}

/// Find `pat` as a contiguous run in `lines` at or after `from`, trying
/// progressively more tolerant comparisons. With `eof`, matches at the end of
/// the file are preferred.
fn seek_sequence(lines: &[String], pat: &[String], from: usize, eof: bool) -> Option<usize> {
    if pat.is_empty() {
        return Some(from.min(lines.len()));
    }
    if pat.len() > lines.len() {
        return None;
    }
    type Cmp = fn(&str, &str) -> bool;
    let passes: [Cmp; 4] = [
        |a, b| a == b,
        |a, b| a.trim_end() == b.trim_end(),
        |a, b| a.trim() == b.trim(),
        |a, b| normalize_punct(a) == normalize_punct(b),
    ];
    let last_start = lines.len() - pat.len();
    for cmp in passes {
        if eof && last_start >= from && pat.iter().zip(&lines[last_start..]).all(|(p, l)| cmp(l, p)) {
            return Some(last_start);
        }
        for start in from..=last_start {
            if pat.iter().zip(&lines[start..]).all(|(p, l)| cmp(l, p)) {
                return Some(start);
            }
        }
    }
    None
}

struct TextFile {
    lines: Vec<String>,
    eol: &'static str,
    trailing_newline: bool,
}

impl TextFile {
    fn parse(content: &str) -> Self {
        let eol = if content.contains("\r\n") { "\r\n" } else { "\n" };
        let lines = content.lines().map(|l| l.to_string()).collect();
        Self { lines, eol, trailing_newline: content.is_empty() || content.ends_with('\n') }
    }
    fn render(&self) -> String {
        if self.lines.is_empty() {
            return String::new();
        }
        let mut s = self.lines.join(self.eol);
        if self.trailing_newline {
            s.push_str(self.eol);
        }
        s
    }
}

fn preview(lines: &[String]) -> String {
    let mut s: String = lines.iter().take(8).map(|l| format!("  {l}\n")).collect();
    if lines.len() > 8 {
        s.push_str(&format!("  ... ({} more lines)\n", lines.len() - 8));
    }
    s
}

/// One step of matching a hunk to the file with blank lines not counted.
#[derive(Debug, Clone, Copy)]
enum Step {
    /// Hunk line `0` is file line `1`.
    Both(usize, usize),
    /// A blank hunk line the file doesn't have there.
    HunkOnly(usize),
    /// A blank file line the hunk doesn't have.
    FileOnly(usize),
}

/// Match `pat` at `start` with blank lines on either side not counted (the
/// other lines compared without surrounding whitespace). The steps and the
/// end of the matched region.
fn align_ignoring_blanks(lines: &[String], pat: &[String], start: usize) -> Option<(Vec<Step>, usize)> {
    let blank = |s: &str| s.trim().is_empty();
    let mut steps = Vec::new();
    let mut j = start;
    for (i, p) in pat.iter().enumerate() {
        if blank(p) {
            if j < lines.len() && blank(&lines[j]) {
                steps.push(Step::Both(i, j));
                j += 1;
            } else {
                steps.push(Step::HunkOnly(i));
            }
            continue;
        }
        // Blank file lines between matched lines (not before the first).
        while j < lines.len() && blank(&lines[j]) && steps.iter().any(|s| matches!(s, Step::Both(..))) {
            steps.push(Step::FileOnly(j));
            j += 1;
        }
        if j < lines.len() && lines[j].trim() == p.trim() {
            steps.push(Step::Both(i, j));
            j += 1;
        } else {
            return None;
        }
    }
    Some((steps, j))
}

/// Apply a hunk whose lines are in the file with blank lines added or
/// missing in between, if they are in exactly one place. The region
/// replaced (start, length) and its new lines: the file's own lines where
/// the hunk keeps them, its blank lines kept, the hunk's additions in place.
fn apply_ignoring_blank_lines(lines: &[String], old: &[String], new: &[String]) -> Option<(usize, usize, Vec<String>)> {
    if old.iter().filter(|l| !l.trim().is_empty()).count() < 2 {
        return None;
    }
    let mut found = (0..lines.len()).filter(|&s| !lines[s].trim().is_empty()).filter_map(|s| align_ignoring_blanks(lines, old, s).map(|a| (s, a)));
    let (start, (steps, end)) = found.next()?;
    if found.next().is_some() {
        return None; // more than one place: don't guess
    }
    // What the hunk does to its own lines: which it keeps, what it adds
    // right after each (`after[i]`: after hunk line i-1), and what replaces
    // a removed line where it was (`instead[i]`).
    let mut kept = vec![false; old.len()];
    let mut after: Vec<Vec<String>> = vec![Vec::new(); old.len() + 1];
    let mut instead: Vec<Vec<String>> = vec![Vec::new(); old.len()];
    for op in similar::capture_diff_slices(similar::Algorithm::Myers, old, new) {
        match op {
            similar::DiffOp::Equal { old_index, len, .. } => kept[old_index..old_index + len].iter_mut().for_each(|k| *k = true),
            similar::DiffOp::Delete { .. } => {}
            similar::DiffOp::Insert { old_index, new_index, new_len } => after[old_index].extend_from_slice(&new[new_index..new_index + new_len]),
            similar::DiffOp::Replace { old_index, new_index, new_len, .. } => {
                instead[old_index].extend_from_slice(&new[new_index..new_index + new_len])
            }
        }
    }
    let mut out = std::mem::take(&mut after[0]);
    for step in steps {
        match step {
            Step::Both(i, _) | Step::HunkOnly(i) => {
                out.append(&mut instead[i]);
                if let (Step::Both(_, j), true) = (step, kept[i]) {
                    out.push(lines[j].clone());
                }
                out.append(&mut after[i + 1]);
            }
            Step::FileOnly(j) => out.push(lines[j].clone()),
        }
    }
    Some((start, end - start, out))
}

/// For a hunk that doesn't match: the part of the file that comes closest,
/// with line numbers, and the first line that differs — so the next try can
/// copy the real lines without reading the file again.
fn mismatch_hint(lines: &[String], pat: &[String]) -> String {
    const MAX_SHOWN: usize = 16;
    let clip = |s: &str| match s.char_indices().nth(200) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    };
    let same = |a: &str, b: &str| !b.trim().is_empty() && a.trim() == b.trim();
    if lines.is_empty() {
        return "The file is empty.\n".into();
    }
    // Where the most hunk lines line up with the file.
    let score = |start: usize| pat.iter().enumerate().filter(|(i, p)| lines.get(start + i).is_some_and(|l| same(l, p))).count();
    let (mut best, mut best_score) = (0usize, 0usize);
    for start in 0..lines.len() {
        let s = score(start);
        if s > best_score {
            (best, best_score) = (start, s);
        }
    }
    if best_score == 0 {
        return format!(
            "None of these lines are in the file ({} lines); it may have changed. Read it again before patching.\n",
            lines.len()
        );
    }
    let from = best.saturating_sub(2);
    let to = (best + pat.len() + 2).min(lines.len()).min(from + MAX_SHOWN);
    let width = to.to_string().len().max(4);
    let mut out = format!("The closest part of the file is lines {}-{}:\n", from + 1, to);
    for (k, l) in lines[from..to].iter().enumerate() {
        out.push_str(&format!("{:>width$}\t{}\n", from + k + 1, clip(l)));
    }
    if let Some((i, p)) = pat.iter().enumerate().find(|(i, p)| lines.get(best + i).is_none_or(|l| l.trim() != p.trim())) {
        match lines.get(best + i) {
            Some(l) => out.push_str(&format!(
                "First difference: hunk line {} is `{}` but line {} of the file is `{}`.\n",
                i + 1,
                clip(p.trim()),
                best + i + 1,
                clip(l.trim())
            )),
            None => out.push_str(&format!("First difference: hunk line {} is `{}` but the file ends at line {}.\n", i + 1, clip(p.trim()), lines.len())),
        }
    }
    out
}

/// Apply Codex-style chunks to `content`.
pub fn apply_chunks(content: &str, chunks: &[Chunk], rel: &str) -> Result<String, String> {
    let mut f = TextFile::parse(content);
    let mut replacements: Vec<(usize, usize, Vec<String>)> = Vec::new();
    let mut cursor = 0usize;
    for (n, chunk) in chunks.iter().enumerate() {
        if let Some(ctx) = &chunk.context {
            let pat = [ctx.clone()];
            let idx = seek_sequence(&f.lines, &pat, cursor, false)
                .or_else(|| seek_sequence(&f.lines, &pat, 0, false))
                .ok_or_else(|| format!("{rel}: hunk {}: context line not found: {ctx:?}", n + 1))?;
            // If the context line is itself the first old line, don't skip it.
            let ctx_is_old = chunk.old.first().map(|o| o.trim() == ctx.trim()).unwrap_or(false);
            cursor = if ctx_is_old { idx } else { idx + 1 };
        }
        if chunk.old.is_empty() {
            let at = if chunk.context.is_some() && !chunk.eof { cursor } else { f.lines.len() };
            replacements.push((at, 0, chunk.new.clone()));
            continue;
        }
        let mut old = chunk.old.clone();
        let mut new = chunk.new.clone();
        let mut found = seek_sequence(&f.lines, &old, cursor, chunk.eof)
            .or_else(|| seek_sequence(&f.lines, &old, 0, chunk.eof));
        if found.is_none() && old.last().is_some_and(|l| l.trim().is_empty()) {
            // Trailing blank context line that doesn't exist (common at EOF).
            old.pop();
            if new.last().is_some_and(|l| l.trim().is_empty()) {
                new.pop();
            }
            found = seek_sequence(&f.lines, &old, cursor, chunk.eof).or_else(|| seek_sequence(&f.lines, &old, 0, chunk.eof));
        }
        if found.is_none() {
            // The same lines with blank lines added or missing in between
            // (a Go import block, a blank line between functions): only
            // when that fits in exactly one place.
            if let Some((idx, len, lines)) = apply_ignoring_blank_lines(&f.lines, &chunk.old, &chunk.new) {
                replacements.push((idx, len, lines));
                cursor = idx + len;
                continue;
            }
        }
        let idx = found.ok_or_else(|| {
            format!(
                "{rel}: hunk {} does not match the file. The hunk expects these lines (context and '-' lines):\n{}{}\
                 Copy the lines exactly as the file has them and send the patch again.",
                n + 1,
                preview(&chunk.old),
                mismatch_hint(&f.lines, &chunk.old)
            )
        })?;
        replacements.push((idx, old.len(), new));
        cursor = idx + old.len();
    }
    replacements.sort_by_key(|r| r.0);
    for w in replacements.windows(2) {
        if w[0].0 + w[0].1 > w[1].0 {
            return Err(format!("{rel}: overlapping hunks"));
        }
    }
    for (idx, len, new) in replacements.into_iter().rev() {
        f.lines.splice(idx..idx + len, new);
    }
    if content.is_empty() {
        f.trailing_newline = true;
    }
    Ok(f.render())
}

/// Apply one SEARCH/REPLACE block to `content`.
pub fn apply_search_replace(content: &str, search: &str, replace: &str, rel: &str) -> Result<String, String> {
    if search.trim().is_empty() {
        // Empty SEARCH: create (or append to) the file.
        let mut s = content.to_string();
        if !s.is_empty() && !s.ends_with('\n') {
            s.push('\n');
        }
        s.push_str(replace);
        return Ok(s);
    }
    if let Some(pos) = content.find(search) {
        let mut s = String::with_capacity(content.len() + replace.len());
        s.push_str(&content[..pos]);
        s.push_str(replace);
        s.push_str(&content[pos + search.len()..]);
        return Ok(s);
    }
    // Tolerant line-based match.
    let mut f = TextFile::parse(content);
    let pat: Vec<String> = search.lines().map(|l| l.to_string()).collect();
    let idx = seek_sequence(&f.lines, &pat, 0, false).ok_or_else(|| {
        format!(
            "{rel}: SEARCH block not found. It must match existing lines exactly:\n{}{}\
             Copy the lines exactly as the file has them and send the patch again.",
            preview(&pat),
            mismatch_hint(&f.lines, &pat)
        )
    })?;
    let new: Vec<String> = replace.lines().map(|l| l.to_string()).collect();
    f.lines.splice(idx..idx + pat.len(), new);
    Ok(f.render())
}

// ---------------------------------------------------------------------------
// Planning against the filesystem
// ---------------------------------------------------------------------------

/// One file affected by a patch.
#[derive(Debug, Clone)]
pub struct PlannedChange {
    pub abs: PathBuf,
    pub rel: String,
    /// `None`: file did not exist before.
    pub old: Option<String>,
    /// `None`: file is deleted.
    pub new: Option<String>,
}

impl PlannedChange {
    pub fn letter(&self) -> char {
        match (&self.old, &self.new) {
            (None, _) => 'A',
            (_, None) => 'D',
            _ => 'M',
        }
    }
}

/// Validate a patch against the workspace and compute the resulting contents
/// of every touched file, without writing anything.
pub fn plan_patch(cwd: &Path, text: &str) -> Result<Vec<PlannedChange>, ToolError> {
    let ops = parse_patch(text).map_err(ToolError::InvalidArgs)?;
    let root = canonical_root(cwd)?;

    // Virtual filesystem overlay: abs path -> current content (None = absent).
    let mut state: HashMap<PathBuf, Option<String>> = HashMap::new();
    let mut original: HashMap<PathBuf, Option<String>> = HashMap::new();
    let mut order: Vec<PathBuf> = Vec::new();

    let mut load = |abs: &Path,
                    state: &mut HashMap<PathBuf, Option<String>>,
                    order: &mut Vec<PathBuf>|
     -> Result<Option<String>, ToolError> {
        if let Some(v) = state.get(abs) {
            return Ok(v.clone());
        }
        let rel = display_rel(&root, abs);
        let v = match std::fs::read(abs) {
            Ok(b) => {
                if looks_binary(&b) {
                    return Err(ToolError::Failed(format!("{rel} is a binary file; cannot patch it")));
                }
                Some(String::from_utf8(b).map_err(|_| ToolError::Failed(format!("{rel} is not valid UTF-8")))?)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) if abs.is_dir() => return Err(ToolError::Failed(format!("{rel} is a directory: {e}"))),
            Err(e) => return Err(ToolError::Failed(format!("read {rel}: {e}"))),
        };
        original.insert(abs.to_path_buf(), v.clone());
        state.insert(abs.to_path_buf(), v.clone());
        order.push(abs.to_path_buf());
        Ok(v)
    };

    for op in &ops {
        match op {
            FileOp::Add { path, content } => {
                let abs = resolve_in_workspace(cwd, path)?;
                load(&abs, &mut state, &mut order)?;
                state.insert(abs, Some(content.clone()));
            }
            FileOp::Delete { path } => {
                let abs = resolve_in_workspace(cwd, path)?;
                if load(&abs, &mut state, &mut order)?.is_none() {
                    return Err(ToolError::Failed(format!("cannot delete {path}: file does not exist")));
                }
                state.insert(abs, None);
            }
            FileOp::Update { path, move_to, chunks } => {
                let abs = resolve_in_workspace(cwd, path)?;
                let rel = display_rel(&root, &abs);
                let cur = load(&abs, &mut state, &mut order)?
                    .ok_or_else(|| ToolError::Failed(format!("cannot update {rel}: file does not exist (use '*** Add File:')")))?;
                let new = apply_chunks(&cur, chunks, &rel).map_err(ToolError::Failed)?;
                if let Some(dest) = move_to {
                    let dabs = resolve_in_workspace(cwd, dest)?;
                    load(&dabs, &mut state, &mut order)?;
                    state.insert(abs, None);
                    state.insert(dabs, Some(new));
                } else {
                    state.insert(abs, Some(new));
                }
            }
            FileOp::SearchReplace { path, search, replace } => {
                let abs = resolve_in_workspace(cwd, path)?;
                let rel = display_rel(&root, &abs);
                let cur = load(&abs, &mut state, &mut order)?;
                let cur = match cur {
                    Some(c) => c,
                    None if search.trim().is_empty() => String::new(),
                    None => return Err(ToolError::Failed(format!("{rel} does not exist (use an empty SEARCH section to create it)"))),
                };
                let new = apply_search_replace(&cur, search, replace, &rel).map_err(ToolError::Failed)?;
                state.insert(abs, Some(new));
            }
        }
    }

    let changes: Vec<PlannedChange> = order
        .into_iter()
        .filter_map(|abs| {
            let old = original.remove(&abs).flatten();
            let new = state.remove(&abs).flatten();
            if old == new {
                return None;
            }
            let rel = display_rel(&root, &abs);
            Some(PlannedChange { abs, rel, old, new })
        })
        .collect();
    if changes.is_empty() {
        return Err(ToolError::Failed("patch results in no changes".into()));
    }
    Ok(changes)
}

/// Write planned changes to disk; on failure roll back what was written.
pub fn write_changes(changes: &[PlannedChange]) -> Result<(), ToolError> {
    let mut done: Vec<&PlannedChange> = Vec::new();
    for c in changes {
        let res = match &c.new {
            Some(content) => c
                .abs
                .parent()
                .map(std::fs::create_dir_all)
                .transpose()
                .and_then(|_| std::fs::write(&c.abs, content)),
            None => std::fs::remove_file(&c.abs),
        };
        if let Err(e) = res {
            for d in done.iter().rev() {
                let _ = match &d.old {
                    Some(o) => std::fs::write(&d.abs, o),
                    None => std::fs::remove_file(&d.abs),
                };
            }
            return Err(ToolError::Failed(format!("writing {} failed ({e}); no changes were kept", c.rel)));
        }
        done.push(c);
    }
    Ok(())
}

#[async_trait]
impl Tool for ApplyPatch {
    fn name(&self) -> &str {
        "apply_patch"
    }
    fn description(&self) -> &str {
        "Edit, create, rename or delete files by applying a patch. Use this format:\n\
         *** Begin Patch\n\
         *** Update File: src/app.py\n\
         @@ def greet():\n\
         \x20    name = get_name()\n\
         -    print(\"Hi\", name)\n\
         +    print(\"Hello\", name)\n\
         *** Add File: docs/new.md\n\
         +# New file\n\
         +every line starts with +\n\
         *** Delete File: old.txt\n\
         *** End Patch\n\
         Rules: in Update hunks, lines starting with ' ' (space) are unchanged context, '-' lines are removed, \
         '+' lines are added. Include about 3 lines of context around each change, copied exactly from the \
         current file. `@@` may be followed by a line (e.g. a function or class header) that appears before the \
         hunk, to locate it. Several hunks and several files may be in one patch. To rename a file put \
         `*** Move to: new/path` right after its Update line. Paths are relative to the workspace root. \
         Alternatively, SEARCH/REPLACE blocks are accepted: a line with the file path, then \
         `<<<<<<< SEARCH`, the exact existing lines, `=======`, the new lines, `>>>>>>> REPLACE`. \
         The whole patch fails without changing anything if any hunk does not match."
    }
    fn parameters(&self) -> serde_json::Value {
        json!({
            "type": "object",
            "properties": {
                "patch": {"type": "string", "description": "The full patch text, from '*** Begin Patch' to '*** End Patch' (or SEARCH/REPLACE blocks)."}
            },
            "required": ["patch"],
            "additionalProperties": false
        })
    }
    fn is_read_only(&self) -> bool {
        false
    }
    async fn describe(&self, args: &serde_json::Value, ctx: &ToolContext) -> Result<ApprovalKind, ToolError> {
        let text = parse_args::<Args>(args)?.text()?;
        let cwd = ctx.cwd.clone();
        // The agent loop calls `describe` before `run`, so mismatches usually
        // surface here; phrase them so the model knows nothing was changed.
        let changes = tokio::task::spawn_blocking(move || plan_patch(&cwd, &text))
            .await
            .map_err(|e| ToolError::Failed(e.to_string()))?
            .map_err(|e| match e {
                ToolError::Failed(m) | ToolError::InvalidArgs(m) => {
                    ToolError::Failed(format!("Patch NOT applied (no files changed): {m}"))
                }
                other => other,
            })?;
        let path = changes.iter().map(|c| c.rel.as_str()).collect::<Vec<_>>().join(", ");
        let diff = changes
            .iter()
            .map(|c| unified_diff(&c.rel, c.old.as_deref(), c.new.as_deref()))
            .collect::<Vec<_>>()
            .join("");
        Ok(ApprovalKind::FileChange { path, diff })
    }
    async fn run(&self, args: serde_json::Value, ctx: &ToolContext) -> Result<ToolOutput, ToolError> {
        let text = parse_args::<Args>(&args)?.text()?;
        let cwd = ctx.cwd.clone();
        let result = tokio::task::spawn_blocking(move || {
            let changes = plan_patch(&cwd, &text)?;
            write_changes(&changes)?;
            Ok::<_, ToolError>(changes)
        })
        .await
        .map_err(|e| ToolError::Failed(e.to_string()))?;
        match result {
            Ok(changes) => {
                let mut out = String::from("Patch applied successfully:\n");
                for c in &changes {
                    out.push_str(&format!("{} {}\n", c.letter(), c.rel));
                }
                let stats = changes.iter().map(|c| file_change(&c.rel, c.old.as_deref(), c.new.as_deref())).collect();
                Ok(ToolOutput::ok(out).with_changes(stats))
            }
            // Mismatches are reported to the model as a normal error result so it can retry.
            Err(ToolError::Failed(msg)) | Err(ToolError::InvalidArgs(msg)) => {
                Ok(ToolOutput::err(format!("Patch NOT applied (no files changed): {msg}")))
            }
            Err(e) => Err(e),
        }
    }
}
