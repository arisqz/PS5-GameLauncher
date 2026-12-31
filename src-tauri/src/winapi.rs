//! Windows shell bits the library needs: reading .lnk shortcuts (what
//! Electron's shell.readShortcutLink did) and an executable's icon as PNG
//! (what app.getFileIcon did). Both are called from blocking threads.

use std::{ffi::c_void, path::Path};
use windows::core::{Interface, HSTRING};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetObjectW, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
};
use windows::Win32::Storage::FileSystem::WIN32_FIND_DATAW;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, STGM_READ};
use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};
use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};

pub struct Shortcut {
    pub target: String,
    pub args: String,
    pub cwd: String,
}

fn from_wide(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

/// COM for the current (blocking) thread, undone when dropped.
struct Com(bool);
impl Com {
    fn init() -> Self {
        Com(unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok())
    }
}
impl Drop for Com {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

pub fn read_shortcut(path: &Path) -> Option<Shortcut> {
    let _com = Com::init();
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
        let file: IPersistFile = link.cast().ok()?;
        file.Load(&HSTRING::from(path.as_os_str()), STGM_READ).ok()?;
        let mut target = [0u16; 1024];
        let mut fd = WIN32_FIND_DATAW::default();
        let _ = link.GetPath(&mut target, &mut fd, 0);
        let mut args = [0u16; 4096];
        let _ = link.GetArguments(&mut args);
        let mut cwd = [0u16; 1024];
        let _ = link.GetWorkingDirectory(&mut cwd);
        Some(Shortcut { target: from_wide(&target), args: from_wide(&args), cwd: from_wide(&cwd) })
    }
}

/// Retarget the existing Windows shortcut while retaining its arguments and properties.
pub fn retarget_shortcut(path: &Path, target: &str, cwd: &str) -> windows::core::Result<()> {
    let _com = Com::init();
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        let file: IPersistFile = link.cast()?;
        file.Load(&HSTRING::from(path.as_os_str()), STGM_READ)?;
        link.SetPath(&HSTRING::from(target))?;
        link.SetWorkingDirectory(&HSTRING::from(cwd))?;
        file.Save(&HSTRING::from(path.as_os_str()), true)
    }
}

/// The executable's icon as a PNG, as Electron's app.getFileIcon(file, { size: 'large' })
/// gave it: 48 x 48 (the shell's 32 x 32 one when that can't be had).
pub fn exe_icon_png(path: &Path) -> Option<Vec<u8>> {
    use windows::Win32::UI::Shell::SHDefExtractIconW;
    let _com = Com::init();
    unsafe {
        let mut icon = HICON::default();
        let size = 48u32 | (16u32 << 16);
        if SHDefExtractIconW(&HSTRING::from(path.as_os_str()), 0, 0, Some(&mut icon), None, size).is_ok() && !icon.is_invalid() {
            let png = icon_to_png(icon);
            let _ = DestroyIcon(icon);
            if png.is_some() {
                return png;
            }
        }
    }
    file_icon_png(path)
}

/// A file's shell icon (programs, shortcuts, documents) as a PNG.
pub fn file_icon_png(path: &Path) -> Option<Vec<u8>> {
    use windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES;
    use windows::Win32::UI::Shell::{SHGetFileInfoW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON};
    let _com = Com::init();
    unsafe {
        let mut info = SHFILEINFOW::default();
        let r = SHGetFileInfoW(&HSTRING::from(path.as_os_str()), FILE_FLAGS_AND_ATTRIBUTES(0), Some(&mut info), std::mem::size_of::<SHFILEINFOW>() as u32, SHGFI_ICON | SHGFI_LARGEICON);
        if r == 0 || info.hIcon.is_invalid() {
            return None;
        }
        let png = icon_to_png(info.hIcon);
        let _ = DestroyIcon(info.hIcon);
        png
    }
}

/// A known folder's path (Desktop, Downloads, Videos…).
pub fn known_folder(id: &windows::core::GUID) -> Option<String> {
    use windows::Win32::UI::Shell::{SHGetKnownFolderPath, KF_FLAG_DEFAULT};
    unsafe {
        let p = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
        let s = p.to_string().ok();
        windows::Win32::System::Com::CoTaskMemFree(Some(p.0 as _));
        s.filter(|s| !s.is_empty())
    }
}
unsafe fn bitmap_bits(dc: windows::Win32::Graphics::Gdi::HDC, bmp: windows::Win32::Graphics::Gdi::HBITMAP, w: i32, h: i32) -> Option<Vec<u8>> {
    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h, // top-down
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut buf = vec![0u8; (w * h * 4) as usize];
    let lines = GetDIBits(dc, bmp, 0, h as u32, Some(buf.as_mut_ptr() as *mut c_void), &mut bmi, DIB_RGB_COLORS);
    (lines == h).then_some(buf)
}

