> [!IMPORTANT]
> **Pull requests are accepted for bug fixes only.**
> Please do **not** submit UI changes, layout/style changes, or new UI features — those will be closed. If you have a feature idea, please open an Issue instead.

## Bug Fixed
Describe the bug this PR fixes and the steps to reproduce it.

## What Changed
Summarize the root cause and your fix.

## Checklist
- [ ] This PR is a focused **bug fix** (no UI changes, redesigns, or bundled features).
- [ ] Based on the latest `main` branch with no merge conflicts.
- [ ] Tested on the **Rust (Tauri)** build (`npm run rust`), not only Electron.
- [ ] `cargo test --manifest-path src-tauri/Cargo.toml` passes (if Rust files were touched).
