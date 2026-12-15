//! Ranking (a file graph and PageRank) and rendering into a token budget.
//!
//! The weights follow Aider's `RepoMap.get_ranked_tags` (Apache-2.0; design
//! only, no code copied): an edge goes from every file that uses a name to
//! every file that defines it, weighted by `sqrt(uses)` and multiplied by 10
//! for names the caller asked about, by 10 for long descriptive names, by 0.1
//! for `_private` names and names defined in many files, and by 50 when the
//! using file is one the caller focused on. PageRank is personalised toward
//! the focused files; each file's rank is then shared out over its outgoing
//! edges to give every definition a score. Definitions of the symbols asked
//! about, then those in the focused files, are put first.

use std::collections::{BTreeMap, HashMap, HashSet};

use super::{norm_rel, Index, IndexedFile, Kind, MapOptions, RepoMap};
use crate::context::estimate_text_tokens;

/// Names defined in more files than this are too generic to link files
/// (unless asked about); they would only add edges.
const MAX_DEFINERS: usize = 30;
const DAMPING: f64 = 0.85;

/// Names so common in code (standard-library methods, everyday words) that a
/// use says little about which definition is meant: weighted like names
/// defined in many files.
const COMMON: &[&str] = &[
    "new", "default", "from", "into", "get", "set", "len", "is_empty", "as_str", "as_ref", "to_string", "to_owned", "clone", "fmt",
    "eq", "cmp", "hash", "drop", "next", "iter", "map", "filter", "find", "push", "pop", "insert", "remove", "contains", "clear", "add",
    "update", "init", "run", "start", "stop", "open", "close", "read", "write", "send", "call", "apply", "parse", "load", "save", "list",
    "on", "off", "emit", "render", "state", "json", "text", "code", "status", "message", "key", "value", "name", "id", "data", "path",
    "url", "kind", "type", "error", "err", "ok", "str", "out", "cfg", "config", "items", "size", "length", "main", "test", "setup",
    "toString", "valueOf", "constructor", "__init__", "__str__", "__repr__", "__eq__", "Error", "Result", "Option",
];

/// Whether a path looks like test code (its definitions are ranked lower).
fn is_test_path(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    rel.split('/').any(|c| matches!(c, "tests" | "test" | "__tests__" | "spec" | "testdata"))
        || name.ends_with("_test.go")
        || name.starts_with("test_")
        || name.ends_with("_test.py")
        || name.contains(".test.")
        || name.contains(".spec.")
}

/// Files at the top level worth naming even without symbols.
const IMPORTANT: &[&str] = &[
    "README.md", "README", "README.rst", "AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "Cargo.toml", "package.json", "tsconfig.json",
    "go.mod", "pyproject.toml", "setup.py", "requirements.txt", "Makefile", "Dockerfile", "docker-compose.yml", "justfile",
];

/// One line of the ranked list: a definition, or a file without one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Entry {
    Def(usize, usize),
    File(usize),
}

pub(super) fn render(index: &Index, opts: &MapOptions) -> RepoMap {
    let scope = opts.scope.as_deref().map(norm_rel).unwrap_or_default();
    let files: Vec<&IndexedFile> = index
        .files
        .iter()
        .filter(|f| scope.is_empty() || f.rel == scope || f.rel.starts_with(&format!("{scope}/")))
        .collect();
    let (entries, unmatched) = ranked_entries(&files, &opts.focus);
    let budget = opts.max_tokens.max(1);

    // The longest prefix of the ranked list that fits the budget.
    let fits = |k: usize| {
        let text = render_entries(&files, &entries[..k], entries.len());
        let tokens = estimate_text_tokens(&text) as usize;
        (text, tokens)
    };
    let (mut lo, mut hi) = (0usize, entries.len().min(budget * 2));
    let mut best = (String::new(), 0usize);
    while lo <= hi {
        let mid = (lo + hi) / 2;
        let (text, tokens) = fits(mid);
        if tokens <= budget {
            best = (text, mid);
            lo = mid + 1;
        } else {
            if mid == 0 {
                break;
            }
            hi = mid - 1;
        }
    }
    let shown: HashSet<usize> = entries[..best.1]
        .iter()
        .map(|e| match e {
            Entry::Def(f, _) | Entry::File(f) => *f,
        })
        .collect();
    RepoMap { text: best.0, total_files: files.len(), shown_files: shown.len(), unmatched_focus: unmatched }
}