unsafe fn icon_to_png(icon: HICON) -> Option<Vec<u8>> {
    let mut info = ICONINFO::default();
    GetIconInfo(icon, &mut info).ok()?;
    let color = info.hbmColor;
    let mask = info.hbmMask;
    let cleanup = || {
        let _ = DeleteObject(HGDIOBJ(color.0));
        let _ = DeleteObject(HGDIOBJ(mask.0));
    };
    if color.is_invalid() {
        cleanup();
        return None;
    }
    let mut bm = BITMAP::default();
    if GetObjectW(HGDIOBJ(color.0), std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut c_void)) == 0 {
        cleanup();
        return None;
    }
    let (w, h) = (bm.bmWidth, bm.bmHeight);
    let dc = CreateCompatibleDC(None);
    let bgra = bitmap_bits(dc, color, w, h);
    let mask_bits = bitmap_bits(dc, mask, w, h);
    let _ = DeleteDC(dc);
    cleanup();
    let mut px = bgra?;
    // Old icons have no alpha channel: take transparency from the mask.
    if px.chunks(4).all(|p| p[3] == 0) {
        if let Some(m) = mask_bits {
            for (p, mp) in px.chunks_mut(4).zip(m.chunks(4)) {
                p[3] = if mp[0] == 0 { 255 } else { 0 };
            }
        }
    }
    for p in px.chunks_mut(4) {
        p.swap(0, 2); // BGRA -> RGBA
    }
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w as u32, h as u32);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut writer = enc.write_header().ok()?;
        writer.write_image_data(&px).ok()?;
    }
    Some(out)
}

/* ---------------- Overlay window placement ---------------- */

use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromRect, MONITORINFO, MONITOR_DEFAULTTOPRIMARY};
use windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW};

/// The full rectangle (physical pixels) of the monitor showing most of the
/// given rectangle; the primary monitor when there is none.
pub fn monitor_rect(x: i32, y: i32, w: i32, h: i32) -> (i32, i32, i32, i32) {
    unsafe {
        let r = RECT { left: x, top: y, right: x + w.max(1), bottom: y + h.max(1) };
        let mon = MonitorFromRect(&r, MONITOR_DEFAULTTOPRIMARY);
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if GetMonitorInfoW(mon, &mut info).as_bool() {
            let m = info.rcMonitor;
            (m.left, m.top, m.right - m.left, m.bottom - m.top)
        } else {
            (0, 0, 1920, 1080)
        }
    }
}

fn hwnd(h: isize) -> HWND {
    HWND(h as *mut c_void)
}

/// Windows' own word that a Direct3D program holds a screen in exclusive
/// fullscreen (the old "Fullscreen" of games, not borderless). No window can
/// be drawn over such a game: it minimizes, or keeps the screen to itself,
/// once something else takes the focus.
pub fn exclusive_fullscreen() -> bool {
    use windows::Win32::UI::Shell::{SHQueryUserNotificationState, QUNS_RUNNING_D3D_FULL_SCREEN};
    unsafe { SHQueryUserNotificationState().is_ok_and(|q| q == QUNS_RUNNING_D3D_FULL_SCREEN) }
}

/// The full rectangle (physical pixels) of the monitor a window is on (for a
/// minimized one, where it was); None when it is on none.
pub fn window_monitor_rect(h: isize) -> Option<(i32, i32, i32, i32)> {
    use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONULL};
    if h == 0 {
        return None;
    }
    unsafe {
        let mon = MonitorFromWindow(hwnd(h), MONITOR_DEFAULTTONULL);
        if mon.is_invalid() {
            return None;
        }
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        GetMonitorInfoW(mon, &mut info).as_bool().then(|| {
            let m = info.rcMonitor;
            (m.left, m.top, m.right - m.left, m.bottom - m.top)
        })
    }
}

/// Apply one of the four Win+P topologies, using the last saved configuration.
pub fn project_display(mode: &str) -> Result<(), String> {
    #[link(name = "user32")]
    extern "system" {
        fn SetDisplayConfig(paths: u32, path_info: *mut c_void, modes: u32, mode_info: *mut c_void, flags: u32) -> i32;
    }
    const SDC_APPLY: u32 = 0x80;
    let topology = match mode {
        "internal" => 1,
        "clone" => 2,
        "extend" => 4,
        "external" => 8,
        _ => return Err("Invalid projection mode.".into()),
    };
    let status = unsafe { SetDisplayConfig(0, std::ptr::null_mut(), 0, std::ptr::null_mut(), SDC_APPLY | topology) };
    if status == 0 { Ok(()) } else { Err(std::io::Error::from_raw_os_error(status).to_string()) }
}

pub fn window_rect(h: isize) -> Option<(i32, i32, i32, i32)> {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;
    if h == 0 {
        return None;
    }
    unsafe {
        let mut r = RECT::default();
        GetWindowRect(hwnd(h), &mut r).ok().map(|()| (r.left, r.top, r.right - r.left, r.bottom - r.top))
    }
}

