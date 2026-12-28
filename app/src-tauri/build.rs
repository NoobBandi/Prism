fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        dictate();
    }
    tauri_build::build()
}

/// The dictation program (`dictate/main.swift`), where the bundler looks for it
/// (`externalBin` in tauri.macos.conf.json). With an Xcode before 26 it still
/// compiles, and says that dictation isn't available.
fn dictate() {
    use std::process::Command;
    const SOURCE: &str = "dictate/main.swift";
    println!("cargo:rerun-if-changed={SOURCE}");
    let triple = std::env::var("TARGET").unwrap();
    let arch = if triple.starts_with("aarch64") { "arm64" } else { "x86_64" };
    let out = format!("binaries/prism-dictate-{triple}");
    println!("cargo:rerun-if-changed={out}");
    std::fs::create_dir_all("binaries").unwrap();
    let done = Command::new("xcrun")
        .args(["--sdk", "macosx", "swiftc", "-O", "-swift-version", "5", "-target", &format!("{arch}-apple-macos13.0"), SOURCE, "-o", &out])
        .status();
    assert!(done.is_ok_and(|s| s.success()), "swiftc could not build {SOURCE}");
}
