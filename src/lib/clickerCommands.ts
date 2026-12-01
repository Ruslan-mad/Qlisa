import { invoke } from "@tauri-apps/api/core";

export interface ClickerStatus {
  device_id: string | null;
  device_label: string | null;
  connected: boolean;
  previous_key: string | null;
  next_key: string | null;
  previous_vkey: number | null;
  next_vkey: number | null;
  error: string | null;
  binding: "previous" | "next" | null;
}

export interface ClickerDevice { id: string; label: string }
export const getClickerStatus = () => invoke<ClickerStatus>("get_clicker_status");
export const listClickerDevices = () => invoke<ClickerDevice[]>("list_clicker_devices");
export const beginClickerBinding = (deviceId: string, direction: "previous" | "next") =>
  invoke<void>("begin_clicker_binding", { deviceId, direction });
export const cancelClickerBinding = () => invoke<void>("cancel_clicker_binding");
export const forgetClicker = () => invoke<void>("forget_clicker");
