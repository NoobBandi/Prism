use super::*;
use std::io::Write;

const SCOPE: &str = "#stage[data-palette=\"user-t\"]";

fn css(input: &str) -> Result<String> {
    let files = BTreeMap::from([
        ("a.png".to_string(), b"PNG".to_vec()),
        ("css/f.woff2".to_string(), b"W".to_vec()),
        ("t.css".to_string(), vec![]),
    ]);
    scope_css(input, SCOPE, "css", &files)
}

/// Every rule that isn't an at-rule or a keyframe starts at the scope.
fn all_scoped(out: &str) {
    for line in out.lines().filter(|l| {
        l.contains('{') && !l.starts_with('@') && !l.starts_with("from") && !l.starts_with("to ")
    }) {
        assert!(line.starts_with(SCOPE), "{line}");
    }
}

#[test]
fn selectors_start_at_the_theme() {
    let out = css(":root{--a:1} body .x, html > .y ,#stage[data-theme=\"dark\"] a:is(.b, .c)::after{color:red}\n/* c */ .z[title=\"a,}{\"]{content:\"}\\\"{\"}").unwrap();
    assert_eq!(
        out,
        format!("{SCOPE} {{ --a:1 }}\n{SCOPE} .x, {SCOPE} > .y, {SCOPE}[data-theme=\"dark\"] a:is(.b, .c)::after {{ color:red }}\n{SCOPE} .z[title=\"a,}}{{\"] {{ content:\"}}\\\"{{\" }}\n")
    );
    let out = css("@media (max-width: 900px) { .a { x: 1 } @supports (display: grid) { .b {} } } @keyframes k { from { a: 0 } to { a: 1 } } htmlx { a: b }").unwrap();
    assert!(
        out.contains("@media (max-width: 900px) {") && out.contains(&format!("{SCOPE} htmlx {{"))
    );
    all_scoped(&out.replace("  ", ""));
}

#[test]
fn files_of_the_theme_go_inline() {
    let out = css(".a{background:url(../a.png)} @font-face{font-family:F;src:url('./f.woff2') format('woff2')} .b{b:URL( \"../a.png\" )}").unwrap();
    assert!(
        out.contains("url(\"data:image/png;base64,UE5H\")")
            && out.contains("url(\"data:font/woff2;base64,Vw==\")"),
        "{out}"
    );
    assert!(!out.contains("a.png"));
}

#[test]
fn css_can_tell_the_mode_and_the_palette_apart() {
    let out = css(":root[data-theme=\"dark\"] .a{x:1} #stage[data-style=\"pine\"] .b{x:1} :root[data-style=\"pine\"][data-theme=\"light\"]{x:1} html[data-theme=\"light\"] > .c{x:1}").unwrap();
    assert_eq!(
        out,
        format!("{SCOPE}[data-theme=\"dark\"] .a {{ x:1 }}\n{SCOPE}[data-style=\"pine\"] .b {{ x:1 }}\n{SCOPE}[data-style=\"pine\"][data-theme=\"light\"] {{ x:1 }}\n{SCOPE}[data-theme=\"light\"] > .c {{ x:1 }}\n")
    );
}

#[test]
fn palettes_modes_and_their_styles() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path().join("themes/a");
    put(
        dir.join("theme.json"),
        r##"{"id":"a","name":"A","base":"warm","styles":["all.css"],"palettes":[
        {"id":"one","dark":{"colors":{"accent":"#0a0"},"swatch":["red","red","red"]},"light":{}},
        {"id":"two","name":"Two","base":"obsidian","light":{},"styles":["two.css"]}]}"##,
    );
    put(dir.join("all.css"), ".x{a:1}");
    put(dir.join("two.css"), ".y{a:1}");
    let got = &list(&t.path().join("themes"))["themes"][0];
    assert_eq!(got["css"], "#stage[data-palette=\"user-a\"] .x { a:1 }\n");
    let p = &got["palettes"];
    assert_eq!(
        (&p[0]["base"], &p[0]["css"], &p[0]["light"]["colors"]),
        (&json!("warm"), &json!(""), &json!({}))
    );
    assert_eq!(
        (&p[1]["base"], &p[1]["css"]),
        (
            &json!("obsidian"),
            &json!("#stage[data-palette=\"user-a\"] .y { a:1 }\n")
        )
    );
    assert!(p[1].get("dark").is_none());
}

