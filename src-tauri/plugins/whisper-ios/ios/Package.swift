// swift-tools-version:5.3
// Swift-часть плагина whisper-ios. Пакет Tauri (.tauri/tauri-api) кладёт рядом сама сборка (tauri-plugin)
import PackageDescription

let package = Package(
    name: "tauri-plugin-whisper-ios",
    platforms: [
        .macOS(.v10_13),
        .iOS(.v13),
    ],
    products: [
        .library(name: "tauri-plugin-whisper-ios", type: .static, targets: ["tauri-plugin-whisper-ios"]),
    ],
    dependencies: [
        .package(name: "Tauri", path: "../.tauri/tauri-api"),
    ],
    targets: [
        .target(
            name: "tauri-plugin-whisper-ios",
            dependencies: [.byName(name: "Tauri")],
            path: "Sources"
        ),
    ]
)
