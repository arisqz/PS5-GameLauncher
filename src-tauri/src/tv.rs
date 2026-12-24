// SPDX-License-Identifier: AGPL-3.0-only
//! Only the TV WebView2 environment can load extensions. Pin both release and digest.
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

// The in-game overlay is a separate webview. Only the main window owns
// the TV session, never add it to the process monitor's running games.
pub static OPEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub const AGENT: &str = "Mozilla/5.0 (PS4; Leanback Shell) Cobalt/24.lts.13.1032728-gold v8/8.8.278.8-jit gles Starboard/14";
// Chromium accepts unknown MIME parameters. YouTube TV tests for meaningful
// width, height, frame-rate, bitrate, EOTF and codec-option support with
// impossible sentinel probes (width=99999, height=99999, framerate=9999, etc.).
// Passing those probes caps playback at 1080p and disables 60 fps / 4K variants.
// Validate the extended parameters while preserving real codec checks.
pub const TV_COMPAT: &str = include_str!("youtube-tv.js");

const VERSION: &str = "2026.1223.54";
const HASH: &str = "aafc18859c7945eb4d1c93d6833c2e8f97a9328867b6dc0105eff4cd9235bef7";
static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub async fn extension(app: &tauri::AppHandle) -> Option<PathBuf> {
    let _lock = INSTALL.lock().await;
    let base = crate::launcher(app).dirs.data.join("TVFilters");
    let path = base.join(VERSION);
    if path.join("manifest.json").is_file() {
        return Some(path);
    }
    let url = format!("https://github.com/uBlockOrigin/uBOL-home/releases/download/{VERSION}/uBOLite_{VERSION}.edge.zip");
    let mut response = reqwest::Client::new()
        .get(url)
        .header("User-Agent", "PS5GameLauncher-TV")
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > 25_000_000 {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    tauri::async_runtime::spawn_blocking(move || unpack(&base, &bytes))
        .await
        .ok()?
}

fn unpack(base: &Path, bytes: &[u8]) -> Option<PathBuf> {
    if format!("{:x}", Sha256::digest(bytes)) != HASH {
        return None;
    }
    std::fs::create_dir_all(base).ok()?;
    let staging = base.join(format!("{VERSION}-{}.tmp", std::process::id()));
    std::fs::create_dir(&staging).ok()?;
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).ok()?;
    zip.extract(&staging).ok()?;
    if !staging.join("manifest.json").is_file() {
        return None;
    }
    let path = base.join(VERSION);
    std::fs::rename(staging, &path).ok()?;
    Some(path)
}

#[test]
fn rejects_unverified_filter_bundle() {
    assert!(unpack(Path::new("."), b"untrusted").is_none());
}