#[test]
fn hostile_css_is_refused() {
    for bad in [
        // Closing the scope or leaving it.
        "} body { x: 1 }",
        ".a { x: 1 } }",
        ".a { x: 1 ",
        ".a { x: (} ) }",
        ".a { x: \"} \n body{}",
        ".a /* { x: 1 }",
        ".a { .b { x: 1 } }",
        ".a { :root:has(&) { x: 1 } }",
        "~ div { x: 1 }",
        ":root + div { x: 1 }",
        ".a, , .b { x: 1 }",
        ".a { x: 1 } trailing",
        "<!-- .a{} -->",
        // Loading something.
        "@import 'https://e.example/x.css';",
        "@IMPORT url(t.css);",
        "@import url(x.css) screen {}",
        ".a{} @namespace x \"y\";",
        ".a { b: url(https://e.example/x.png) }",
        ".a { b: url(//e.example/x.png) }",
        ".a { b: url(data:image/png;base64,AAAA) }",
        ".a { b: url(/etc/passwd) }",
        ".a { b: url(../../a.png) }",
        ".a { b: url(../t.css) }",
        ".a { b: url(missing.png) }",
        ".a { b: url(\"../a.png\" foo) }",
        ".a { b: url(a.png/*)*/) }",
        ".a { b: u\\72l(https://e.example/x) }",
        "@\\69mport 'x';",
        ".a { b: image-set(\"https://e.example/x.png\" 1x) }",
        ".a { b: -webkit-image-set(url(../a.png) 1x) }",
        ".a { b: src(\"x\") }",
        ".a { b: 1 } \0",
        "@layer x, y;",
        "@page { margin: 0 }",
    ] {
        assert!(css(bad).is_err(), "accepted: {bad:?} → {:?}", css(bad));
    }
    // In quotes it is only text.
    assert!(css(".a { content: \"url(https://e.example) @import </style>\" }").is_ok());
}

#[test]
fn colours_are_plain() {
    for ok in [
        "#fff",
        "#0e0e11cc",
        "red",
        "transparent",
        "rgb(1 2 3 / 50%)",
        "rgba(1,2,3,.5)",
        "oklch(70% 0.1 200)",
        "color(display-p3 1 0 0)",
    ] {
        assert!(is_color(ok), "{ok}");
    }
    for bad in [
        "#ff",
        "red;}",
        "red} body{",
        "url(x)",
        "var(--a)",
        "rgb(url(x))",
        "rgb(1,2,3);",
        "inherit",
        "#fff !important",
        "color-mix(in srgb, red, blue)",
        "",
    ] {
        assert!(!is_color(bad), "{bad}");
    }
    assert!(
        is_radius("8px")
            && is_radius("0")
            && is_radius("0.5rem")
            && !is_radius("99px")
            && !is_radius("8px;")
            && !is_radius("-1px")
    );
}

fn put(p: PathBuf, t: &str) {
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, t).unwrap();
}

/// `extra` goes into the one palette, after its `dark`.
fn manifest(id: &str, extra: &str) -> String {
    format!(
        r##"{{"id":"{id}","name":{{"en":"T","zh-TW":"題"}},"palettes":[{{"id":"one","dark":{{"colors":{{"accent":"#0a0"}}}}{extra}}}]}}"##
    )
}

fn zip_of(files: &[(&str, &str)]) -> Vec<u8> {
    let mut z = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (n, t) in files {
        z.start_file(*n, zip::write::SimpleFileOptions::default())
            .unwrap();
        z.write_all(t.as_bytes()).unwrap();
    }
    z.finish().unwrap().into_inner()
}

fn reason(v: &Value) -> &str {
    v["broken"][0]["reason"].as_str().unwrap()
}

