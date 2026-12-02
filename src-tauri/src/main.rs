// Release builds are GUI-subsystem apps on Windows, so no console window opens beside Flux.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Err(err) = flux_tauri_lib::run() {
        eprintln!("Flux failed to start: {err}");
        std::process::exit(1);
    }
}