/// Minimize another program's window without activating anything (posted:
/// never waits on that program).
pub fn minimize_quietly(h: isize) {
    use windows::Win32::UI::WindowsAndMessaging::{ShowWindowAsync, SW_SHOWMINNOACTIVE};
    if h != 0 {
        unsafe {
            let _ = ShowWindowAsync(hwnd(h), SW_SHOWMINNOACTIVE);
        }
    }
}

pub fn is_window(h: isize) -> bool {
    h != 0 && unsafe { windows::Win32::UI::WindowsAndMessaging::IsWindow(Some(hwnd(h))).as_bool() }
}

/// Show a window over a rectangle, topmost, without activating it.
pub fn show_topmost_at(h: isize, (x, y, w, ht): (i32, i32, i32, i32)) {
    unsafe {
        let _ = SetWindowPos(hwnd(h), Some(HWND_TOPMOST), x, y, w, ht, SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }
}

/// Size and place a hidden window without showing it.
pub fn place_hidden(h: isize, (x, y, w, ht): (i32, i32, i32, i32)) {
    unsafe {
        let _ = SetWindowPos(hwnd(h), None, x, y, w, ht, SWP_NOACTIVATE | SWP_NOZORDER);
    }
}

/// Hide a window shown with show_topmost_at (Tauri doesn't know it is visible).
pub fn hide_window(h: isize) {
    unsafe {
        let _ = windows::Win32::UI::WindowsAndMessaging::ShowWindow(hwnd(h), windows::Win32::UI::WindowsAndMessaging::SW_HIDE);
    }
}

/* ---------------- Launcher window state ---------------- */

pub fn foreground_hwnd() -> isize {
    unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow().0 as isize }
}

/// Allow a process to take foreground focus (called while the launcher is in front).
pub fn allow_set_foreground_pid(pid: u32) {
    if pid == 0 { return; }
    #[link(name = "user32")]
    extern "system" {
        fn AllowSetForegroundWindow(pid: u32) -> i32;
    }
    unsafe {
        let _ = AllowSetForegroundWindow(pid);
    }
}

/// Allow just the selected game process to take focus during launch.
pub fn allow_set_foreground(h: isize) {
    allow_set_foreground_pid(window_pid(h));
}

/// Pure-Win32 fallback to restore and focus the largest visible top-level window of `pid`
/// directly from the foreground launcher process (used if syshelper fails, e.g. #69).
pub fn focus_process_window(pid: u32) -> bool {
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindow, GetWindowRect, IsIconic, IsWindowVisible,
        SetForegroundWindow, ShowWindowAsync, GW_OWNER, SW_RESTORE,
    };
    if pid == 0 {
        return false;
    }
    struct Best {
        pid: u32,
        hwnd: isize,
        area: i64,
    }
    unsafe extern "system" fn cb(h: HWND, l: LPARAM) -> BOOL {
        let best = &mut *(l.0 as *mut Best);
        let raw = h.0 as isize;
        if window_pid(raw) != best.pid
            || !IsWindowVisible(h).as_bool()
            || GetWindow(h, GW_OWNER).ok().is_some_and(|o| o.0 as isize != 0)
        {
            return BOOL(1);
        }
        let mut r = RECT::default();
        let _ = GetWindowRect(h, &mut r);
        let area = i64::from(r.right - r.left) * i64::from(r.bottom - r.top);
        if area > best.area {
            best.area = area;
            best.hwnd = raw;
        }
        BOOL(1)
    }
    let mut best = Best { pid, hwnd: 0, area: -1 };
    unsafe {
        let _ = EnumWindows(Some(cb), LPARAM(&mut best as *mut Best as isize));
    }
    if best.hwnd == 0 {
        return false;
    }
    allow_set_foreground_pid(pid);
    let h = hwnd(best.hwnd);
    unsafe {
        // Avoid waiting on the game's message loop during a mode switch.
        if IsIconic(h).as_bool() {
            let _ = ShowWindowAsync(h, SW_RESTORE);
        }
        let _ = SetForegroundWindow(h);
    }
    foreground_hwnd() == best.hwnd || window_pid(foreground_hwnd()) == pid
}

pub fn is_visible(h: isize) -> bool {
    h != 0 && unsafe { windows::Win32::UI::WindowsAndMessaging::IsWindowVisible(hwnd(h)).as_bool() }
}

pub fn is_iconic(h: isize) -> bool {
    h != 0 && unsafe { windows::Win32::UI::WindowsAndMessaging::IsIconic(hwnd(h)).as_bool() }
}