#[cfg(test)]
#[test]
#[ignore = "Requires WebView2 and the pinned extension release under dist/rust"]
fn webview_tv_runtime() {
    use std::sync::mpsc;
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::{
        CreateCoreWebView2ControllerCompletedHandler,
        CreateCoreWebView2EnvironmentCompletedHandler, Error,
        ProfileAddBrowserExtensionCompletedHandler,
    };
    use windows::core::{Interface, HSTRING, PCWSTR};
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::WindowsAndMessaging::*;
    let dist = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("dist/rust");
    let bytes = std::fs::read(dist.join(format!("uBOLite-{VERSION}.edge.zip"))).unwrap();
    let base = dist.join(format!("tv-test-{}", std::process::id()));
    let extension = unpack(&base, &bytes).unwrap();
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().unwrap();
        let parent = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            windows::core::w!("STATIC"),
            PCWSTR::null(),
            WS_OVERLAPPEDWINDOW,
            0,
            0,
            1280,
            720,
            None,
            None,
            None,
            None,
        )
        .unwrap();
        let (tx, rx) = mpsc::channel();
        CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| {
                let options = webview2_com::CoreWebView2EnvironmentOptions::default();
                options.set_are_browser_extensions_enabled(true);
                let options: ICoreWebView2EnvironmentOptions = options.into();
                CreateCoreWebView2EnvironmentWithOptions(
                    PCWSTR::null(),
                    &HSTRING::from(base.join("data").as_os_str()),
                    &options,
                    &handler,
                )
                .map_err(Error::WindowsError)
            }),
            Box::new(move |err, env| {
                err?;
                tx.send(env).unwrap();
                Ok(())
            }),
        )
        .unwrap();
        let env = rx
            .recv()
            .unwrap()
            .unwrap()
            .cast::<ICoreWebView2Environment10>()
            .unwrap();
        let (tx, rx) = mpsc::channel();
        CreateCoreWebView2ControllerCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| {
                let opts = env.CreateCoreWebView2ControllerOptions()?;
                opts.SetProfileName(windows::core::w!("tv-p1"))?;
                env.CreateCoreWebView2ControllerWithOptions(parent, &opts, &handler)
                    .map_err(Error::WindowsError)
            }),
            Box::new(move |err, c| {
                err?;
                tx.send(c).unwrap();
                Ok(())
            }),
        )
        .unwrap();
        let ctl = rx.recv().unwrap().unwrap();
        let core = ctl.CoreWebView2().unwrap();
        let profile = core
            .cast::<ICoreWebView2_13>()
            .unwrap()
            .Profile()
            .unwrap()
            .cast::<ICoreWebView2Profile7>()
            .unwrap();
        let (tx, rx) = mpsc::channel();
        ProfileAddBrowserExtensionCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| {
                profile
                    .AddBrowserExtension(&HSTRING::from(extension.as_os_str()), &handler)
                    .map_err(Error::WindowsError)
            }),
            Box::new(move |err, e| {
                err?;
                tx.send(e).unwrap();
                Ok(())
            }),
        )
        .unwrap();
        let mut enabled = windows::core::BOOL::default();
        rx.recv().unwrap().unwrap().IsEnabled(&mut enabled).unwrap();
        assert!(enabled.as_bool());
        println!("uBlock Origin Lite installed and enabled");
        if std::env::var_os("PS5GL_TEST_TV_LOAD").is_some() {
            let video = std::env::var("PS5GL_TEST_TV_VIDEO").ok();
            if let Some(id) = &video {
                assert!(
                    id.len() == 11
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                );
            }
            ctl.SetBounds(windows::Win32::Foundation::RECT {
                left: 0,
                top: 0,
                right: 1920,
                bottom: 1080,
            })
            .unwrap();
            ctl.SetIsVisible(true).unwrap();
            core.cast::<ICoreWebView2_8>()
                .unwrap()
                .SetIsMuted(true)
                .unwrap();
            core.Settings()
                .unwrap()
                .cast::<ICoreWebView2Settings2>()
                .unwrap()
                .SetUserAgent(&HSTRING::from(AGENT))
                .unwrap();
            let url = match video.as_deref() {
                Some(id) => format!("https://www.youtube.com/tv#/watch?v={id}"),
                None => "https://www.youtube.com/tv".to_string(),
            };
            {
                let view = core.clone();
                webview2_com::AddScriptToExecuteOnDocumentCreatedCompletedHandler::wait_for_async_operation(
                    Box::new(move |handler|view.AddScriptToExecuteOnDocumentCreated(&HSTRING::from(TV_COMPAT),&handler).map_err(Error::WindowsError)),
                    Box::new(move |err,_|{err?;Ok(())})).unwrap();
            }
            let mut verified = false;
            core.Navigate(&HSTRING::from(url.as_str())).unwrap();
            let start = std::time::Instant::now();
            let mut last = String::new();
            while start.elapsed().as_secs() < 22 {
                let mut msg = MSG::default();
                while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                std::thread::sleep(std::time::Duration::from_millis(300));
                let (tx, rx) = mpsc::channel();
                let view = core.clone();
                // This optional check runs only in the isolated, muted test profile.
                // With a video fixture, use the public guest UI and select 4K (or 1080p).
                let script = r#"(() => {
                    const id = __TEST_VIDEO__;
                    if (!document.querySelector('ytlr-app')) return false;
                    if (MediaSource.isTypeSupported('video/webm; codecs="vp9"; framerate=9999')) return false;
                    if (MediaSource.isTypeSupported('video/webm; codecs="vp9"; width=99999')) return false;
                    if (!id) return true;
                    if (document.body.classList.contains('WEB_PAGE_TYPE_ACCOUNT_SELECTOR')) {
                        const guest = Array.from(document.querySelectorAll('*'))
                          .find(x => x.childElementCount === 0 && ['Guest', 'Watch as guest'].includes(x.innerText?.trim()));
                        if (guest) {
                            const r = guest.getBoundingClientRect();
                            for (const type of ['mousemove','mousedown','mouseup','click']) {
                                guest.dispatchEvent(new MouseEvent(type, {bubbles:true, clientX:r.x+5, clientY:r.y+5}));
                            }
                        }
                        return guest ? 'guest' : 'account selector';
                    }
                    if (!window.testStarted && location.hash !== '/watch?v=' + id && document.body.className.includes('WEB_PAGE_TYPE_')) {
                        window.testStarted = true;
                        location.hash = '/watch?v=' + id;
                    }
                    const player = Array.from(document.querySelectorAll('div,ytlr-player,ytlr-watch-page'))
                      .find(el => el.getAvailableQualityLevels);
                    const levels = player?.getAvailableQualityLevels?.();
                    const v = document.querySelector('video');
                    if (!v?.videoHeight || !levels?.includes('hd1080')) return [document.activeElement?.tagName,levels,v?.videoHeight];
                    if (!window.testSelected) {
                        window.testSelected = true;
                        const want = levels.includes('hd2160') ? 'hd2160' : 'hd1080';
                        player.setPlaybackQualityRange?.(want, want);
                        player.setPlaybackQuality?.(want);
                    }
                    const wantH = levels.includes('hd2160') ? 2160 : 1080;
                    const wantW = levels.includes('hd2160') ? 3840 : 1920;
                    if (v.videoHeight !== wantH || v.videoWidth !== wantW || !v.currentTime) return [v.videoWidth,v.videoHeight,levels];
                    const frames = v.getVideoPlaybackQuality().totalVideoFrames;
                    const start = window.testSample ??= { t:v.currentTime, frames };
                    const elapsed = v.currentTime - start.t;
                    if (elapsed < 3) return false;
                    return Math.round((frames - start.frames) / elapsed);
                })()"#.replace("__TEST_VIDEO__", &serde_json::to_string(&video).unwrap());
                webview2_com::ExecuteScriptCompletedHandler::wait_for_async_operation(
                    Box::new(move |handler| {
                        view.ExecuteScript(&HSTRING::from(script.as_str()), &handler)
                            .map_err(Error::WindowsError)
                    }),
                    Box::new(move |err, reply| {
                        err?;
                        tx.send(reply).unwrap();
                        Ok(())
                    }),
                )
                .unwrap();
                let result = rx.recv().unwrap();
                if result != last {
                    println!("Playback {result}");
                }
                last = result;
                if video.is_none() && last == "true" {
                    verified = true;
                    break;
                }
                if video.is_some() && matches!(last.parse::<u32>(), Ok(58..=62)) {
                    println!("TV playback verified at {last} fps");
                    verified = true;
                    break;
                }
            }
            assert!(verified, "TV runtime check failed, last result {last}");
        }
        ctl.Close().unwrap();
        DestroyWindow(parent).unwrap();
    }
}
