// Prevents an additional console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Started by ssh as its SSH_ASKPASS (see prism_engine::ssh::askpass):
    // answer through the running Prism and exit, before any window opens.
    if let Some(code) = prism_bridge::askpass_helper() {
        std::process::exit(code);
    }
    prism_app_lib::run()
}