pub fn has_caption(h: isize) -> bool {
    #[link(name = "user32")]
    extern "system" {
        fn GetWindowLongPtrW(h: isize, index: i32) -> isize;
    }
    const GWL_STYLE: i32 = -16;
    const WS_CAPTION: isize = 0x00C0_0000;
    h != 0 && unsafe { (GetWindowLongPtrW(h, GWL_STYLE) & WS_CAPTION) == WS_CAPTION }
}

/// The page keeps its size while the window is minimized. Windows sizes a
/// minimized window's client area to 160 × 28, and the WebView followed it:
/// the page was laid out at that size and, back from the game, laid out and
/// painted again at full size while the first frames waited (a 57 ms layout
/// and ~90 ms of GPU work, debug mode trace). Electron never resized its
/// page there. That one size message is not passed on (tao tracks the
/// minimized state from WM_SYSCOMMAND, not from it); restoring sends the
/// same size as before, so nothing changes.
pub fn keep_size_when_minimized(h: isize) {
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{SIZE_MINIMIZED, WM_SIZE};
    unsafe extern "system" fn keep(w: HWND, msg: u32, wp: WPARAM, lp: LPARAM, _id: usize, _data: usize) -> LRESULT {
        if msg == WM_SIZE && wp.0 as u32 == SIZE_MINIMIZED {
            return LRESULT(0);
        }
        unsafe { DefSubclassProc(w, msg, wp, lp) }
    }
    if h != 0 {
        unsafe {
            let _ = SetWindowSubclass(hwnd(h), Some(keep), 0x5053_6b73, 0);
        }
    }
}

/// Whether window `top` hides all of window `h`, as Chromium's occlusion
/// tracking decides it (native_window_occlusion_tracker_win.cc): a visible,
/// opaque window of another program whose rectangle covers `h`'s. See-through
/// windows (click-through, layered with transparency, per-pixel alpha, no
/// redirection surface such as Game Bar), shaped and cloaked ones (another
/// desktop) and the launcher's own windows never count.
pub fn covers(top: isize, h: isize) -> bool {
    #[repr(C)]
    #[derive(Default)]
    struct Rect {
        l: i32,
        t: i32,
        r: i32,
        b: i32,
    }
    #[link(name = "user32")]
    extern "system" {
        fn GetWindowRect(h: isize, r: *mut Rect) -> i32;
        fn GetWindowLongPtrW(h: isize, index: i32) -> isize;
        fn GetWindowThreadProcessId(h: isize, pid: *mut u32) -> u32;
        fn GetLayeredWindowAttributes(h: isize, key: *mut u32, alpha: *mut u8, flags: *mut u32) -> i32;
        fn GetWindowRgnBox(h: isize, r: *mut Rect) -> i32;
    }
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmGetWindowAttribute(h: isize, attr: u32, out: *mut c_void, size: u32) -> i32;
    }
    const GWL_EXSTYLE: i32 = -20;
    const WS_EX_TRANSPARENT: isize = 0x20;
    const WS_EX_LAYERED: isize = 0x80000;
    const WS_EX_NOREDIRECTIONBITMAP: isize = 0x200000;
    const LWA_COLORKEY: u32 = 1;
    const LWA_ALPHA: u32 = 2;
    const DWMWA_CLOAKED: u32 = 14;
    const NULLREGION: i32 = 1;
    if top == 0 || h == 0 || top == h || !is_visible(top) || is_iconic(top) {
        return false;
    }
    unsafe {
        let mut pid = 0u32;
        GetWindowThreadProcessId(top, &mut pid);
        if pid == std::process::id() {
            return false;
        }
        let ex = GetWindowLongPtrW(top, GWL_EXSTYLE);
        if ex & (WS_EX_TRANSPARENT | WS_EX_NOREDIRECTIONBITMAP) != 0 {
            return false;
        }
        if ex & WS_EX_LAYERED != 0 {
            let (mut key, mut alpha, mut flags) = (0u32, 0u8, 0u32);
            // Fails for per-pixel alpha (UpdateLayeredWindow): see-through.
            if GetLayeredWindowAttributes(top, &mut key, &mut alpha, &mut flags) == 0 || flags & LWA_COLORKEY != 0 || (flags & LWA_ALPHA != 0 && alpha != 255) {
                return false;
            }
        }
        let mut cloaked = 0u32;
        if DwmGetWindowAttribute(top, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut c_void, 4) == 0 && cloaked != 0 {
            return false;
        }
        let mut rgn = Rect::default();
        let kind = GetWindowRgnBox(top, &mut rgn);
        if kind != 0 && kind != NULLREGION {
            return false;
        }
        let (mut a, mut b) = (Rect::default(), Rect::default());
        if GetWindowRect(top, &mut a) == 0 || GetWindowRect(h, &mut b) == 0 {
            return false;
        }
        a.l <= b.l && a.t <= b.t && a.r >= b.r && a.b >= b.b
    }
}

