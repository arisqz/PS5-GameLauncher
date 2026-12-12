# Windows enhancements: source review

This source snapshot is based on the official 2.0.0 release. There is no
executable, archival source ZIP, or old development history to download.
The latest main branch has overlapping changes that need integration and
Windows runtime testing before merging.

- **Visuals and input:** Orbit Glow 2.0 with shape-aware focus, local background
  colors and a comet-like keyboard/controller transition. The in-game control
  center has its own animation, dimming and effect quality.
- **Game flow:** launch/return/resume transitions, first-card prewarming,
  resource-saving effects lifecycle, a borderless default (games can override
  it), and opt-in session notifications.
- **Trailers:** per-game selection, playback controls and a cache; freeze and
  resume from the same position across the game options menu; cached
  lower-resolution copies in Balanced and Performance modes when FFmpeg
  is available. Originals remain unchanged. Video wallpapers are not
  transcoded; heavy background videos can still cause stutter.
- **Settings and audio:** reorganized settings, visual preference backups,
  15 UI languages (native review needed for new translations), theme music
  crossfades, and optional menu audio.

## Included synthesized menu audio

Six background tracks and ten navigation sounds are included under
renderer/sounds/generated. Existing sounds are still the default. To verify
the published sounds without replacing them, use Python 3 with NumPy and
SciPy plus FFmpeg with libvorbis on PATH:

    python scripts/generate-menu-audio.py --output regenerated-menu-audio

The script synthesizes six background tracks and ten navigation tones, then
writes a local manifest. No downloaded or recorded audio is required.
Use a separate directory, as shown, for reproduction checks.

## Optional original startup audio

For a local test, Python 3.11+ can prepare a sidecar from the official Windows
x64 2.0.0 portable release. Supply the ZIP you already obtained from the
upstream Releases page and the folder containing the built launcher:

    python scripts/import-startup-audio.py "PS5-Game-Launcher-2.0.0-win-x64.zip" "path/to/launcher"

This verifies the ZIP hash and copies only the three startup files and the
original loop and gain metadata. It does not fetch, embed, or redistribute
the original system audio.

## Updates

The official updater and release source are unchanged. Automatic update
checks default to on for new profiles. Existing installations keep their
saved setting; change it under Settings > System > System Software.
