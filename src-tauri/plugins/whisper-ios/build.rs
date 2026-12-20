// Команды Swift-части (ios/Sources/WhisperPlugin.swift). Из них tauri-plugin делает разрешения allow-<команда>
const COMMANDS: &[&str] = &["media", "haptic"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).ios_path("ios").build();
}