/// Focus entries sorted into files (exact paths, folders, path suffixes) and
/// symbol names.
fn resolve_focus(files: &[&IndexedFile], focus: &[String]) -> (HashSet<usize>, HashSet<String>, Vec<String>) {
    let mut fset = HashSet::new();
    let mut idents = HashSet::new();
    let mut unmatched = Vec::new();
    for raw in focus {
        let f = norm_rel(raw);
        if f.is_empty() {
            continue;
        }
        let exact: Vec<usize> = (0..files.len()).filter(|&i| files[i].rel == f).collect();
        let under: Vec<usize> = (0..files.len()).filter(|&i| files[i].rel.starts_with(&format!("{f}/"))).collect();
        let suffix: Vec<usize> = (0..files.len()).filter(|&i| files[i].rel.ends_with(&format!("/{f}"))).collect();
        let hit = if !exact.is_empty() {
            exact
        } else if !under.is_empty() {
            under
        } else {
            suffix
        };
        if !hit.is_empty() {
            fset.extend(hit);
            continue;
        }
        // A symbol: `Engine`, `Engine::start`, `store.load` → each part.
        let parts: Vec<&str> = f.split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$')).filter(|p| p.len() >= 2).collect();
        let known = parts.iter().any(|p| files.iter().any(|fl| fl.tags.as_ref().is_some_and(|t| t.defs.iter().any(|d| d.name == *p))));
        if !known {
            unmatched.push(raw.trim().to_string());
        }
        idents.extend(parts.into_iter().map(String::from));
    }
    (fset, idents, unmatched)
}