#[test]
fn import_from_a_folder_a_zip_and_a_json() {
    let t = tempfile::tempdir().unwrap();
    let root = t.path().join("home/themes");
    let src = t.path().join("src/a");
    put(
        src.join("theme.json"),
        &manifest("a", r#","styles":["theme.css"]"#).replacen('{', r#"{"parts":"parts.js","#, 1),
    );
    put(src.join("theme.css"), ".x { color: red }");
    put(src.join("parts.js"), "alert(1)");
    put(src.join("README.md"), "hi");
    put(src.join(".DS_Store"), "x");
    let got = import(&src, &root).unwrap();
    assert_eq!(got["notices"], json!(["parts", "scripts"]));
    assert!(
        root.join("a/theme.css").is_file()
            && !root.join("a/parts.js").exists()
            && !root.join("a/README.md").exists()
    );
    assert!(import(&src, &root)
        .unwrap_err()
        .contains("already installed"));
    let listed = list(&root);
    assert_eq!(
        listed["themes"][0]["palettes"][0]["css"],
        "#stage[data-palette=\"user-a\"] .x { color: red }\n"
    );
    assert_eq!(listed["themes"][0]["notices"], json!(["parts"]));

    let z = t.path().join("b.zip");
    std::fs::write(
        &z,
        zip_of(&[
            ("b-main/theme.json", &manifest("b", "")),
            ("b-main/README.md", "x"),
            ("__MACOSX/x", "x"),
        ]),
    )
    .unwrap();
    assert_eq!(import(&z, &root).unwrap()["id"], "b");
    put(t.path().join("c.json"), &manifest("c", ""));
    assert_eq!(import(&t.path().join("c.json"), &root).unwrap()["id"], "c");
    put(
        t.path().join("d.json"),
        &manifest("d", r#","styles":["theme.css"]"#),
    );
    assert!(import(&t.path().join("d.json"), &root)
        .unwrap_err()
        .contains("whole folder"));
    assert_eq!(list(&root)["themes"].as_array().unwrap().len(), 3);
    assert_eq!(
        std::fs::read_dir(&root).unwrap().count(),
        3,
        "nothing half-made is left"
    );
}

#[test]
fn hostile_archives_and_folders() {
    let t = tempfile::tempdir().unwrap();
    let root = t.path().join("themes");
    let m = manifest("a", "");
    let try_zip = |files: &[(&str, &str)]| {
        let z = t.path().join("z.zip");
        std::fs::write(&z, zip_of(files)).unwrap();
        import(&z, &root).unwrap_err()
    };
    assert!(try_zip(&[("theme.json", &m), ("../../evil.css", "x")]).contains("leaves the theme"));
    assert!(try_zip(&[("theme.json", &m), ("/abs.css", "x")]).contains("leaves the theme"));
    assert!(try_zip(&[("theme.json", &m), ("run.sh", "x")]).contains("may only have"));
    assert!(try_zip(&[
        ("theme.json", &m),
        ("big.css", &" ".repeat(MAX_CSS as usize + 1))
    ])
    .contains("larger"));
    let many: Vec<(String, String)> = (0..MAX_FILES)
        .map(|i| (format!("{i}.css"), String::new()))
        .collect();
    let mut many: Vec<(&str, &str)> = many.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
    many.push(("theme.json", &m));
    assert!(try_zip(&many).contains("too large"));
    assert!(!root.exists() && !t.path().join("evil.css").exists());
    put(t.path().join("x.txt"), "x");
    assert!(import(&t.path().join("x.txt"), &root).is_err());
}

#[cfg(unix)]
#[test]
fn links_are_refused_and_broken_themes_say_why() {
    let t = tempfile::tempdir().unwrap();
    let root = t.path().join("themes");
    put(t.path().join("secret.css"), "s");
    put(root.join("a/theme.json"), &manifest("a", ""));
    std::os::unix::fs::symlink(t.path().join("secret.css"), root.join("a/x.css")).unwrap();
    assert!(reason(&list(&root)).contains("links aren't allowed"));
    assert!(import(&root.join("a"), &t.path().join("other"))
        .unwrap_err()
        .contains("links"));
    std::fs::remove_file(root.join("a/x.css")).unwrap();
    // A linked theme folder is listed as broken and only unlinked on removal.
    std::os::unix::fs::symlink(root.join("a"), root.join("l")).unwrap();
    assert!(reason(&list(&root)).contains("is a link"));
    crate::skill_files::remove(&installed(&root, "l").unwrap()).unwrap();
    assert!(root.join("a/theme.json").is_file());
    for bad in ["", "..", ".x", "a/b", "../themes", "nope"] {
        assert!(installed(&root, bad).is_err(), "{bad}");
    }
    for (json, want) in [
        ("{", "valid JSON"),
        (&manifest("yunui", ""), "comes with Prism"),
        (&manifest("B_b", ""), "`id`"),
        (&manifest("other", ""), "folder is named"),
        (
            &manifest("a", r#","styles":["../x.css"]"#),
            "isn't in the theme",
        ),
        (&manifest("a", r#","colour":{}"#), "unknown field"),
        (
            &manifest("a", "").replace("accent", "acent"),
            "unknown colour",
        ),
        (
            &manifest("a", "").replace("#0a0", "url(x)"),
            "plain CSS colour",
        ),
        (
            &manifest("a", "").replace("\"dark\"", "\"dim\""),
            "unknown field `dim`",
        ),
        (
            &manifest("a", "").replace(",\"dark\":{\"colors\":{\"accent\":\"#0a0\"}}", ""),
            "`dark`, `light` or both",
        ),
        (&manifest("a", r#","base":"titanium""#), "`base`"),
        (
            &manifest("a", "").replace("\"palettes\"", "\"variants\""),
            "unknown field `variants`",
        ),
    ] {
        put(root.join("a/theme.json"), json);
        assert!(
            reason(&list(&root)).contains(want),
            "{want}: {}",
            reason(&list(&root))
        );
    }
}

/// The names the UI maps to CSS variables, and the ids the UI already uses.
#[test]
fn agrees_with_the_ui() {
    let ui = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../app/ui");
    let js = std::fs::read_to_string(ui.join("js/user-themes.js")).unwrap();
    let table = js
        .split("export const COLORS = {")
        .nth(1)
        .unwrap()
        .split("\n};")
        .next()
        .unwrap();
    let mut names: Vec<&str> = table
        .lines()
        .filter_map(|l| l.trim().split_once(':'))
        .map(|(n, _)| n)
        .collect();
    let mut want: Vec<&str> = COLOR_NAMES.to_vec();
    names.sort();
    want.sort();
    assert_eq!(names, want);
    // The ids of the themes that come with Prism, and of Prism's palettes.
    let own = std::fs::read_to_string(ui.join("js/theme.js")).unwrap();
    let prism = own
        .split("const PRISM = {")
        .nth(1)
        .unwrap()
        .split("\n};")
        .next()
        .unwrap();
    let yunui = std::fs::read_to_string(ui.join("themes/yunui/theme.js")).unwrap();
    let ids: Vec<&str> = prism
        .split("id: '")
        .chain(yunui.split("\n  id: '").skip(1).take(1))
        .skip(1)
        .filter_map(|s| s.split_once('\''))
        .map(|(id, _)| id)
        .collect();
    assert_eq!(ids, ["prism", "obsidian", "warm", "yunui"]);
    assert!(ids.iter().all(|id| BUILT_IN.contains(id)));
}

#[test]
fn a_rooted_selector_stays_in_the_theme() {
    let css = |sel: &str| {
        scope_css(
            &format!("{sel} {{ color: red }}"),
            "#stage",
            "",
            &BTreeMap::new(),
        )
    };
    for bad in [
        ":root:not(.x) ~ div",
        "body.dark + #theme-overlay",
        ":root[data-theme=\"dark\"]~div",
        "html:is(.a, .b)  + *",
        ":root ~ div",
        "& + div",
    ] {
        assert!(css(bad).is_err(), "{bad}: {:?}", css(bad));
    }
    for ok in [
        ":root[data-x=\"a ~ b\"] .y",
        ":root:not(.a ~ .b) > .c + .d",
        ".a ~ .b",
        ":root .a ~ .b",
    ] {
        assert!(css(ok).is_ok(), "{ok}: {:?}", css(ok));
    }
}

fn fixture(name: &str) -> check::Report {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/user_themes/fixtures")
        .join(name);
    check::check(&dir, false, &Default::default())
}

fn codes(r: &check::Report) -> BTreeSet<&'static str> {
    r.findings.iter().map(|f| f.code).collect()
}

/// `code` is there, at `file:line`.
#[track_caller]
fn found(r: &check::Report, code: &str, file: &str, line: usize) {
    let at: Vec<_> = r
        .findings
        .iter()
        .filter(|f| f.code == code)
        .map(|f| (f.file.as_str(), f.line))
        .collect();
    assert!(
        at.contains(&(file, Some(line))),
        "{code} at {file}:{line}, found {at:?}"
    );
}

#[test]
fn all_that_is_wrong_in_theme_json_is_told_at_once() {
    let r = fixture("broken-manifest");
    for (code, line) in [
        ("bad-text", 4),
        ("bad-homepage", 5),
        ("unknown-field", 6),
        ("bad-base", 7),
        ("bad-styles", 8),
        ("ignored-parts", 9),
        ("unknown-colour", 14),
        ("bad-colour", 14),
        ("bad-radius", 14),
        ("bad-swatch", 15),
        ("duplicate-palette", 18),
        ("bad-mode", 18),
        ("no-mode", 19),
        ("bad-id", 20),
        ("bad-palettes", 21),
        ("missing-language", 3),
    ] {
        found(&r, code, "theme.json", line);
    }
    assert!(codes(&r).contains("ignored-scripts"));
    // Installing still refuses with the first of them, as before.
    let dir =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("src/user_themes/fixtures/broken-manifest");
    assert_eq!(
        import(&dir, &tempfile::tempdir().unwrap().path().join("t")).unwrap_err(),
        "theme.json: unknown field `colour`"
    );
}

#[test]
fn css_findings_have_their_lines() {
    let r = fixture("broken-css");
    for line in [2, 3, 4, 12] {
        found(&r, "css-refused", "theme.css", line);
    }
    for (code, line) in [
        ("unknown-place", 5),
        ("unknown-variable", 5),
        ("private-class", 6),
        ("important", 6),
        ("unused-variable", 7),
        ("never-matches", 8),
        ("unprefixed-name", 9),
        ("no-reduced-motion", 10),
        ("fixed-height", 11),
    ] {
        found(&r, code, "theme.css", line);
    }
    let near = r
        .findings
        .iter()
        .find(|f| f.code == "unknown-place")
        .unwrap();
    assert_eq!(near.params["near"], "sidebar");
    let private = r
        .findings
        .iter()
        .find(|f| f.code == "private-class" && f.params["name"] == ".pr-composer")
        .unwrap();
    assert_eq!(private.params["ui"], "[data-ui=\"composer-box\"]");
    assert!(codes(&r).is_superset(&BTreeSet::from([
        "one-mode",
        "swatch-mismatch",
        "unused-file"
    ])));
}

#[test]
fn colours_that_cannot_be_read_are_told() {
    let r = fixture("unreadable-colours");
    assert_eq!(r.errors, 0);
    assert!(
        codes(&r).is_superset(&BTreeSet::from([
            "colour-left-out",
            "low-contrast",
            "low-contrast-ring",
            "low-contrast-accent",
            "uncomputed-colour"
        ])),
        "{:?}",
        codes(&r)
    );
    assert_eq!(
        r.uncomputed,
        BTreeSet::from(["oklch(0.6 0.1 250)".to_string()])
    );
    let f = r
        .findings
        .iter()
        .find(|f| {
            f.code == "low-contrast"
                && f.params["name"] == "onAccent"
                && f.mode.as_deref() == Some("light")
        })
        .unwrap();
    assert_eq!(
        (f.mode.as_deref(), f.line, f.params["on"].as_str()),
        (Some("light"), Some(21), "accent")
    );
    // The colour it proposes passes.
    let ink = f.params["suggest"].clone();
    assert!(ink.starts_with('#'), "{ink}");
    // Told what the page shows, the colour is checked like any other.
    let resolved = BTreeMap::from([("oklch(0.6 0.1 250)".to_string(), "#4a7ab5".to_string())]);
    let dir =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("src/user_themes/fixtures/unreadable-colours");
    let again = check::check(&dir, false, &resolved);
    assert!(
        again.uncomputed.is_empty()
            && again
                .findings
                .iter()
                .any(|f| f.code == "low-contrast" && f.params["name"] == "link")
    );
}

#[test]
fn what_cannot_be_read_at_all() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path().join("a");
    put(dir.join("theme.css"), "");
    assert!(codes(&check::check(&dir, false, &Default::default())).contains("no-manifest"));
    put(dir.join("theme.json"), "{\n  \"id\": \"a\",\n}");
    found(
        &check::check(&dir, false, &Default::default()),
        "bad-json",
        "theme.json",
        3,
    );
    put(
        dir.join("theme.json"),
        r##"{"id":"b","name":"B","palettes":[{"id":"p","dark":{}}]}"##,
    );
    assert!(codes(&check::check(&dir, true, &Default::default())).contains("folder-name"));
    put(dir.join("run.exe"), "x");
    put(dir.join("big.png"), &"x".repeat(2 * 1024 * 1024));
    let r = check::check(&dir, false, &Default::default());
    assert!(
        codes(&r).is_superset(&BTreeSet::from([
            "file-refused",
            "large-picture",
            "unused-file"
        ])),
        "{:?}",
        codes(&r)
    );
    assert_eq!(
        codes(&check::check(
            &t.path().join("nothing"),
            false,
            &Default::default()
        )),
        BTreeSet::from(["unreadable"])
    );
}

#[test]
fn the_example_has_nothing_to_report() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/examples/theme-starter");
    let r = check::check(&dir, false, &Default::default());
    assert!(r.findings.is_empty(), "{}", check::render(&r, "en"));
}

/// Three colours are enough: what is worked out from them can be read.
#[test]
fn a_theme_of_three_colours_has_nothing_to_report() {
    for (dark, light) in [
        (
            ("#1b1025", "#f3e8ff", "#f472b6"),
            ("#fff5fa", "#3b0a2a", "#be185d"),
        ),
        (
            ("#002b36", "#b9c4c4", "#2aa198"),
            ("#fdf6e3", "#3d4f55", "#1a6da8"),
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let mode = |c: (&str, &str, &str)| serde_json::json!({ "colors": { "background": c.0, "text": c.1, "accent": c.2 } });
        let theme = serde_json::json!({ "id": "three", "name": "Three", "author": "t", "version": "1.0.0",
            "palettes": [{ "id": "one", "name": "One", "dark": mode(dark), "light": mode(light) }] });
        std::fs::write(dir.path().join("theme.json"), theme.to_string()).unwrap();
        let r = check::check(dir.path(), false, &Default::default());
        assert!(r.findings.is_empty(), "{}", check::render(&r, "en"));
    }
}

/// `scale`: three numbers within bounds, handed on as they are.
#[test]
fn a_theme_may_scale_corners_text_and_motion() {
    let t = tempfile::tempdir().unwrap();
    let with = |scale: &str| {
        let v = manifest("s", "").replacen('{', &format!(r#"{{"scale":{scale},"#), 1);
        put(t.path().join("theme.json"), &v);
        read_source(t.path()).and_then(|f| load(&f))
    };
    let ok = with(r#"{"radius":0,"text":1.1,"motion":0.5}"#).unwrap();
    assert_eq!(ok["scale"], json!({"radius":0,"text":1.1,"motion":0.5}));
    for bad in [
        r#"{"radius":4}"#,
        r#"{"text":2}"#,
        r#"{"motion":-1}"#,
        r#"{"text":"1"}"#,
        r#"{"size":1}"#,
        "1",
    ] {
        assert!(with(bad).unwrap_err().contains("scale"), "{bad}");
    }
}

/// A file made to exhaust the checker is refused like any other.
#[test]
fn deep_nesting_does_not_bring_the_checker_down() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path().join("deep");
    put(
        dir.join("theme.json"),
        &manifest("deep", r#","styles":["a.css"]"#),
    );
    let n = 25_000;
    for css in [
        format!("{}{}", "@media x{".repeat(n), "}".repeat(n)),
        "@media x{".repeat(n),
        format!("{}a{}", "(".repeat(n), ")".repeat(n)),
        "{".repeat(n),
    ] {
        put(dir.join("a.css"), &css);
        let r = check::check(&dir, false, &Default::default());
        assert!(codes(&r).contains("css-refused"), "{:?}", codes(&r));
    }
    let deep = format!("{}{}", "[".repeat(n), "]".repeat(n));
    put(dir.join("theme.json"), &deep);
    assert!(check::check(&dir, false, &Default::default()).errors > 0);
}

/// Every code has its words, in both languages.
#[test]
fn every_code_has_words() {
    let src = include_str!("check.rs").to_string() + include_str!("../user_themes.rs");
    let mut all = BTreeSet::new();
    for call in ["Finding::new(", "bad.add(", "bad.take("] {
        for (i, _) in src.match_indices(call) {
            if let Some(code) = src[i + call.len()..]
                .strip_prefix('"')
                .and_then(|s| s.split_once('"'))
            {
                all.insert(code.0);
            }
        }
    }
    all.extend([
        "bad-radius",
        "bad-colour",
        "low-contrast",
        "low-contrast-ring",
    ]);
    let words = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../app/ui/js/i18n/check.js"),
    )
    .unwrap();
    for code in all {
        for part in ["", ".see", ".fix"] {
            assert_eq!(
                words.matches(&format!("\"ck.{code}{part}\":")).count(),
                2,
                "ck.{code}{part}"
            );
        }
    }
}

/// `hide`: only what can be left out, handed on as it is.
#[test]
fn a_theme_may_leave_features_out() {
    let t = tempfile::tempdir().unwrap();
    let with = |hide: &str| {
        let v = manifest("s", "").replacen('{', &format!(r#"{{"hide":{hide},"#), 1);
        put(t.path().join("theme.json"), &v);
        read_source(t.path()).and_then(|f| load(&f))
    };
    let ok = with(r#"["inspector","images"]"#).unwrap();
    assert_eq!(ok["hide"], json!(["inspector", "images"]));
    let ok = with(r#"["inspector.usage"]"#).unwrap();
    assert_eq!(ok["hide"], json!(["inspector.usage"]));
    for bad in [
        r#"["chat"]"#,
        r#"["settings"]"#,
        r#"["approval"]"#,
        "[1]",
        r#""inspector""#,
    ] {
        assert!(with(bad).unwrap_err().contains("hide"), "{bad}");
    }
}

/// Layout, fonts and pictures of its own: data only, and within bounds.
#[test]
fn a_theme_may_say_layout_fonts_and_pictures() {
    let t = tempfile::tempdir().unwrap();
    put(t.path().join("a.svg"), "<svg/>");
    put(t.path().join("f.woff2"), "x");
    let with = |more: &str| {
        let v = manifest("s", "").replacen('{', &format!("{{{more},"), 1);
        put(t.path().join("theme.json"), &v);
        read_source(t.path()).and_then(|f| load(&f))
    };
    let ok = with(
        r#""layout":{"sidebar":"right","width":900},"fonts":{"code":"Menlo, monospace"},"icons":{"folder":"a.svg"},"logos":{"claude":"a.svg"},"home":"a.svg""#,
    )
    .unwrap();
    assert_eq!(ok["layout"], json!({"sidebar":"right","width":900}));
    for at in ["/icons/folder", "/logos/claude", "/home"] {
        let url = ok.pointer(at).and_then(Value::as_str).unwrap();
        assert!(url.starts_with("data:image/svg+xml;base64,"), "{at}");
    }
    for bad in [
        r#""layout":{"sidebar":"top"}"#,
        r#""layout":{"width":99}"#,
        r#""layout":{"height":600}"#,
        r#""fonts":{"text":"x; } body { display: none"}"#,
        r#""fonts":{"text":"url(f.woff2)"}"#,
        r#""icons":{"folder":"none.svg"}"#,
        r#""icons":{"folder":"../a.svg"}"#,
        r#""icons":{"folder":"https://example.com/a.svg"}"#,
        r#""icons":{"folder":"f.woff2"}"#,
        r#""icons":{"shield-alert":"a.svg"}"#,
        r#""home":1"#,
    ] {
        assert!(with(bad).is_err(), "{bad}");
    }
}

/// What is written with is laid on its ground before it is measured, and one that hides a command isn't used.
#[test]
fn see_through_text_is_left_out() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path().join("a");
    for (mode, bg, text) in [("light", "#ffffff", "rgb(0 0 0 / 8%)"), ("dark", "#0f0f12", "rgb(255 255 255 / 5%)")] {
        put(
            dir.join("theme.json"),
            &format!(r##"{{"id":"a","name":"A","palettes":[{{"id":"p","{mode}":{{"colors":{{"background":"{bg}","text":"{text}","syntaxString":"{text}","accent":"#3355cc","onAccent":"rgb(51 85 204 / 20%)"}}}}}}]}}"##),
        );
        let r = check::check(&dir, false, &Default::default());
        let out: BTreeSet<_> = r.findings.iter().filter(|f| f.code == "colour-left-out").map(|f| f.params["name"].clone()).collect();
        assert_eq!(out, BTreeSet::from(["text", "syntaxString", "onAccent"].map(String::from)), "{mode}");
    }
}
