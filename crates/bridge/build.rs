//! The names of the CSS variables Prism's interface sets and reads, for the
//! theme checker (src/user_themes/check.rs).

use std::collections::BTreeSet;
use std::path::Path;

fn walk(dir: &Path, set: &mut BTreeSet<String>, read: &mut BTreeSet<String>) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = e.path();
        if path.is_dir() {
            walk(&path, set, read);
        } else if path.extension().is_some_and(|x| x == "css" || x == "js") {
            let text = std::fs::read_to_string(&path).unwrap_or_default();
            for (i, _) in text.match_indices("--") {
                let before = &text[..i];
                let name: String = text[i + 2..]
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                    .collect();
                if name.is_empty()
                    || before.ends_with(|c: char| c.is_ascii_alphanumeric() || c == '-')
                {
                    continue;
                }
                let after = text[i + 2 + name.len()..].trim_start();
                if before.trim_end().ends_with("var(") {
                    read.insert(name.clone());
                }
                if after.starts_with(':')
                    || (before.ends_with(['\'', '"', '`']) && after.starts_with(['\'', '"', '`']))
                {
                    set.insert(name);
                }
            }
        }
    }
}

fn main() {
    let ui = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../app/ui");
    let (mut set, mut read) = (BTreeSet::new(), BTreeSet::new());
    for sub in ["styles", "js"] {
        let dir = ui.join(sub);
        println!("cargo:rerun-if-changed={}", dir.display());
        walk(&dir, &mut set, &mut read);
    }
    let out = Path::new(&std::env::var("OUT_DIR").expect("OUT_DIR")).join("ui_vars.rs");
    let list = |name: &str, s: &BTreeSet<String>| {
        format!(
            "const {name}: &[&str] = &{:?};\n",
            s.iter().collect::<Vec<_>>()
        )
    };
    std::fs::write(out, list("UI_SETS", &set) + &list("UI_READS", &read)).expect("ui_vars.rs");
}