fn ranked_entries(files: &[&IndexedFile], focus: &[String]) -> (Vec<Entry>, Vec<String>) {
    let n = files.len();
    let (focus_files, mentioned, unmatched) = resolve_focus(files, focus);

    // name → files defining it; (file, name) → defs; name → (file, uses).
    let mut defines: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    let mut definitions: HashMap<(usize, &str), Vec<usize>> = HashMap::new();
    for (fi, f) in files.iter().enumerate() {
        let Some(tags) = &f.tags else { continue };
        for (di, d) in tags.defs.iter().enumerate() {
            // `impl` blocks define nothing; items of a trait impl implement
            // the trait's names (`fmt`, `next`, `type Output`).
            if d.kind.is_impl() || d.parent.is_some_and(|p| tags.defs[p].kind == Kind::TraitImpl) {
                continue;
            }
            let v = defines.entry(d.name.as_str()).or_default();
            if v.last() != Some(&fi) {
                v.push(fi);
            }
            definitions.entry((fi, d.name.as_str())).or_default().push(di);
        }
    }
    // Uses of names nothing here defines don't matter.
    let mut references: HashMap<&str, Vec<(usize, u32)>> = HashMap::new();
    for (fi, f) in files.iter().enumerate() {
        let Some(tags) = &f.tags else { continue };
        for (name, count) in tags.refs() {
            if let Some((&key, _)) = defines.get_key_value(name) {
                references.entry(key).or_default().push((fi, count));
            }
        }
    }

    // Personalisation: the focused files, files named like a mentioned
    // symbol, and files defining one.
    let mut pers = vec![0.0f64; n];
    for &fi in &focus_files {
        pers[fi] += 1.0;
    }
    if !mentioned.is_empty() {
        for (fi, f) in files.iter().enumerate() {
            let stem = f.rel.rsplit('/').next().unwrap_or(&f.rel);
            let stem = stem.split('.').next().unwrap_or(stem);
            if mentioned.contains(stem) || f.rel.split('/').any(|c| mentioned.contains(c)) {
                pers[fi] += 1.0;
            }
        }
        for m in &mentioned {
            for &fi in defines.get(m.as_str()).into_iter().flatten() {
                pers[fi] += 1.0;
            }
        }
    }

    // Links: every file using a name points to every file defining it. The
    // weight doesn't depend on the definer, so a name is kept as its users
    // (with weights) and its definers instead of users × definers edges.
    let mut links: Vec<Link> = Vec::new();
    for (&name, definers) in &defines {
        let asked = mentioned.contains(name);
        let Some(refs) = references.get(name) else { continue };
        if definers.len() > MAX_DEFINERS && !asked {
            continue;
        }
        let mut mul = 1.0;
        let snake = name.contains('_') && name.chars().any(|c| c.is_alphabetic());
        let camel = name.chars().any(|c| c.is_uppercase()) && name.chars().any(|c| c.is_lowercase());
        if asked {
            mul *= 10.0;
        }
        let common = COMMON.contains(&name);
        // Long descriptive names (Aider's rule), and capitalised ones (types,
        // classes, exported Go names), which are rarely ambiguous either.
        let capital = name.starts_with(|c: char| c.is_uppercase()) && name.len() >= 4;
        if ((snake || camel) && name.len() >= 8 || capital) && !common {
            mul *= 10.0;
        }
        if name.starts_with('_') || name.starts_with('#') {
            mul *= 0.1;
        }
        if definers.len() > 5 || common {
            mul *= 0.1;
        }
        let users = refs.iter().map(|&(src, uses)| (src, mul * if focus_files.contains(&src) { 50.0 } else { 1.0 } * (uses as f64).sqrt())).collect();
        links.push(Link { name, users, definers });
    }

    let rank = pagerank(n, &links, &pers);

    // Share each file's rank over its outgoing links.
    let out_w = out_weights(n, &links);
    let mut scores: HashMap<(usize, &str), f64> = HashMap::new();
    for l in &links {
        let share: f64 = l.users.iter().map(|&(s, w)| rank[s] * w / out_w[s]).sum();
        for &d in l.definers {
            *scores.entry((d, l.name)).or_default() += share;
        }
    }
    // Definitions nobody uses: a sliver of their file's rank (Aider adds a
    // self-edge instead, which hands a file that uses nothing else all of its
    // rank for its unused definitions).
    for &(fi, name) in definitions.keys() {
        scores.entry((fi, name)).or_insert(rank[fi] * 0.01);
    }
    // What the caller asked about comes first: definitions of the named
    // symbols, then those in the focused files.
    // Test code is for reading once you know where to look.
    for (&(fi, name), score) in scores.iter_mut() {
        if mentioned.contains(name) {
            *score += 1000.0;
        } else if focus_files.contains(&fi) {
            *score += 100.0;
        } else if is_test_path(&files[fi].rel) {
            *score *= 0.1;
        }
    }
    let mut ranked: Vec<((usize, &str), f64)> = scores.into_iter().collect();
    ranked.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| files[a.0 .0].rel.cmp(&files[b.0 .0].rel)).then_with(|| a.0 .1.cmp(b.0 .1)));

    let mut entries = Vec::new();
    let mut listed = vec![false; n];
    // Top-level project files first (cheap, and they say what the project is).
    for (fi, f) in files.iter().enumerate() {
        if IMPORTANT.contains(&f.rel.as_str()) {
            entries.push(Entry::File(fi));
            listed[fi] = true;
        }
    }
    for ((fi, name), _) in &ranked {
        if let Some(defs) = definitions.get(&(*fi, *name)) {
            entries.extend(defs.iter().map(|&di| Entry::Def(*fi, di)));
            listed[*fi] = true;
        }
    }
    // Then every other file, best ranked first.
    let mut order: Vec<usize> = (0..n).collect();
    order.sort_by(|&a, &b| rank[b].total_cmp(&rank[a]).then_with(|| files[a].rel.cmp(&files[b].rel)));
    for fi in order {
        if !listed[fi] {
            entries.push(Entry::File(fi));
        }
    }
    (entries, unmatched)
}

/// Users of a name (file, edge weight) and the files defining it: stands for
/// an edge from each user to each definer.
pub(super) struct Link<'a> {
    pub name: &'a str,
    pub users: Vec<(usize, f64)>,
    pub definers: &'a [usize],
}

/// Total weight of each file's outgoing edges.
fn out_weights(n: usize, links: &[Link]) -> Vec<f64> {
    let mut out_w = vec![0.0f64; n];
    for l in links {
        for &(s, w) in &l.users {
            out_w[s] += w * l.definers.len() as f64;
        }
    }
    out_w
}

