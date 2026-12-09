//! Windows の実装。

use crate::clip_image::ClipImage;
use crate::{CallerAnchor, CallerContext, CallerInput, Platform, Rect, TargetWindow};
use anyhow::{anyhow, bail, Result};
use std::time::Duration;
use windows::core::{w, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, POINT, RECT};
use windows::Win32::Graphics::Gdi::ClientToScreen;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Ole::{
    SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetLBound, SafeArrayGetUBound, SafeArrayUnaccessData, CF_DIB, CF_UNICODETEXT,
};
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationTextPattern, IUIAutomationTextPattern2,
    IUIAutomationTextRange, IUIAutomationValuePattern, TextPatternRangeEndpoint_End, TextPatternRangeEndpoint_Start,
    TextUnit_Character, UIA_TextPattern2Id, UIA_TextPatternId, UIA_ValuePatternId,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_CONTROL,
    VK_A, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT, VK_V,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, GetForegroundWindow, GetGUIThreadInfo, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindow, SetForegroundWindow, ShowWindow, GUITHREADINFO, SW_RESTORE,
};

pub struct WindowsPlatform;

fn hwnd(h: u64) -> HWND {
    HWND(h as isize as *mut core::ffi::c_void)
}

fn window_title(h: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(h);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; len as usize + 1];
        let n = GetWindowTextW(h, &mut buf);
        String::from_utf16_lossy(&buf[..n as usize])
    }
}

fn process_name(h: HWND) -> String {
    unsafe {
        let mut pid = 0u32;
        GetWindowThreadProcessId(h, Some(&mut pid));
        if pid == 0 {
            return String::new();
        }
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut size).is_ok();
        let _ = CloseHandle(process);
        if !ok {
            return String::new();
        }
        let path = String::from_utf16_lossy(&buf[..size as usize]);
        let file = path.rsplit('\\').next().unwrap_or(&path);
        file.strip_suffix(".exe").or_else(|| file.strip_suffix(".EXE")).unwrap_or(file).to_string()
    }
}