/// win.restore() if minimized, then win.show().
pub fn restore_and_show(h: isize) {
    use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_RESTORE, SW_SHOW};
    if h == 0 {
        return;
    }
    unsafe {
        if is_iconic(h) {
            let _ = ShowWindow(hwnd(h), SW_RESTORE);
        }
        if !is_visible(h) {
            let _ = ShowWindow(hwnd(h), SW_SHOW);
        }
    }
}

pub fn set_topmost(h: isize, on: bool) {
    use windows::Win32::UI::WindowsAndMessaging::HWND_NOTOPMOST;
    unsafe {
        let _ = SetWindowPos(hwnd(h), Some(if on { HWND_TOPMOST } else { HWND_NOTOPMOST }), 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
    }
}

/// win.moveTop()
pub fn move_top(h: isize) {
    use windows::Win32::UI::WindowsAndMessaging::HWND_TOP;
    unsafe {
        let _ = SetWindowPos(hwnd(h), Some(HWND_TOP), 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
    }
}

/// Place window `h` immediately below `after` in Z-order without activating it.
pub fn place_behind(h: isize, after: isize) {
    use windows::Win32::UI::WindowsAndMessaging::HWND_BOTTOM;
    if h == 0 || after == 0 || h == after {
        return;
    }
    unsafe {
        if SetWindowPos(hwnd(h), Some(hwnd(after)), 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE).is_err() {
            let _ = SetWindowPos(hwnd(h), Some(HWND_BOTTOM), 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
        }
    }
}

#[derive(Clone, Copy)]
pub enum WinEvent {
    Foreground,
    MinimizeStart,
    MinimizeEnd,
}

static WIN_EVENT_CB: std::sync::OnceLock<fn(WinEvent, isize)> = std::sync::OnceLock::new();

unsafe extern "system" fn win_event_proc(
    _hook: windows::Win32::UI::Accessibility::HWINEVENTHOOK,
    event: u32,
    h: HWND,
    id_object: i32,
    _child: i32,
    _thread: u32,
    _time: u32,
) {
    use windows::Win32::UI::WindowsAndMessaging::{EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND, EVENT_SYSTEM_MINIMIZESTART, OBJID_WINDOW};
    if id_object != OBJID_WINDOW.0 {
        return;
    }
    let kind = match event {
        EVENT_SYSTEM_FOREGROUND => WinEvent::Foreground,
        EVENT_SYSTEM_MINIMIZESTART => WinEvent::MinimizeStart,
        EVENT_SYSTEM_MINIMIZEEND => WinEvent::MinimizeEnd,
        _ => return,
    };
    if let Some(cb) = WIN_EVENT_CB.get() {
        cb(kind, h.0 as isize);
    }
}

/// Foreground and minimize events for every window, on this thread (it runs
/// a message loop for them and never returns).
pub fn run_win_event_hook(cb: fn(WinEvent, isize)) {
    use windows::Win32::UI::Accessibility::SetWinEventHook;
    use windows::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, GetMessageW, TranslateMessage, EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND, EVENT_SYSTEM_MINIMIZESTART, MSG, WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS,
    };
    let _ = WIN_EVENT_CB.set(cb);
    unsafe {
        let _ = WINEVENT_SKIPOWNPROCESS; // our own windows count too
        let _fg = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, Some(win_event_proc), 0, 0, WINEVENT_OUTOFCONTEXT);
        let _min = SetWinEventHook(EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND, None, Some(win_event_proc), 0, 0, WINEVENT_OUTOFCONTEXT);
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

/// The process list: (pid, parent pid, exe name).
pub fn processes() -> Vec<(u32, u32, String)> {
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    let mut out = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return out };
        let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        if Process32FirstW(snap, &mut e).is_ok() {
            loop {
                out.push((e.th32ProcessID, e.th32ParentProcessID, from_wide(&e.szExeFile)));
                if Process32NextW(snap, &mut e).is_err() {
                    break;
                }
            }
        }
        let _ = windows::Win32::Foundation::CloseHandle(snap);
    }
    out
}

/// WebView2's processes under this one: (its browser processes, everything
/// they started: renderers, GPU, utilities).
pub fn webview_processes(own: u32) -> (Vec<u32>, Vec<u32>) {
    let procs = processes();
    let browser: Vec<u32> = procs.iter().filter(|(_, ppid, name)| *ppid == own && name.eq_ignore_ascii_case("msedgewebview2.exe")).map(|p| p.0).collect();
    let mut helpers: Vec<u32> = Vec::new();
    let mut frontier = browser.clone();
    while let Some(parent) = frontier.pop() {
        for (pid, ppid, _) in &procs {
            if *ppid == parent && !helpers.contains(pid) && !browser.contains(pid) {
                helpers.push(*pid);
                frontier.push(*pid);
            }
        }
    }
    (browser, helpers)
}

/* ---------------- Shell, clipboard, time ---------------- */

pub(crate) fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// "10.0.26200" (process.getSystemVersion()).
pub fn os_version() -> String {
    #[repr(C)]
    struct OsVersionInfo {
        size: u32,
        major: u32,
        minor: u32,
        build: u32,
        platform: u32,
        csd: [u16; 128],
    }
    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(info: *mut OsVersionInfo) -> i32;
    }
    let mut v = OsVersionInfo { size: std::mem::size_of::<OsVersionInfo>() as u32, major: 0, minor: 0, build: 0, platform: 0, csd: [0; 128] };
    unsafe { RtlGetVersion(&mut v) };
    format!("{}.{}.{}", v.major, v.minor, v.build)
}