/// Weighted PageRank by power iteration. `pers` all zero: uniform
/// teleport. Rank of files without outgoing edges is redistributed like the
/// teleport.
pub(super) fn pagerank(n: usize, links: &[Link], pers: &[f64]) -> Vec<f64> {
    if n == 0 {
        return Vec::new();
    }
    let total: f64 = pers.iter().sum();
    let p: Vec<f64> = if total > 0.0 { pers.iter().map(|x| x / total).collect() } else { vec![1.0 / n as f64; n] };
    let out_w = out_weights(n, links);
    let mut x = vec![1.0 / n as f64; n];
    for _ in 0..100 {
        let mut next = vec![0.0f64; n];
        let dangling: f64 = (0..n).filter(|&i| out_w[i] == 0.0).map(|i| x[i]).sum();
        for l in links {
            let flow: f64 = l.users.iter().map(|&(s, w)| x[s] * w / out_w[s]).sum();
            for &d in l.definers {
                next[d] += DAMPING * flow;
            }
        }
        for i in 0..n {
            next[i] += (DAMPING * dangling + (1.0 - DAMPING)) * p[i];
        }
        let err: f64 = next.iter().zip(&x).map(|(a, b)| (a - b).abs()).sum();
        x = next;
        if err < n as f64 * 1e-6 {
            break;
        }
    }
    x
}

