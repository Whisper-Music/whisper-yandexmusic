// Whisper на iPhone — то, что на Android делают MainActivity.kt и MediaService.kt:
//  * звук не замолкает в фоне и при беззвучном режиме: сессия AVAudioSession «playback»
//    (и UIBackgroundModes = audio в Info.plist — без него iOS усыпит приложение);
//  * «что играет» — на экран блокировки, в Пункт управления, на часы и в CarPlay/магнитолу (MPNowPlayingInfoCenter);
//  * кнопки там же, на наушниках и в машине (MPRemoteCommandCenter) → window.whisperMediaAction(…), как на Android;
//  * звонок, Siri, будильник: пауза сама (WebKit), а после — продолжаем, если iOS разрешает (shouldResume);
//  * наушники / Bluetooth отключились — пауза ("noisy", как на Android), подключились — window.whisperAudioRoute();
//  * сменилась сеть — window.whisperNetChanged(); ушли в фон / вернулись — window.whisperBg(true|false).
// Страница зовёт invoke("plugin:whisper-ios|media", { json }) — тот же JSON, что WhisperAndroid.media(json).
import AVFoundation
import MediaPlayer
import Network
import SwiftRS
import Tauri
import UIKit
import WebKit

class MediaArgs: Decodable {
    let json: String
}

class HapticArgs: Decodable {
    let kind: String?
}

class WhisperPlugin: Plugin {
    private weak var web: WKWebView?
    private let net = NWPathMonitor()
    private var netFirst = true
    private var info: [String: Any] = [:]
    private var coverUrl = ""
    private var coverTask: URLSessionDataTask?