/// クリップボードを開いて空にし、`fill` で中身を入れる。
fn with_clipboard(fill: impl FnOnce() -> Result<()>) -> Result<()> {
    unsafe {
        // 他のアプリが開いていると失敗するので数回試す
        let mut opened = false;
        for _ in 0..10 {
            if OpenClipboard(None).is_ok() {
                opened = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        if !opened {
            bail!("クリップボードを開けませんでした");
        }
        let result = EmptyClipboard().map_err(anyhow::Error::from).and_then(|_| fill());
        let _ = CloseClipboard();
        result
    }
}

/// 開いているクリップボードに `format` の形式で `bytes` を入れる。
unsafe fn put_clipboard(format: u32, bytes: &[u8]) -> Result<()> {
    let mem = GlobalAlloc(GMEM_MOVEABLE, bytes.len().max(1))?;
    let ptr = GlobalLock(mem) as *mut u8;
    if ptr.is_null() {
        return Err(anyhow!("メモリを確保できませんでした"));
    }
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
    let _ = GlobalUnlock(mem);
    SetClipboardData(format, Some(HANDLE(mem.0)))?;
    Ok(())
}

fn set_clipboard_text(text: &str) -> Result<()> {
    let wide: Vec<u16> = text.replace("\r\n", "\n").replace('\n', "\r\n").encode_utf16().chain(Some(0)).collect();
    let bytes: Vec<u8> = wide.iter().flat_map(|c| c.to_le_bytes()).collect();
    with_clipboard(|| unsafe { put_clipboard(CF_UNICODETEXT.0 as u32, &bytes) })
}

/// 画像を登録形式 `PNG` と `CF_DIB` の両方で入れる（docs/image-attachments.md 5 章）。
fn set_clipboard_image(mime: &str, data: &[u8]) -> Result<()> {
    let clip = ClipImage::from_bytes(mime, data)?;
    let png_format = unsafe { RegisterClipboardFormatW(w!("PNG")) };
    with_clipboard(|| unsafe {
        put_clipboard(CF_DIB.0 as u32, &clip.dib)?;
        if png_format != 0 {
            put_clipboard(png_format, &clip.png)?;
        }
        Ok(())
    })
}

fn key(vk: VIRTUAL_KEY, up: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

/// 前面に出す。Windows は他プロセスへのフォーカス移動を制限するので、
/// 入力スレッドを一時的につないでから SetForegroundWindow する。
fn focus(h: HWND) -> Result<()> {
    unsafe {
        if !IsWindow(Some(h)).as_bool() {
            bail!("送信先のウィンドウが閉じられています");
        }
        if IsIconic(h).as_bool() {
            let _ = ShowWindow(h, SW_RESTORE);
        }
        let fg = GetForegroundWindow();
        let fg_thread = GetWindowThreadProcessId(fg, None);
        let me = GetCurrentThreadId();
        let attached = fg_thread != 0 && fg_thread != me && AttachThreadInput(me, fg_thread, true).as_bool();
        let _ = BringWindowToTop(h);
        let ok = SetForegroundWindow(h).as_bool();
        if attached {
            let _ = AttachThreadInput(me, fg_thread, false);
        }
        if !ok {
            // Alt を一度押すと前面化の制限が外れる
            let inputs = [key(VK_MENU, false), key(VK_MENU, true)];
            SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
            if !SetForegroundWindow(h).as_bool() {
                bail!("送信先のウィンドウを前面にできませんでした");
            }
        }
        Ok(())
    }
}

/// `target` にフォーカスを戻して（Ctrl+A して）Ctrl+V を送る。
fn send_paste(target: &TargetWindow, select_all: bool) -> Result<()> {
    let h = hwnd(target.handle);
    focus(h)?;
    std::thread::sleep(Duration::from_millis(60));
    // Ctrl+Shift+Enter などで押されたままの修飾キーを離してから（Ctrl+A して）Ctrl+V
    let mut inputs = vec![
        key(VK_SHIFT, true),
        key(VK_MENU, true),
        key(VK_LWIN, true),
        key(VK_RWIN, true),
        key(VK_CONTROL, false),
    ];
    if select_all {
        inputs.extend([key(VK_A, false), key(VK_A, true)]);
    }
    inputs.extend([key(VK_V, false), key(VK_V, true), key(VK_CONTROL, true)]);
    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        bail!("キー入力を送れませんでした");
    }
    Ok(())
}

impl Platform for WindowsPlatform {
    fn foreground_window(&self) -> Option<TargetWindow> {
        unsafe {
            let h = GetForegroundWindow();
            if h.0.is_null() {
                return None;
            }
            Some(TargetWindow {
                handle: h.0 as usize as u64,
                title: window_title(h),
                app: process_name(h),
            })
        }
    }

    fn paste_into(&self, target: &TargetWindow, text: &str, select_all: bool) -> Result<()> {
        set_clipboard_text(text)?;
        send_paste(target, select_all)
    }

    fn paste_image(&self, target: &TargetWindow, mime: &str, data: &[u8]) -> Result<()> {
        set_clipboard_image(mime, data)?;
        send_paste(target, false)
    }

    fn copy_image(&self, mime: &str, data: &[u8]) -> Result<()> {
        set_clipboard_image(mime, data)
    }

    fn focus_window(&self, target: &TargetWindow) -> Result<()> {
        focus(hwnd(target.handle))
    }

    fn copy_text(&self, text: &str) -> Result<()> {
        set_clipboard_text(text)
    }

    fn clipboard_history(&self, limit: usize) -> Vec<String> {
        clipboard_history(limit).unwrap_or_default()
    }

    fn caller_anchor(&self, target: &TargetWindow) -> CallerAnchor {
        caller_context(target, false).anchor
    }

    fn caller_input(&self, target: &TargetWindow) -> Option<CallerInput> {
        if target.is_terminal() {
            return None;
        }
        uia_focus(true).2
    }

    fn caller_context(&self, target: &TargetWindow) -> CallerContext {
        caller_context(target, !target.is_terminal())
    }
}

/// 入力欄の位置と、`read_input` なら中身も、UI Automation の 1 回の問い合わせで調べる。
fn caller_context(target: &TargetWindow, read_input: bool) -> CallerContext {
    let h = hwnd(target.handle);
    unsafe {
        if !IsWindow(Some(h)).as_bool() {
            return CallerContext::default();
        }
        let mut window = RECT::default();
        let window = GetWindowRect(h, &mut window).ok().map(|_| rect(window));
        let thread = GetWindowThreadProcessId(h, None);
        let (field, uia_caret, input) = uia_focus(read_input);
        // Win32 のエディットや Windows Terminal はシステムのキャレットを持つ。
        // Chromium 系はたいてい持たないので UI Automation のキャレットを使う
        let caret = gui_caret(thread).or(uia_caret);
        CallerContext { anchor: CallerAnchor { field, caret, window }, input }
    }
}

fn rect(r: RECT) -> Rect {
    Rect::new(r.left, r.top, r.right, r.bottom)
}

/// システムのキャレット（`CreateCaret` で作られたもの）の画面上の位置。
unsafe fn gui_caret(thread: u32) -> Option<Rect> {
    if thread == 0 {
        return None;
    }
    let mut info = GUITHREADINFO { cbSize: std::mem::size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    GetGUIThreadInfo(thread, &mut info).ok()?;
    if info.hwndCaret.0.is_null() {
        return None;
    }
    let r = info.rcCaret;
    let mut tl = POINT { x: r.left, y: r.top };
    let mut br = POINT { x: r.right, y: r.bottom };
    if !ClientToScreen(info.hwndCaret, &mut tl).as_bool() || !ClientToScreen(info.hwndCaret, &mut br).as_bool() {
        return None;
    }
    Some(Rect::new(tl.x, tl.y, br.x, br.y))
}

/// UI Automation でフォーカスのある要素の外枠と、そのキャレットの位置を取る。
/// `read_input` なら、編集できるテキスト欄の中身も読む。
/// COM の初期化はこの関数の中で済ませるので、どのスレッドから呼んでもよい
/// （ただし相手のアプリが応答しないと待たされるので、UI スレッドからは呼ばないこと）。
fn uia_focus(read_input: bool) -> (Option<Rect>, Option<Rect>, Option<CallerInput>) {
    unsafe {
        let initialized = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
        // COM のオブジェクトは CoUninitialize の前に手放す
        let result = (|| -> Option<(Option<Rect>, Option<Rect>, Option<CallerInput>)> {
            let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            let element = uia.GetFocusedElement().ok()?;
            let field = element.CurrentBoundingRectangle().ok().map(rect);
            let caret = element
                .GetCurrentPatternAs::<IUIAutomationTextPattern2>(UIA_TextPattern2Id)
                .ok()
                .and_then(|p| uia_caret(&p));
            let input = if read_input { read_field(&element) } else { None };
            Some((field, caret, input))
        })();
        if initialized {
            CoUninitialize();
        }
        result.unwrap_or_default()
    }
}

/// 読む文字数の上限（UTF-16 の単位）。取り込める上限（1 万文字）を超えたと分かれば足りる
const READ_LIMIT: i32 = 20_002;

/// 編集できるテキスト欄の中身。テキスト欄でない、読み取り専用、パスワード欄、
/// VS Code・Cursor の統合ターミナル（xterm.js）なら `None`。
unsafe fn read_field(element: &IUIAutomationElement) -> Option<CallerInput> {
    if element.CurrentIsPassword().ok()?.as_bool() {
        return None;
    }
    let class = element.CurrentClassName().map(|c| c.to_string()).unwrap_or_default();
    if class.contains("xterm-helper-textarea") {
        return None;
    }
    // 編集できる欄は ValuePattern を持ち、読み取り専用でない（Web ページの本文などは読み取り専用）
    let value: IUIAutomationValuePattern = element.GetCurrentPatternAs(UIA_ValuePatternId).ok()?;
    if value.CurrentIsReadOnly().ok()?.as_bool() {
        return None;
    }
    if let Ok(text) = element.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) {
        if let Some(input) = read_text_pattern(&text) {
            return Some(input);
        }
    }
    // TextPattern がない欄（1 行の input など）はキャレットが分からないので末尾にあるものとする
    let all = value.CurrentValue().ok()?.to_string();
    Some(CallerInput { before: all, ..Default::default() })
}

/// TextPattern から中身とキャレット（選択範囲）を読む。
unsafe fn read_text_pattern(pattern: &IUIAutomationTextPattern) -> Option<CallerInput> {
    let doc = pattern.DocumentRange().ok()?;
    let all = doc.GetText(READ_LIMIT).ok()?.to_string();
    let split = (|| -> Option<CallerInput> {
        let selection = pattern.GetSelection().ok()?;
        if selection.Length().ok()? < 1 {
            return None;
        }
        let sel = selection.GetElement(0).ok()?;
        let head = doc.Clone().ok()?;
        head.MoveEndpointByRange(TextPatternRangeEndpoint_End, &sel, TextPatternRangeEndpoint_Start).ok()?;
        let before = head.GetText(READ_LIMIT).ok()?.to_string();
        let selected = sel.GetText(READ_LIMIT).ok()?.to_string();
        // 前・選択範囲・後をつなげたものが全文と一致するときだけキャレットの位置を信じる
        let rest = all.strip_prefix(&before)?.strip_prefix(&selected)?;
        Some(CallerInput { after: rest.to_string(), before, selected })
    })();
    Some(split.unwrap_or(CallerInput { before: all, ..Default::default() }))
}

unsafe fn uia_caret(pattern: &IUIAutomationTextPattern2) -> Option<Rect> {
    let mut active = windows::core::BOOL::default();
    let range = pattern.GetCaretRange(&mut active).ok()?;
    if let Some(r) = range_rect(&range) {
        return Some(r);
    }
    // 幅 0 の範囲には矩形を返さないアプリが多いので、キャレットの後ろの 1 文字に広げてその左端を使う
    let ch = range.Clone().ok()?;
    ch.ExpandToEnclosingUnit(TextUnit_Character).ok()?;
    range_rect(&ch).map(|r| Rect::new(r.left, r.top, r.left + 1, r.bottom))
}

/// テキスト範囲の最初の矩形。
unsafe fn range_rect(range: &IUIAutomationTextRange) -> Option<Rect> {
    let sa = range.GetBoundingRectangles().ok()?;
    if sa.is_null() {
        return None;
    }
    let result = (|| -> Option<Rect> {
        let n = SafeArrayGetUBound(sa, 1).ok()? - SafeArrayGetLBound(sa, 1).ok()? + 1;
        if n < 4 {
            return None;
        }
        let mut data = std::ptr::null_mut();
        SafeArrayAccessData(sa, &mut data).ok()?;
        // left, top, width, height の double が並ぶ
        let v = std::slice::from_raw_parts(data as *const f64, 4);
        let r = Rect::new(
            v[0].round() as i32,
            v[1].round() as i32,
            (v[0] + v[2]).round() as i32,
            (v[1] + v[3]).round() as i32,
        );
        let _ = SafeArrayUnaccessData(sa);
        Some(r)
    })();
    let _ = SafeArrayDestroy(sa);
    result
}

fn clipboard_history(limit: usize) -> windows::core::Result<Vec<String>> {
    use windows::ApplicationModel::DataTransfer::{Clipboard, ClipboardHistoryItemsResultStatus, StandardDataFormats};
    if !Clipboard::IsHistoryEnabled()? {
        return Ok(vec![]);
    }
    let result = Clipboard::GetHistoryItemsAsync()?.get()?;
    if result.Status()? != ClipboardHistoryItemsResultStatus::Success {
        return Ok(vec![]);
    }
    let text_format = StandardDataFormats::Text()?;
    let mut out = vec![];
    for item in result.Items()? {
        if out.len() >= limit {
            break;
        }
        let content = item.Content()?;
        if !content.Contains(&text_format)? {
            continue;
        }
        let text = content.GetTextAsync()?.get()?.to_string();
        if !text.trim().is_empty() {
            out.push(text);
        }
    }
    Ok(out)
}
