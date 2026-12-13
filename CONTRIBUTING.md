# Contributing to PS5 Game Launcher

Thank you for your interest in improving PS5 Game Launcher.

## Pull Request Policy: Bug Fixes Only

**Pull requests are accepted for bug fixes only. Please do not submit UI changes, layout tweaks, visual redesigns, or new UI features.**

This project aims to stay as close as possible to the real PS5 interface, animations, and user experience. Unsolicited UI changes, custom visual effects, or large multi-feature PRs will be closed.

### What we accept in PRs
- Focused **bug fixes** (crashes, game launching/switching issues, controller/overlay fixes, store scanner bugs, memory/performance regressions, etc.).
- Small, targeted **translation fixes** for existing locale files (`renderer/js/locales/`).

### Before opening a pull request
1. **Keep it focused:** Fix one clear bug per PR against the latest `main` branch.
2. **Do not change the UI:** Keep existing layouts, styles, animations, dialogs, and navigation behavior intact unless directly required to fix a broken bug.
3. **Test on the Rust (Tauri) build:** Releases ship the Tauri build (`npm run rust`), not Electron. Make sure any new IPC or frontend change works in `src-tauri/` and `renderer/js/bridge.js`, and run `cargo test --manifest-path src-tauri/Cargo.toml`.
4. **Want to suggest a feature or UI idea?** Open an [Issue](https://github.com/arisqz/PS5-GameLauncher/issues) to discuss it first instead of opening a PR.
