//! Whisper на iPhone. Всё, что на Android делает MainActivity.kt / MediaService.kt, здесь — в Swift
//! (ios/Sources/WhisperPlugin.swift): звук в фоне (AVAudioSession), «что играет» на экране блокировки и в
//! Пункте управления, кнопки наушников и машины, пауза при отключении наушников, смена сети.
//! Своих команд у Rust-части нет: invoke("plugin:whisper-ios|media") уходит прямо в Swift.
//! На остальных системах плагин пустой — его можно подключать без cfg.
use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_whisper_ios);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("whisper-ios")
        .setup(|_app, _api| {
            #[cfg(target_os = "ios")]
            _api.register_ios_plugin(init_plugin_whisper_ios)?;
            Ok(())
        })
        .build()
}