/// The clipboard's text ("" when it has none).
pub fn clipboard_text() -> String {
    use windows::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};
    use windows::Win32::System::Memory::{GlobalLock, GlobalUnlock};
    const CF_UNICODETEXT: u32 = 13;
    unsafe {
        if OpenClipboard(None).is_err() {
            return String::new();
        }
        let mut out = String::new();
        if let Ok(h) = GetClipboardData(CF_UNICODETEXT) {
            let g = windows::Win32::Foundation::HGLOBAL(h.0);
            let p = GlobalLock(g) as *const u16;
            if !p.is_null() {
                let mut len = 0;
                while *p.add(len) != 0 {
                    len += 1;
                }
                out = String::from_utf16_lossy(std::slice::from_raw_parts(p, len));
                let _ = GlobalUnlock(g);
            }
        }
        let _ = CloseClipboard();
        out
    }
}

/// Write UTF-16 text to the Windows clipboard.
pub fn set_clipboard_text(text: &str) -> bool {
    use windows::Win32::Foundation::GlobalFree;
    use windows::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData};
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
    const CF_UNICODETEXT: u32 = 13;
    let utf16: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = utf16.len() * std::mem::size_of::<u16>();
    unsafe {
        if OpenClipboard(None).is_err() {
            return false;
        }
        let mut ok = false;
        if EmptyClipboard().is_ok() {
            if let Ok(hmem) = GlobalAlloc(GMEM_MOVEABLE, bytes) {
                let ptr = GlobalLock(hmem) as *mut u16;
                if !ptr.is_null() {
                    std::ptr::copy_nonoverlapping(utf16.as_ptr(), ptr, utf16.len());
                    let _ = GlobalUnlock(hmem);
                    if SetClipboardData(CF_UNICODETEXT, Some(windows::Win32::Foundation::HANDLE(hmem.0))).is_ok() {
                        ok = true;
                    } else {
                        let _ = GlobalFree(Some(hmem));
                    }
                } else {
                    let _ = GlobalFree(Some(hmem));
                }
            }
        }
        let _ = CloseClipboard();
        ok
    }
}

/// shell.trashItem: to the Recycle Bin. True when it went.
pub fn trash(path: &str) -> bool {
    use windows::Win32::UI::Shell::{SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FO_DELETE, SHFILEOPSTRUCTW};
    let mut from: Vec<u16> = path.encode_utf16().collect();
    from.push(0);
    from.push(0); // double-null terminated list
    let mut op = SHFILEOPSTRUCTW {
        wFunc: FO_DELETE,
        pFrom: windows::core::PCWSTR(from.as_ptr()),
        fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT).0 as u16,
        ..Default::default()
    };
    unsafe { SHFileOperationW(&mut op) == 0 && !op.fAnyOperationsAborted.as_bool() }
}

fn shell_execute(verb: &str, file: &str, params: Option<&str>) {
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let (v, f) = (wide(verb), wide(file));
    let p = params.map(wide);
    unsafe {
        ShellExecuteW(None, windows::core::PCWSTR(v.as_ptr()), windows::core::PCWSTR(f.as_ptr()), p.as_ref().map(|p| windows::core::PCWSTR(p.as_ptr())).unwrap_or(windows::core::PCWSTR::null()), windows::core::PCWSTR::null(), SW_SHOWNORMAL);
    }
}

/// shell.openExternal: a link (https, steam://, discord://…) with its program.
pub fn open_external(url: &str) {
    let url = url.to_string();
    std::thread::spawn(move || {
        let _com = Com::init();
        shell_execute("open", &url, None);
    });
}

/// shell.openPath: a file with its program, or a folder in Explorer.
pub fn open_path(p: &str) {
    open_external(p);
}

/// shell.showItemInFolder: Explorer with the item selected.
pub fn show_in_folder(p: &str) {
    let arg = format!("/select,\"{p}\"");
    std::thread::spawn(move || {
        let _com = Com::init();
        shell_execute("open", "explorer.exe", Some(&arg));
    });
}

