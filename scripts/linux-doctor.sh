#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Run as the desktop user with the launcher open. No input events, raw IDs,
# microphone data or settings are collected. Nothing is installed or changed.
set -u
export LC_ALL=C
printf 'Desktop=%s Session=%s Kernel=%s\n' "${XDG_CURRENT_DESKTOP:-unknown}" "${XDG_SESSION_TYPE:-unknown}" "$(uname -r)"
if [[ -n ${HYPRLAND_INSTANCE_SIGNATURE:-} ]] && command -v hyprctl >/dev/null && command -v python3 >/dev/null; then
    # Keep display geometry and timing, omit names, serials and workspaces.
    timeout 2s hyprctl -j monitors 2>/dev/null | python3 -c '
import json, sys
try:
    for m in json.load(sys.stdin):
        print("Monitor", *(f"{k}={m[k]}" for k in ("width","height","refreshRate","scale","focused","vrr") if type(m.get(k)) in (int,float,bool)))
except (ValueError,TypeError):
    print("Display timing unavailable")'
fi
if command -v pacman >/dev/null; then
    for package in webkit2gtk-4.1 libmanette gst-plugins-base gst-plugins-good gst-libav pipewire-pulse wireplumber; do
        pacman -Q "$package" 2>/dev/null || echo "$package not installed"
    done
fi
if command -v gst-inspect-1.0 >/dev/null; then
    for plugin in autoaudiosink pulsesink audioconvert audioresample wavparse oggdemux vorbisdec; do
        if gst-inspect-1.0 "$plugin" >/dev/null 2>&1; then echo "$plugin present"; else echo "$plugin missing"; fi
    done
fi
# A stalled output can answer "info" but block forever listing sinks.
audio_query() {
    timeout -k 1s 3s "$@" || echo "Audio query failed or timed out ($1 $2)" >&2
}
if command -v pactl >/dev/null && timeout -k 1s 3s pactl info >/dev/null 2>&1; then
    default_sink=$(audio_query pactl get-default-sink)
    audio_query pactl list short sinks | awk -v selected="$default_sink" '{ print "Sink", $1, $NF, ($2==selected?"default":""), ($2=="auto_null"?"dummy":"") }'
    audio_query pactl get-sink-mute @DEFAULT_SINK@
    audio_query pactl get-sink-volume @DEFAULT_SINK@ | head -1
    audio_query pactl list short sink-inputs | awk '{print "Stream", $1, "to sink", $2, $NF}'
else
    echo 'PulseAudio compatibility server or pactl unavailable'
fi
if command -v wpctl >/dev/null; then audio_query wpctl get-volume @DEFAULT_AUDIO_SINK@; fi
if command -v pw-top >/dev/null; then
    # A healthy launcher stream can still feed a failing device. Show both
    # counters without printing device names, other apps or media titles.
    audio_query pw-top -b -n 2 | awk -v sink="${default_sink:-}" '
        $1=="S" && $2=="ID" {frame++; next}
        frame==2 && $9 ~ /^[0-9]+$/ && ($NF=="ps5-game-launcher" || (sink!="" && $NF==sink)) {
            print ($NF==sink?"Default output":"Launcher stream"), $2, "quantum", $3, "rate", $4, "errors", $9
        }'
fi
if [[ ! -c /dev/uinput ]]; then
    echo 'Virtual controller: uinput missing'
elif [[ -w /dev/uinput ]]; then
    echo 'Virtual controller: uinput writable'
else
    echo 'Virtual controller: uinput permission required'
fi
count=0
for device in /dev/input/event*; do
    [[ -c "$device" ]] || continue
    udevadm info --query=property --name="$device" 2>/dev/null | grep -qx 'ID_INPUT_JOYSTICK=1' || continue
    ((count+=1))
    access=denied
    [[ -r "$device" ]] && access=readable
    kind=gamepad
    if grep -q '^PS5GL Virtual ' "/sys/class/input/${device##*/}/device/name" 2>/dev/null; then
        kind=launcher-virtual
    fi
    printf 'Gamepad %s %s %s\n' "$device" "$access" "$kind"
    if [[ -w "$device" ]]; then echo 'Gamepad write access available'; else echo 'Gamepad write access unavailable'; fi
    # Capabilities only, no device names, input events or button presses.
    caps="/sys/class/input/${device##*/}/device/capabilities"
    if [[ -r "$caps/abs" && -r "$caps/key" ]] && command -v python3 >/dev/null; then
        python3 - "$caps" <<'PY'
import sys
from pathlib import Path
def bits(file):
    words = (Path(sys.argv[1]) / file).read_text().split()
    return sum(int(word, 16) << (64*i) for i, word in enumerate(reversed(words)))
try:
    print("D-pad capabilities", "hatXY=" + str((bits("abs") >> 16) & 3 == 3),
          "buttons=" + str((bits("key") >> 0x220) & 15 == 15))
except (OSError, ValueError):
    print("Gamepad capabilities unavailable")
PY
    fi
done
if ((count == 0)); then echo 'No gamepad event device classified by udev'; fi
