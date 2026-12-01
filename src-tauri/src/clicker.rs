//! Machine-local presenter clicker input.
//!
//! Windows Raw Input observes the selected keyboard without installing a
//! system-wide keyboard hook or suppressing legacy input for other apps.

use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::Emitter;

const STATUS_EVENT: &str = "clicker-status-changed";
const CAPTURE_EVENT: &str = "clicker-binding-captured";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ClickerDirection {
    Previous,
    Next,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct ClickerConfig {
    device_path: Option<String>,
    previous_vkey: Option<u16>,
    next_vkey: Option<u16>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ClickerStatus {
    pub device_id: Option<String>,
    pub device_label: Option<String>,
    pub connected: bool,
    pub previous_key: Option<String>,
    pub next_key: Option<String>,
    pub previous_vkey: Option<u16>,
    pub next_vkey: Option<u16>,
    pub error: Option<String>,
    pub binding: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ClickerDevice {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone)]
struct PendingBinding {
    device_path: String,
    direction: ClickerDirection,
}

struct Service {
    app: tauri::AppHandle,
    config: Arc<Mutex<ClickerConfig>>,
    pending: Arc<Mutex<Option<PendingBinding>>>,
    startup_error: Arc<Mutex<Option<String>>>,
}

static SERVICE: OnceLock<Arc<Service>> = OnceLock::new();

fn config_path() -> PathBuf {
    crate::machine_config::config_base_dir()
        .join("Inkue")
        .join("clicker.json")
}

fn load_config() -> ClickerConfig {
    fs::read_to_string(config_path())
        .ok()
        .and_then(|value| serde_json::from_str(&value).ok())
        .unwrap_or_default()
}

fn save_config(config: &ClickerConfig) -> Result<(), String> {
    crate::machine_config::save_machine_json("clicker.json", config)
        .map_err(|error| error.to_string())
}

fn service() -> Result<&'static Arc<Service>, String> {
    SERVICE
        .get()
        .ok_or_else(|| "Clicker input is not ready".to_string())
}

pub fn initialize(app: tauri::AppHandle) -> Result<(), String> {
    let config = Arc::new(Mutex::new(load_config()));
    let pending = Arc::new(Mutex::new(None));
    let startup_error = Arc::new(Mutex::new(None));
    let service = Arc::new(Service {
        app: app.clone(),
        config: config.clone(),
        pending: pending.clone(),
        startup_error: startup_error.clone(),
    });
    SERVICE
        .set(service)
        .map_err(|_| "Clicker input is already initialized".to_string())?;

    #[cfg(target_os = "windows")]
    if let Err(error) = windows_input::start(app, config, pending, startup_error.clone()) {
        if let Ok(mut slot) = startup_error.lock() {
            *slot = Some(error.clone());
        }
        return Err(error);
    }

    #[cfg(not(target_os = "windows"))]
    let _ = (app, config, pending);

    Ok(())
}

pub fn status() -> Result<ClickerStatus, String> {
    status_from(service()?)
}

pub fn devices() -> Result<Vec<ClickerDevice>, String> {
    #[cfg(target_os = "windows")]
    {
        return Ok(windows_input::list_devices());
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(Vec::new())
    }
}

pub fn begin_binding(device_id: String, direction: ClickerDirection) -> Result<(), String> {
    let service = service()?;
    #[cfg(target_os = "windows")]
    let device_path =
        windows_input::path_for_id(&device_id).ok_or("Выбранная клавиатура уже отключена")?;
    #[cfg(not(target_os = "windows"))]
    let device_path = {
        let _ = device_id;
        return Err("Фоновый кликер доступен только в Windows".into());
    };

    *service.pending.lock().map_err(|error| error.to_string())? = Some(PendingBinding {
        device_path,
        direction,
    });
    emit_status(service);
    Ok(())
}

pub fn forget() -> Result<(), String> {
    let service = service()?;
    *service.pending.lock().map_err(|error| error.to_string())? = None;
    let next = ClickerConfig::default();
    save_config(&next)?;
    *service.config.lock().map_err(|error| error.to_string())? = next;
    emit_status(service);
    Ok(())
}

pub fn cancel_binding() -> Result<(), String> {
    let service = service()?;
    *service.pending.lock().map_err(|error| error.to_string())? = None;
    emit_status(service);
    Ok(())
}

fn emit_status(service: &Service) {
    if let Ok(value) = status_from(service) {
        let _ = service.app.emit(STATUS_EVENT, value);
    }
}

fn status_from(service: &Service) -> Result<ClickerStatus, String> {
    let config = service
        .config
        .lock()
        .map_err(|error| error.to_string())?
        .clone();
    let pending = service
        .pending
        .lock()
        .map_err(|error| error.to_string())?
        .clone();
    let active_device_path = pending
        .as_ref()
        .map(|binding| binding.device_path.as_str())
        .or(config.device_path.as_deref());
    #[cfg(target_os = "windows")]
    let connected = active_device_path.is_some_and(windows_input::device_is_connected);
    #[cfg(not(target_os = "windows"))]
    let connected = false;
    Ok(ClickerStatus {
        device_id: active_device_path.map(device_id),
        device_label: active_device_path.map(device_label),
        connected,
        previous_key: config.previous_vkey.map(key_label),
        next_key: config.next_vkey.map(key_label),
        previous_vkey: config.previous_vkey,
        next_vkey: config.next_vkey,
        error: service
            .startup_error
            .lock()
            .ok()
            .and_then(|value| value.clone()),
        binding: pending.as_ref().map(|pending| match pending.direction {
            ClickerDirection::Previous => "previous".into(),
            ClickerDirection::Next => "next".into(),
        }),
    })
}

fn device_label(path: &str) -> String {
    let descriptor = path.split('#').nth(1).unwrap_or("HID");
    let vid = descriptor
        .split('&')
        .find(|part| part.starts_with("VID_"))
        .unwrap_or("VID_????");
    let pid = descriptor
        .split('&')
        .find(|part| part.starts_with("PID_"))
        .unwrap_or("PID_????");
    format!("HID {vid} / {pid}")
}

fn device_id(path: &str) -> String {
    format!("{:x}", Sha256::digest(path.as_bytes()))
}

pub(crate) fn key_label(vkey: u16) -> String {
    match vkey {
        0x08 => "Backspace".into(),
        0x09 => "Tab".into(),
        0x0D => "Enter".into(),
        0x1B => "Esc".into(),
        0x20 => "Space".into(),
        0x21 => "Page Up".into(),
        0x22 => "Page Down".into(),
        0x23 => "End".into(),
        0x24 => "Home".into(),
        0x25 => "←".into(),
        0x26 => "↑".into(),
        0x27 => "→".into(),
        0x28 => "↓".into(),
        0x30..=0x39 | 0x41..=0x5A => char::from_u32(vkey as u32).unwrap_or('?').to_string(),
        0x70..=0x87 => format!("F{}", vkey - 0x6F),
        _ => format!("VK {vkey:02X}"),
    }
}

fn accept_key(service: &Service, device_path: &str, vkey: u16) -> Option<ClickerDirection> {
    // Ignore modifier/system keys while learning. Raw Input never blocks their
    // normal Windows delivery, and refusing them avoids surprising bindings.
    if !matches!(vkey, 0x21 | 0x22) {
        return None;
    }
    if let Ok(mut pending) = service.pending.lock() {
        if let Some(binding) = pending.as_ref() {
            if binding.device_path != device_path {
                return None;
            }
            let direction = binding.direction;
            if let Ok(mut config) = service.config.lock() {
                let mut next = config.clone();
                if next
                    .device_path
                    .as_deref()
                    .is_some_and(|path| path != device_path)
                {
                    next = ClickerConfig::default();
                }
                if (direction == ClickerDirection::Previous && next.next_vkey == Some(vkey))
                    || (direction == ClickerDirection::Next && next.previous_vkey == Some(vkey))
                {
                    drop(config);
                    *pending = None;
                    drop(pending);
                    let _ = service.app.emit(
                        CAPTURE_EVENT,
                        serde_json::json!({"error":"Для двух направлений нужны разные кнопки"}),
                    );
                    emit_status(service);
                    return None;
                }
                next.device_path = Some(device_path.to_string());
                match direction {
                    ClickerDirection::Previous => next.previous_vkey = Some(vkey),
                    ClickerDirection::Next => next.next_vkey = Some(vkey),
                }
                if let Err(error) = save_config(&next) {
                    drop(config);
                    *pending = None;
                    drop(pending);
                    let _ = service.app.emit(CAPTURE_EVENT, serde_json::json!({"error":format!("Не удалось сохранить привязку: {error}")}));
                    emit_status(service);
                    return None;
                }
                *config = next;
            }
            *pending = None;
            drop(pending);
            let _ = service.app.emit(
                CAPTURE_EVENT,
                serde_json::json!({
                    "direction": direction,
                    "key": key_label(vkey),
                }),
            );
            emit_status(service);
            return None;
        }
    }

    let config = service.config.lock().ok()?;
    if config.device_path.as_deref() != Some(device_path) {
        return None;
    }
    if config.previous_vkey == Some(vkey) {
        Some(ClickerDirection::Previous)
    } else if config.next_vkey == Some(vkey) {
        Some(ClickerDirection::Next)
    } else {
        None
    }
}

fn is_bound_or_learning_device(service: &Service, device_path: &str) -> bool {
    let bound_path = service
        .config
        .lock()
        .ok()
        .and_then(|config| config.device_path.clone());
    let pending_path = service
        .pending
        .lock()
        .ok()
        .and_then(|pending| pending.as_ref().map(|binding| binding.device_path.clone()));
    device_path_matches(device_path, bound_path.as_deref(), pending_path.as_deref())
}

fn device_path_matches(
    event_path: &str,
    bound_path: Option<&str>,
    pending_path: Option<&str>,
) -> bool {
    bound_path == Some(event_path) || pending_path == Some(event_path)
}

fn is_new_keydown(
    pressed: &mut std::collections::HashSet<(String, u16)>,
    path: &str,
    vkey: u16,
    is_break: bool,
) -> bool {
    if !matches!(vkey, 0x21 | 0x22) {
        return false;
    }
    let key = (path.to_string(), vkey);
    if is_break {
        pressed.remove(&key);
        false
    } else {
        pressed.insert(key)
    }
}

#[cfg(test)]
mod tests {
    use super::{device_path_matches, is_new_keydown};
    use std::collections::HashSet;

    #[test]
    fn foreign_devices_and_non_paging_keys_are_filtered_before_tracking() {
        let mut pressed = HashSet::new();
        assert!(!device_path_matches("keyboard-b", Some("keyboard-a"), None));
        assert!(!is_new_keydown(&mut pressed, "keyboard-a", 0x41, false));
        assert!(pressed.is_empty());
    }

    #[test]
    fn learning_and_bound_devices_get_one_step_per_press_release_cycle() {
        let mut pressed = HashSet::new();
        assert!(device_path_matches("remote", None, Some("remote")));
        assert!(is_new_keydown(&mut pressed, "remote", 0x22, false));
        assert!(!is_new_keydown(&mut pressed, "remote", 0x22, false));
        assert!(!is_new_keydown(&mut pressed, "remote", 0x22, true));
        assert!(is_new_keydown(&mut pressed, "remote", 0x22, false));
    }
}

#[cfg(target_os = "windows")]
mod windows_input {
    use super::*;
    use std::{collections::HashSet, mem::size_of, ptr};
    use tauri::Manager;
    use windows_sys::Win32::{
        Foundation::{HANDLE, HWND, LPARAM, LRESULT, WPARAM},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Input::{
                GetRawInputData, GetRawInputDeviceInfoW, GetRawInputDeviceList,
                RegisterRawInputDevices, RAWINPUT, RAWINPUTDEVICE, RAWINPUTDEVICELIST,
                RIDEV_DEVNOTIFY, RIDEV_INPUTSINK, RIDI_DEVICENAME, RID_INPUT, RIM_TYPEKEYBOARD,
            },
            WindowsAndMessaging::{
                CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
                GetWindowLongPtrW, RegisterClassW, SetWindowLongPtrW, TranslateMessage,
                CREATESTRUCTW, GIDC_ARRIVAL, GIDC_REMOVAL, GWLP_USERDATA, HWND_MESSAGE, MSG,
                RI_KEY_BREAK, WM_INPUT, WM_INPUT_DEVICE_CHANGE, WM_NCCREATE, WNDCLASSW,
            },
        },
    };

    const CLASS_NAME: &[u16] = &[
        81, 108, 105, 115, 97, 82, 97, 119, 73, 110, 112, 117, 116, 0,
    ];

    struct WindowContext {
        service: Arc<Service>,
        pressed: HashSet<(String, u16)>,
    }

    pub fn start(
        app: tauri::AppHandle,
        config: Arc<Mutex<ClickerConfig>>,
        pending: Arc<Mutex<Option<PendingBinding>>>,
        startup_error: Arc<Mutex<Option<String>>>,
    ) -> Result<(), String> {
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(1);
        let service = Arc::new(Service {
            app,
            config,
            pending,
            startup_error,
        });
        std::thread::Builder::new()
            .name("qlisa-raw-clicker".into())
            .spawn(move || unsafe {
                let _ = run_window(service, ready_tx);
            })
            .map_err(|error| error.to_string())?;
        ready_rx
            .recv_timeout(std::time::Duration::from_secs(3))
            .map_err(|error| format!("Не удалось запустить фоновый ввод пульта: {error}"))?
    }

    unsafe fn run_window(
        service: Arc<Service>,
        ready: std::sync::mpsc::SyncSender<Result<(), String>>,
    ) -> Result<(), String> {
        let instance = GetModuleHandleW(ptr::null());
        let window_class = WNDCLASSW {
            style: 0,
            lpfnWndProc: Some(window_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: instance,
            hIcon: 0,
            hCursor: 0,
            hbrBackground: 0,
            lpszMenuName: ptr::null(),
            lpszClassName: CLASS_NAME.as_ptr(),
        };
        if RegisterClassW(&window_class) == 0 {
            let _ = ready.send(Err("Не удалось создать окно Raw Input".into()));
            return Err("RegisterClassW failed".into());
        }
        let context = Box::new(WindowContext {
            service: service.clone(),
            pressed: HashSet::new(),
        });
        let context_ptr = Box::into_raw(context);
        let hwnd = CreateWindowExW(
            0,
            CLASS_NAME.as_ptr(),
            CLASS_NAME.as_ptr(),
            0,
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            0,
            instance,
            context_ptr.cast(),
        );
        if hwnd == 0 {
            drop(Box::from_raw(context_ptr));
            let _ = ready.send(Err("Не удалось создать окно Raw Input".into()));
            return Err("CreateWindowExW failed".into());
        }
        let device = RAWINPUTDEVICE {
            usUsagePage: 1,
            usUsage: 6,
            dwFlags: RIDEV_INPUTSINK | RIDEV_DEVNOTIFY,
            hwndTarget: hwnd,
        };
        if RegisterRawInputDevices(&device, 1, size_of::<RAWINPUTDEVICE>() as u32) == 0 {
            DestroyWindow(hwnd);
            drop(Box::from_raw(context_ptr));
            let _ = ready.send(Err("Windows отказал в регистрации Raw Input".into()));
            return Err("RegisterRawInputDevices failed".into());
        }
        let _ = ready.send(Ok(()));
        emit_status(&service);
        let mut message: MSG = std::mem::zeroed();
        while GetMessageW(&mut message, hwnd, 0, 0) > 0 {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        DestroyWindow(hwnd);
        drop(Box::from_raw(context_ptr));
        Ok(())
    }

    unsafe extern "system" fn window_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if message == WM_NCCREATE {
            let create = &*(lparam as *const CREATESTRUCTW);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, create.lpCreateParams as isize);
        }
        let context_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut WindowContext;
        let Some(context) = context_ptr.as_mut() else {
            return DefWindowProcW(hwnd, message, wparam, lparam);
        };
        match message {
            WM_INPUT => {
                if let Some((device_path, vkey, is_break)) = read_key(lparam) {
                    if !is_bound_or_learning_device(&context.service, &device_path) {
                        return DefWindowProcW(hwnd, message, wparam, lparam);
                    }
                    if is_new_keydown(&mut context.pressed, &device_path, vkey, is_break) {
                        if let Some(direction) = accept_key(&context.service, &device_path, vkey) {
                            let state = context.service.app.state::<crate::state::AppState>();
                            let direction = match direction {
                                ClickerDirection::Previous => "previous",
                                ClickerDirection::Next => "next",
                            };
                            let _ =
                                crate::commands::transport_cmds::step_latest_active_presentation(
                                    &context.service.app,
                                    state.inner(),
                                    direction,
                                );
                        }
                    }
                }
                DefWindowProcW(hwnd, message, wparam, lparam)
            }
            WM_INPUT_DEVICE_CHANGE
                if wparam == GIDC_ARRIVAL as usize || wparam == GIDC_REMOVAL as usize =>
            {
                if wparam == GIDC_REMOVAL as usize {
                    context.pressed.clear();
                }
                let _ = lparam;
                emit_status(&context.service);
                0
            }
            _ => DefWindowProcW(hwnd, message, wparam, lparam),
        }
    }

    unsafe fn read_key(raw_handle: LPARAM) -> Option<(String, u16, bool)> {
        let raw_handle = raw_handle as windows_sys::Win32::UI::Input::HRAWINPUT;
        let mut byte_count = 0u32;
        let result = GetRawInputData(
            raw_handle,
            RID_INPUT,
            ptr::null_mut(),
            &mut byte_count,
            size_of::<windows_sys::Win32::UI::Input::RAWINPUTHEADER>() as u32,
        );
        let minimum_size = size_of::<windows_sys::Win32::UI::Input::RAWINPUTHEADER>()
            + size_of::<windows_sys::Win32::UI::Input::RAWKEYBOARD>();
        if result == u32::MAX || byte_count < minimum_size as u32 {
            return None;
        }
        let mut bytes = vec![0u64; (byte_count as usize + 7) / 8];
        let result = GetRawInputData(
            raw_handle,
            RID_INPUT,
            bytes.as_mut_ptr().cast(),
            &mut byte_count,
            size_of::<windows_sys::Win32::UI::Input::RAWINPUTHEADER>() as u32,
        );
        if result == u32::MAX {
            return None;
        }
        let raw = &*(bytes.as_ptr() as *const RAWINPUT);
        if raw.header.dwSize as usize > byte_count as usize
            || (raw.header.dwSize as usize) < minimum_size
        {
            return None;
        }
        if raw.header.dwType != RIM_TYPEKEYBOARD {
            return None;
        }
        let keyboard = raw.data.keyboard;
        if !matches!(keyboard.VKey, 0x21 | 0x22) {
            return None;
        }
        Some((
            device_path(raw.header.hDevice)?,
            keyboard.VKey,
            keyboard.Flags & (RI_KEY_BREAK as u16) != 0,
        ))
    }

    unsafe fn device_path(device: HANDLE) -> Option<String> {
        let mut count = 0u32;
        let result = GetRawInputDeviceInfoW(device, RIDI_DEVICENAME, ptr::null_mut(), &mut count);
        if result == u32::MAX || count == 0 {
            return None;
        }
        let mut name = vec![0u16; count as usize + 1];
        let result = GetRawInputDeviceInfoW(
            device,
            RIDI_DEVICENAME,
            name.as_mut_ptr().cast(),
            &mut count,
        );
        if result == u32::MAX {
            return None;
        }
        Some(
            String::from_utf16_lossy(&name[..count as usize])
                .trim_end_matches('\0')
                .to_string(),
        )
    }

    pub fn list_devices() -> Vec<ClickerDevice> {
        unsafe {
            enumerate_devices()
                .into_iter()
                .map(|path| ClickerDevice {
                    id: device_id(&path),
                    label: device_label(&path),
                })
                .collect()
        }
    }

    pub fn path_for_id(id: &str) -> Option<String> {
        list_raw_paths()
            .into_iter()
            .find(|path| device_id(path) == id)
    }
    pub fn device_is_connected(path: &str) -> bool {
        list_raw_paths().iter().any(|candidate| candidate == path)
    }

    fn list_raw_paths() -> Vec<String> {
        unsafe { enumerate_devices() }
    }

    unsafe fn enumerate_devices() -> Vec<String> {
        let mut count = 0u32;
        if GetRawInputDeviceList(
            ptr::null_mut(),
            &mut count,
            size_of::<RAWINPUTDEVICELIST>() as u32,
        ) == u32::MAX
            || count == 0
        {
            return Vec::new();
        }
        let mut devices = vec![std::mem::zeroed::<RAWINPUTDEVICELIST>(); count as usize];
        let result = GetRawInputDeviceList(
            devices.as_mut_ptr(),
            &mut count,
            size_of::<RAWINPUTDEVICELIST>() as u32,
        );
        if result == u32::MAX {
            return Vec::new();
        }
        devices
            .into_iter()
            .filter(|device| device.dwType == RIM_TYPEKEYBOARD)
            .filter_map(|device| device_path(device.hDevice))
            .collect()
    }
}
