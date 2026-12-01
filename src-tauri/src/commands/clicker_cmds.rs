use crate::clicker::{self, ClickerDirection};

#[tauri::command]
pub fn get_clicker_status() -> Result<clicker::ClickerStatus, String> {
    clicker::status()
}

#[tauri::command]
pub fn list_clicker_devices() -> Result<Vec<clicker::ClickerDevice>, String> {
    clicker::devices()
}

#[tauri::command]
pub fn begin_clicker_binding(device_id: String, direction: ClickerDirection) -> Result<(), String> {
    clicker::begin_binding(device_id, direction)
}

#[tauri::command]
pub fn forget_clicker() -> Result<(), String> {
    clicker::forget()
}

#[tauri::command]
pub fn cancel_clicker_binding() -> Result<(), String> {
    clicker::cancel_binding()
}
