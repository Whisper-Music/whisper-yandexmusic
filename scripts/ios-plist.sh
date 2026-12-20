#!/usr/bin/env bash
# iPhone: дописать в Info.plist, созданный `tauri ios init`, то, без чего музыка не играет в фоне и не открываются
# ссылки whisper://. Tauri и сам сливает src-tauri/Info.ios.plist, но если какая-то версия CLI этого не сделает —
# фоновой музыки не будет, а заметить это можно только на телефоне. Повторный запуск ничего не портит.
#   bash scripts/ios-plist.sh            (из корня репозитория, на macOS, после `tauri ios init`)
set -euo pipefail
pb=/usr/libexec/PlistBuddy
plist=$(find src-tauri/gen/apple -maxdepth 2 -name Info.plist -path '*_iOS/*' | head -n1)
[ -n "$plist" ] || { echo "::error::Info.plist не найден — сначала tauri ios init"; exit 1; }
echo "Info.plist: $plist"

# фоновый звук
if ! $pb -c "Print :UIBackgroundModes" "$plist" 2>/dev/null | grep -q audio; then
  $pb -c "Add :UIBackgroundModes array" "$plist" 2>/dev/null || true
  $pb -c "Add :UIBackgroundModes:0 string audio" "$plist"
fi

# схема whisper://
if ! $pb -c "Print :CFBundleURLTypes" "$plist" 2>/dev/null | grep -q whisper; then
  $pb -c "Add :CFBundleURLTypes array" "$plist" 2>/dev/null || true
  n=$($pb -c "Print :CFBundleURLTypes" "$plist" | grep -c "Dict {" || true)
  $pb -c "Add :CFBundleURLTypes:$n dict" "$plist"
  $pb -c "Add :CFBundleURLTypes:$n:CFBundleURLName string music.whisper.yandex" "$plist"
  $pb -c "Add :CFBundleURLTypes:$n:CFBundleURLSchemes array" "$plist"
  $pb -c "Add :CFBundleURLTypes:$n:CFBundleURLSchemes:0 string whisper" "$plist"
fi

$pb -c "Delete :ITSAppUsesNonExemptEncryption" "$plist" 2>/dev/null || true
$pb -c "Add :ITSAppUsesNonExemptEncryption bool false" "$plist"

plutil -lint "$plist"
$pb -c "Print :UIBackgroundModes" "$plist"