/// The map text of the first entries of the ranked list (`all`: how many
/// entries there are in total, for the closing note).
fn render_entries(files: &[&IndexedFile], entries: &[Entry], all: usize) -> String {
    // Files in order of first appearance, with the definitions picked.
    let mut order: Vec<usize> = Vec::new();
    let mut picked: HashMap<usize, Vec<usize>> = HashMap::new();
    for e in entries {
        let (fi, di) = match *e {
            Entry::Def(f, d) => (f, Some(d)),
            Entry::File(f) => (f, None),
        };
        let v = picked.entry(fi).or_insert_with(|| {
            order.push(fi);
            Vec::new()
        });
        if let Some(d) = di {
            v.push(d);
        }
    }
    let mut out = String::new();
    let mut bare: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for fi in &order {
        let f = files[*fi];
        let defs = &picked[fi];
        let Some(tags) = f.tags.as_ref().filter(|_| !defs.is_empty()) else {
            let (dir, name) = f.rel.rsplit_once('/').unwrap_or((".", &f.rel));
            bare.entry(dir).or_default().push(name);
            continue;
        };
        out.push_str(&f.rel);
        out.push_str(":\n");
        // Each picked definition with the containers above it, in line order.
        let mut lines: Vec<usize> = Vec::new();
        for &d in defs {
            let mut cur = Some(d);
            while let Some(c) = cur {
                lines.push(c);
                cur = tags.defs[c].parent;
            }
        }
        lines.sort_by_key(|&d| (tags.defs[d].line, d));
        lines.dedup();
        for d in lines {
            let def = &tags.defs[d];
            let mut depth = 1;
            let mut p = def.parent;
            while let Some(pi) = p {
                depth += 1;
                p = tags.defs[pi].parent;
            }
            out.push_str(&"  ".repeat(depth.min(4)));
            out.push_str(&format!("{}: {}\n", def.line, def.text));
        }
    }
    if !bare.is_empty() {
        out.push_str(if out.is_empty() { "Files:\n" } else { "Other files:\n" });
        for (dir, mut names) in bare {
            names.sort_unstable();
            out.push_str(&format!("  {dir}/: {}\n", names.join(", ")));
        }
    }
    if entries.len() < all {
        let shown: HashSet<usize> = order.iter().copied().collect();
        let rest = files.len() - shown.len();
        if rest > 0 {
            out.push_str(&format!("[{rest} more files not shown]\n"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::super::extract::extract;
    use super::super::{Lang, MapOptions};
    use super::*;
    use std::sync::Arc;

    fn file(rel: &str, src: &str, lang: Option<Lang>) -> IndexedFile {
        IndexedFile { rel: rel.into(), tags: lang.map(|l| Arc::new(extract(src, l))) }
    }

    fn sample() -> Index {
        let files = vec![
            file("README.md", "", None),
            file("src/core.rs", "pub struct Engine;\nimpl Engine {\n    pub fn start(&self) {}\n}\npub fn rarely_used_helper() {}\n", Some(Lang::Rust)),
            file("src/a.rs", "use crate::core::Engine;\npub fn run_a(e: Engine) { e.start(); }\n", Some(Lang::Rust)),
            file("src/b.rs", "use crate::core::Engine;\npub fn run_b(e: Engine) { e.start(); }\npub fn only_b() {}\n", Some(Lang::Rust)),
            file("src/c.rs", "pub fn run_c() { crate::b::only_b(); }\n", Some(Lang::Rust)),
            file("docs/guide.md", "", None),
        ];
        Index { files, ..Default::default() }
    }

    #[test]
    fn pagerank_sums_to_one_and_follows_edges() {
        // 0 and 1 use x (defined in 2); 2 uses y (defined in 0).
        let (two, zero) = ([2usize], [0usize]);
        let edges = vec![
            Link { name: "x", users: vec![(0, 1.0), (1, 1.0)], definers: &two },
            Link { name: "y", users: vec![(2, 1.0)], definers: &zero },
        ];
        let r = pagerank(3, &edges, &[0.0; 3]);
        assert!((r.iter().sum::<f64>() - 1.0).abs() < 1e-6);
        assert!(r[2] > r[0] && r[0] > r[1]);
        // Personalised toward file 1.
        let p = pagerank(3, &edges, &[0.0, 1.0, 0.0]);
        assert!(p[1] > r[1]);
    }

    #[test]
    fn most_used_definitions_rank_first() {
        let idx = sample();
        let files: Vec<&IndexedFile> = idx.files.iter().collect();
        let (entries, _) = ranked_entries(&files, &[]);
        // README first, then Engine (used by two files) before anything else.
        assert_eq!(entries[0], Entry::File(0));
        let first_def = entries.iter().find_map(|e| match e {
            Entry::Def(f, d) => Some(files[*f].tags.as_ref().unwrap().defs[*d].name.clone()),
            _ => None,
        });
        assert_eq!(first_def.as_deref(), Some("Engine"));
        // Every file appears once as a file entry or through its definitions.
        for fi in 0..files.len() {
            assert!(entries.iter().any(|e| matches!(e, Entry::Def(f, _) | Entry::File(f) if *f == fi)));
        }
    }

    #[test]
    fn focus_on_a_symbol_or_path() {
        let idx = sample();
        let map = render(&idx, &MapOptions { focus: vec!["only_b".into()], max_tokens: 40, scope: None });
        assert!(map.text.contains("only_b"), "{}", map.text);
        let map = render(&idx, &MapOptions { focus: vec!["src/c.rs".into(), "nothing_like_this".into()], max_tokens: 60, scope: None });
        assert!(map.text.contains("src/b.rs:"), "{}", map.text);
        assert_eq!(map.unmatched_focus, ["nothing_like_this"]);
    }

    #[test]
    fn budget_is_respected_and_containers_shown() {
        let idx = sample();
        let small = render(&idx, &MapOptions { max_tokens: 30, ..Default::default() });
        assert!(estimate_text_tokens(&small.text) <= 30, "{}", small.text);
        assert!(small.text.contains("more files not shown"), "{}", small.text);
        let big = render(&idx, &MapOptions { max_tokens: 2000, ..Default::default() });
        assert_eq!(big.shown_files, idx.files.len());
        assert!(!big.text.contains("more files not shown"));
        // `start` is shown under its impl block.
        assert!(big.text.contains("  2: impl Engine\n    3: pub fn start(&self)"), "{}", big.text);
        assert!(big.text.contains("  docs/: guide.md"), "{}", big.text);
        assert!(big.len_lines() > small.len_lines());
    }

    #[test]
    fn scope_limits_files() {
        let idx = sample();
        let map = render(&idx, &MapOptions { max_tokens: 2000, scope: Some("src/".into()), ..Default::default() });
        assert_eq!(map.total_files, 4);
        assert!(!map.text.contains("README"));
    }

    trait Lines {
        fn len_lines(&self) -> usize;
    }
    impl Lines for RepoMap {
        fn len_lines(&self) -> usize {
            self.text.lines().count()
        }
    }
}