/// (total, free for the user) bytes of the drive a path is on.
pub fn disk_space(root: &str) -> Option<(u64, u64)> {
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let w = wide(root);
    let (mut free, mut total) = (0u64, 0u64);
    unsafe { GetDiskFreeSpaceExW(windows::core::PCWSTR(w.as_ptr()), Some(&mut free), Some(&mut total), None).ok()? };
    Some((total, free))
}

/// Local time now: (year, month, day, hour, minute, second).
pub fn local_now() -> (u16, u16, u16, u16, u16, u16) {
    let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    (t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond)
}

/// A local date and time as epoch milliseconds (new Date(y, m - 1, d, h, mi, s)).
pub fn local_to_utc_ms(y: i32, mo: i32, d: i32, h: i32, mi: i32, s: i32) -> Option<i64> {
    use windows::Win32::Foundation::{FILETIME, SYSTEMTIME};
    use windows::Win32::System::Time::{SystemTimeToFileTime, TzSpecificLocalTimeToSystemTime};
    let local = SYSTEMTIME { wYear: y as u16, wMonth: mo as u16, wDay: d as u16, wHour: h as u16, wMinute: mi as u16, wSecond: s as u16, ..Default::default() };
    let mut utc = SYSTEMTIME::default();
    let mut ft = FILETIME::default();
    unsafe {
        TzSpecificLocalTimeToSystemTime(None, &local, &mut utc).ok()?;
        SystemTimeToFileTime(&utc, &mut ft).ok()?;
    }
    let ticks = ((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64;
    Some((ticks / 10_000) as i64 - 11_644_473_600_000)
}

/// Only the thread handling this explicit sleep request needs the shutdown privilege.
/// Revert the thread token on every exit. Never force suspend or fall back to hibernation.
pub fn sleep_pc() -> Result<(), String> {
    use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_NOT_ALL_ASSIGNED, HANDLE};
    use windows::Win32::Security::{
        AdjustTokenPrivileges, ImpersonateSelf, LookupPrivilegeValueW, RevertToSelf, SecurityImpersonation,
        SE_PRIVILEGE_ENABLED, SE_SHUTDOWN_NAME, TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES, TOKEN_QUERY,
    };
    use windows::Win32::System::Threading::{GetCurrentThread, OpenThreadToken};
    #[link(name = "powrprof")]
    extern "system" {
        fn SetSuspendState(hibernate: u8, force: u8, wake_events_disabled: u8) -> u8;
    }
    unsafe {
        ImpersonateSelf(SecurityImpersonation).map_err(|e| e.to_string())?;
        let mut token = HANDLE::default();
        let result = (|| -> Result<(), String> {
            OpenThreadToken(GetCurrentThread(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, true, &mut token).map_err(|e| e.to_string())?;
            let mut privileges = TOKEN_PRIVILEGES { PrivilegeCount: 1, ..Default::default() };
            LookupPrivilegeValueW(None, SE_SHUTDOWN_NAME, &mut privileges.Privileges[0].Luid).map_err(|e| e.to_string())?;
            privileges.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
            AdjustTokenPrivileges(token, false, Some(&privileges), 0, None, None).map_err(|e| e.to_string())?;
            if GetLastError() == ERROR_NOT_ALL_ASSIGNED {
                return Err("Windows denied permission to enter sleep mode.".into());
            }
            if SetSuspendState(0, 0, 0) == 0 { return Err(std::io::Error::last_os_error().to_string()); }
            Ok(())
        })();
        if !token.is_invalid() { let _ = CloseHandle(token); }
        RevertToSelf().map_err(|e| e.to_string())?;
        result
    }
}

/// Electron's single-instance lock: one launcher per data folder, so a copy
/// started with --user-data-dir runs beside the real one. False when another
/// launcher already runs on this folder (it has been told to come forward,
/// and `on_second` runs in it).
pub fn single_instance(dir: &Path, on_second: impl Fn() + Send + 'static) -> bool {
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(attrs: *const c_void, owner: i32, name: *const u16) -> isize;
        fn CreateEventW(attrs: *const c_void, manual: i32, initial: i32, name: *const u16) -> isize;
        fn SetEvent(h: isize) -> i32;
        fn WaitForSingleObject(h: isize, ms: u32) -> u32;
        fn GetLastError() -> u32;
    }
    #[link(name = "user32")]
    extern "system" {
        fn AllowSetForegroundWindow(pid: u32) -> i32;
    }
    let key = crate::util::hash_id("PS5GameLauncher", &dir.to_string_lossy());
    let event = wide(&format!(r"Local\{key}-show"));
    let mutex = wide(&format!(r"Local\{key}"));
    unsafe {
        let e = CreateEventW(std::ptr::null(), 0, 0, event.as_ptr());
        // The mutex stays open while the launcher runs: that is the lock.
        let m = CreateMutexW(std::ptr::null(), 0, mutex.as_ptr());
        if m != 0 && GetLastError() == 183 {
            // ERROR_ALREADY_EXISTS: the running one comes forward (it may take
            // the foreground, as this start was the user's).
            if e != 0 {
                AllowSetForegroundWindow(u32::MAX);
                SetEvent(e);
            }
            return false;
        }
        if e != 0 {
            std::thread::spawn(move || {
                while WaitForSingleObject(e, u32::MAX) == 0 {
                    on_second();
                }
            });
        }
    }
    true
}

/// The process a window belongs to (0 if none).
pub fn window_pid(h: isize) -> u32 {
    #[link(name = "user32")]
    extern "system" {
        fn GetWindowThreadProcessId(h: isize, pid: *mut u32) -> u32;
    }
    let mut pid = 0u32;
    if h != 0 {
        unsafe { GetWindowThreadProcessId(h, &mut pid) };
    }
    pid
}

/// True when `h` is a Windows desktop/taskbar shell window (Progman, WorkerW,
/// Shell_TrayWnd, etc.) — never treated as a foreground app asking for user
/// attention while a game is launching.
pub fn is_desktop_window(h: isize) -> bool {
    #[link(name = "user32")]
    extern "system" {
        fn GetClassNameW(h: isize, buf: *mut u16, max: i32) -> i32;
    }
    if h == 0 {
        return false;
    }
    let mut buf = [0u16; 64];
    let n = unsafe { GetClassNameW(h, buf.as_mut_ptr(), buf.len() as i32) };
    if n <= 0 {
        return false;
    }
    let cls = String::from_utf16_lossy(&buf[..n as usize]);
    matches!(cls.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd" | "NotifyIconOverflowWindow" | "TaskListThumbnailWnd")
}

fn guide_task_view(staged: bool, class: &str, title: &str) -> bool {
    staged && class == "XamlExplorerHostIslandWindow" && matches!(title, "Task View" | "Taskansicht")
}

#[derive(Default)]
pub struct GuideFocus {
    staged: bool,
    task_view: Option<isize>,
}

/// During a Guide return, some Windows builds also open Task View after
/// 500 ms. Only handle the observed Explorer staging -> Task View sequence.
/// Stop watching immediately on any unrelated window or keyboard shortcut.
pub fn watch_guide_focus(watch: &mut GuideFocus) -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    use windows::Win32::UI::WindowsAndMessaging::{GetClassNameW, GetShellWindow, GetWindowTextW};
    use windows::Win32::Foundation::HWND;
    let fg = foreground_hwnd();
    let pid = window_pid(fg);
    if [VK_LWIN, VK_RWIN, VK_MENU, VK_CONTROL, VK_SHIFT, VK_TAB, VK_ESCAPE, VK_LBUTTON, VK_RBUTTON]
        .iter().any(|key| unsafe { GetAsyncKeyState(key.0 as i32) } < 0) {
        return false;
    }
    if fg == 0 || pid == std::process::id() { return watch.task_view.is_none(); }
    if pid == 0 || pid != window_pid(unsafe { GetShellWindow() }.0 as isize) { return false; }
    let h = HWND(fg as _);
    let mut buf = [0u16; 64];
    let len = unsafe { GetClassNameW(h, &mut buf) };
    let class = String::from_utf16_lossy(&buf[..len as usize]);
    if class == "ForegroundStaging" {
        watch.staged = true;
        return watch.task_view.is_none();
    }
    let len = unsafe { GetWindowTextW(h, &mut buf) };
    let title = String::from_utf16_lossy(&buf[..len as usize]);
    if watch.staged && class == "XamlExplorerHostIslandWindow" && title.is_empty() {
        return watch.task_view.is_none();
    }
    if guide_task_view(watch.staged, &class, &title) {
        // Wait for Explorer to finish creating the surface. Require the
        // same foreground target on two consecutive observations.
        match watch.task_view {
            None => { watch.task_view = Some(fg); return true; }
            Some(prev) if prev != fg => return false,
            _ => {}
        }
        // Task View ignores posted window messages. Submit one Escape pair
        // together, after rechecking the foreground. Never retry.
        let escape = |flags| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VK_ESCAPE, wScan: 1, dwFlags: flags, ..Default::default() } },
        };
        let keys = [escape(Default::default()), escape(KEYEVENTF_KEYUP)];
        if foreground_hwnd() == fg {
            unsafe { SendInput(&keys, std::mem::size_of::<INPUT>() as i32) };
        }
    }
    false
}

#[test]
fn guide_requires_staged_task_view() {
    let class = "XamlExplorerHostIslandWindow";
    assert!(guide_task_view(true, class, "Task View"));
    assert!(guide_task_view(true, class, "Taskansicht"));
    assert!(!guide_task_view(false, class, "Task View"));
    assert!(!guide_task_view(true, "CabinetWClass", "Task View"));
    assert!(!guide_task_view(true, class, "Start"));
}