    @objc public override func load(webview: WKWebView) {
        web = webview
        // свайп от края — «Назад» в истории WebView: у приложения своя навигация (window.whisperBack), историю не трогаем
        webview.allowsBackForwardNavigationGestures = false
        // под «чёлкой» и полосой «Домой» отступы считает страница (env(safe-area-inset-*)), прокрутку WebView не сдвигаем
        webview.scrollView.contentInsetAdjustmentBehavior = .never
        webview.scrollView.bounces = false
        session()
        commands()
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(interrupted(_:)), name: AVAudioSession.interruptionNotification, object: nil)
        nc.addObserver(self, selector: #selector(routeChanged(_:)), name: AVAudioSession.routeChangeNotification, object: nil)
        nc.addObserver(self, selector: #selector(mediaReset(_:)), name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
        nc.addObserver(self, selector: #selector(toBg), name: UIApplication.didEnterBackgroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(toFg), name: UIApplication.willEnterForegroundNotification, object: nil)
        net.pathUpdateHandler = { [weak self] _ in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if self.netFirst { self.netFirst = false; return }      // первое сообщение — текущая сеть, не смена
                self.js("window.whisperNetChanged && window.whisperNetChanged()")
            }
        }
        net.start(queue: DispatchQueue.global(qos: .utility))
    }

    // ---------- звук ----------
    private func session() {
        let s = AVAudioSession.sharedInstance()
        do {
            // музыка: играет при беззвучном режиме и в фоне; AirPlay и Bluetooth A2DP (не «гарнитура» — та хуже звучит)
            try s.setCategory(.playback, mode: .default, policy: .longFormAudio, options: [])
            try s.setActive(true)
        } catch {
            try? s.setCategory(.playback)
            try? s.setActive(true)
        }
        UIApplication.shared.beginReceivingRemoteControlEvents()
    }

    @objc private func mediaReset(_ n: Notification) {
        session()
        apply()
    }

    @objc private func interrupted(_ n: Notification) {
        guard let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .ended {
            try? AVAudioSession.sharedInstance().setActive(true)
            let opt = (n.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0
            if AVAudioSession.InterruptionOptions(rawValue: opt).contains(.shouldResume) {
                action("play", from: "ios:interruption")
            }
        }
    }

    @objc private func routeChanged(_ n: Notification) {
        guard let raw = n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw) else { return }
        DispatchQueue.main.async {
            switch reason {
            case .oldDeviceUnavailable:
                // выдернули наушники / отключилась машина — как ACTION_AUDIO_BECOMING_NOISY на Android
                self.action("pause", from: "noisy")
            case .newDeviceAvailable:
                self.js("window.whisperAudioRoute && window.whisperAudioRoute()")
            default:
                break
            }
        }
    }

    @objc private func toBg() { js("window.whisperBg && window.whisperBg(true)") }
    @objc private func toFg() {
        try? AVAudioSession.sharedInstance().setActive(true)
        js("window.whisperBg && window.whisperBg(false)")
    }

    // ---------- кнопки экрана блокировки, наушников, машины ----------
    private func commands() {
        let c = MPRemoteCommandCenter.shared()
        c.playCommand.addTarget { [weak self] _ in self?.action("play", from: "ios:remote"); return .success }
        c.pauseCommand.addTarget { [weak self] _ in self?.action("pause", from: "ios:remote"); return .success }
        c.togglePlayPauseCommand.addTarget { [weak self] _ in
            let playing = (self?.info[MPNowPlayingInfoPropertyPlaybackRate] as? Double ?? 0) > 0
            self?.action(playing ? "pause" : "play", from: "ios:remote")
            return .success
        }
        c.nextTrackCommand.addTarget { [weak self] _ in self?.action("next", from: "ios:remote"); return .success }
        c.previousTrackCommand.addTarget { [weak self] _ in self?.action("prev", from: "ios:remote"); return .success }
        c.changePlaybackPositionCommand.addTarget { [weak self] e in
            guard let e = e as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            self?.action("seek", pos: Int(e.positionTime * 1000), from: "ios:remote")
            return .success
        }
        // перемотка ±15 с не нужна: вместо неё — «следующий / предыдущий»
        c.skipForwardCommand.isEnabled = false
        c.skipBackwardCommand.isEnabled = false
        c.stopCommand.addTarget { [weak self] _ in self?.action("pause", from: "ios:remote"); return .success }
    }

    private func action(_ a: String, pos: Int? = nil, from: String) {
        let p = pos.map(String.init) ?? "null"
        js("window.whisperMediaAction && window.whisperMediaAction('\(a)', \(p), '\(from)')")
    }

    private func js(_ s: String) {
        DispatchQueue.main.async { self.web?.evaluateJavaScript(s, completionHandler: nil) }
    }

    // ---------- «что играет» ----------
    // { title, artist, album, cover, duration (мс), position (мс), playing }
    @objc public func media(_ invoke: Invoke) throws {
        let args = try invoke.parseArgs(MediaArgs.self)
        guard let data = args.json.data(using: .utf8),
              let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            invoke.reject("плохой JSON")
            return
        }
        DispatchQueue.main.async {
            let title = o["title"] as? String ?? ""
            if title.isEmpty {
                self.info = [:]
                self.coverUrl = ""
                MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
                return
            }
            let playing = o["playing"] as? Bool ?? false
            var i: [String: Any] = [
                MPMediaItemPropertyTitle: title,
                MPMediaItemPropertyArtist: o["artist"] as? String ?? "",
                MPMediaItemPropertyAlbumTitle: o["album"] as? String ?? "",
                MPMediaItemPropertyPlaybackDuration: (o["duration"] as? Double ?? 0) / 1000,
                MPNowPlayingInfoPropertyElapsedPlaybackTime: (o["position"] as? Double ?? 0) / 1000,
                MPNowPlayingInfoPropertyPlaybackRate: playing ? 1.0 : 0.0,
                MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
                MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
            ]
            let cover = o["cover"] as? String ?? ""
            if cover == self.coverUrl, let art = self.info[MPMediaItemPropertyArtwork] { i[MPMediaItemPropertyArtwork] = art }
            self.info = i
            // пауза / игра для iOS — по PlaybackRate (playbackState у MPNowPlayingInfoCenter есть только на macOS)
            self.apply()
            if cover != self.coverUrl { self.loadCover(cover) }
        }
        invoke.resolve()
    }

    private func apply() {
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info.isEmpty ? nil : info
    }

    // обложка — только с Яндекса (как картинки на странице: safeUrl в main.js)
    private func loadCover(_ s: String) {
        coverUrl = s
        coverTask?.cancel()
        guard let u = URL(string: s), u.scheme == "https",
              let host = u.host, host.hasSuffix(".yandex.net") || host.hasSuffix(".yandex.ru") else { return }
        coverTask = URLSession.shared.dataTask(with: u) { [weak self] data, _, _ in
            guard let data = data, let img = UIImage(data: data) else { return }
            DispatchQueue.main.async {
                guard let self = self, self.coverUrl == s, !self.info.isEmpty else { return }
                self.info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: img.size) { _ in img }
                self.apply()
            }
        }
        coverTask?.resume()
    }

    // ---------- отклик ----------
    // лёгкий «щелчок» на лайк, переключение раздела и т. п.: kind = light | medium | success | select
    @objc public func haptic(_ invoke: Invoke) throws {
        let kind = (try? invoke.parseArgs(HapticArgs.self))?.kind ?? "light"
        DispatchQueue.main.async {
            switch kind {
            case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
            case "select": UISelectionFeedbackGenerator().selectionChanged()
            case "medium": UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            default: UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }
        }
        invoke.resolve()
    }
}

@_cdecl("init_plugin_whisper_ios")
func initPlugin() -> Plugin {
    return WhisperPlugin()
}
