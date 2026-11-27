//! Windows の実装。

use crate::{Platform, TargetWindow};
use anyhow::{anyhow, bail, Result};
use std::time::Duration;
use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND};
use windows::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Ole::CF_UNICODETEXT;
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VIRTUAL_KEY, VK_CONTROL,
    VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT, VK_V,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
    IsWindow, SetForegroundWindow, ShowWindow, SW_RESTORE,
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

fn set_clipboard_text(text: &str) -> Result<()> {
    let wide: Vec<u16> = text.replace("\r\n", "\n").replace('\n', "\r\n").encode_utf16().chain(Some(0)).collect();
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
        let result = (|| -> Result<()> {
            EmptyClipboard()?;
            let mem = GlobalAlloc(GMEM_MOVEABLE, wide.len() * 2)?;
            let ptr = GlobalLock(mem) as *mut u16;
            if ptr.is_null() {
                return Err(anyhow!("メモリを確保できませんでした"));
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
            let _ = GlobalUnlock(mem);
            SetClipboardData(CF_UNICODETEXT.0 as u32, Some(HANDLE(mem.0)))?;
            Ok(())
        })();
        let _ = CloseClipboard();
        result
    }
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

    fn paste_into(&self, target: &TargetWindow, text: &str) -> Result<()> {
        set_clipboard_text(text)?;
        let h = hwnd(target.handle);
        focus(h)?;
        std::thread::sleep(Duration::from_millis(60));
        // Ctrl+Shift+Enter などで押されたままの修飾キーを離してから Ctrl+V
        let inputs = [
            key(VK_SHIFT, true),
            key(VK_MENU, true),
            key(VK_LWIN, true),
            key(VK_RWIN, true),
            key(VK_CONTROL, false),
            key(VK_V, false),
            key(VK_V, true),
            key(VK_CONTROL, true),
        ];
        let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
        if sent as usize != inputs.len() {
            bail!("キー入力を送れませんでした");
        }
        Ok(())
    }

    fn clipboard_history(&self, limit: usize) -> Vec<String> {
        clipboard_history(limit).unwrap_or_default()
    }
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
