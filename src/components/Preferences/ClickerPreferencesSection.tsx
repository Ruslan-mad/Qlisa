import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  beginClickerBinding,
  cancelClickerBinding,
  forgetClicker,
  getClickerStatus,
  listClickerDevices,
  type ClickerDevice,
  type ClickerStatus,
} from "../../lib/clickerCommands";
import { useLocale } from "../../i18n";

const emptyStatus: ClickerStatus = {
  device_id: null, device_label: null, connected: false,
  previous_key: null, next_key: null, previous_vkey: null,
  next_vkey: null, error: null, binding: null,
};

export function ClickerPreferencesSection() {
  const { locale } = useLocale();
  const en = locale === "en";
  const [status, setStatus] = useState(emptyStatus);
  const [devices, setDevices] = useState<ClickerDevice[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = async () => {
    const [nextStatus, nextDevices] = await Promise.all([getClickerStatus(), listClickerDevices()]);
    setStatus(nextStatus);
    setDevices(nextDevices);
    setDeviceId((current) => current && nextDevices.some((device) => device.id === current)
      ? current
      : nextDevices.find((device) => device.id === nextStatus.device_id)?.id ?? nextDevices[0]?.id ?? "");
  };

  useEffect(() => {
    let active = true;
    let unlistenStatus: (() => void) | undefined;
    let unlistenCapture: (() => void) | undefined;
    void Promise.all([
      listen<ClickerStatus>("clicker-status-changed", (event) => setStatus(event.payload)),
      listen<{ error?: string; key?: string }>("clicker-binding-captured", (event) => {
        setStatus((current) => ({ ...current, binding: null }));
        setError(event.payload.error ?? null);
      }),
    ]).then(async ([statusListener, captureListener]) => {
      if (!active) { statusListener(); captureListener(); return; }
      unlistenStatus = statusListener;
      unlistenCapture = captureListener;
      try { await refresh(); } catch (reason) { setError(String(reason)); }
      finally { setLoading(false); }
    }).catch((reason) => { setError(String(reason)); setLoading(false); });
    return () => {
      active = false;
      unlistenStatus?.();
      unlistenCapture?.();
      void cancelClickerBinding();
    };
  }, []);

  const bind = async (direction: "previous" | "next") => {
    if (!deviceId) return;
    setError(null);
    try { await beginClickerBinding(deviceId, direction); }
    catch (reason) { setError(String(reason)); }
  };
  const cancel = async () => {
    try { await cancelClickerBinding(); } catch (reason) { setError(String(reason)); }
  };
  const forget = async () => {
    setError(null);
    try { await forgetClicker(); await refresh(); }
    catch (reason) { setError(String(reason)); }
  };

  const buttonStyle: React.CSSProperties = {
    border: "1px solid var(--wc-border)", borderRadius: 4, padding: "6px 10px",
    background: "var(--wc-bg-panel)", color: "var(--wc-text-primary)", cursor: "pointer",
    fontSize: 12, whiteSpace: "nowrap",
  };
  const hint = en
    ? "Qlisa listens only to Page Up and Page Down from the selected device. Other keyboards and keys keep their normal behavior."
    : "Qlisa принимает только Page Up и Page Down с выбранного устройства. Остальные клавиатуры и клавиши работают как обычно.";

  return (
    <section style={{ maxWidth: 620 }}>
      <div style={{ marginBottom: 20 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: "var(--wc-text-bright)", marginBottom: 7 }}>
          {en ? "Presenter remote" : "Кликер презентаций"}
        </div>
        <div style={{ fontSize: 12, lineHeight: 1.5, color: "var(--wc-text-secondary)" }}>{hint}</div>
        <div style={{ fontSize: 11, marginTop: 6, color: "var(--wc-text-faint)" }}>
          {en ? "Bindings save automatically on this computer and are not stored in the show file." : "Привязки сохраняются автоматически на этом компьютере и не попадают в файл проекта."}
        </div>
      </div>

      <div style={{ border: "1px solid var(--wc-border)", borderRadius: 6, padding: 14, marginBottom: 14 }}>
        <div style={{ fontSize: 11, color: "var(--wc-text-muted)", textTransform: "uppercase", letterSpacing: ".06em", marginBottom: 10 }}>
          {en ? "Device" : "Устройство"}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
          <span style={{ width: 8, height: 8, borderRadius: 8, flexShrink: 0, background: status.connected ? "#25d692" : "#64748b" }} />
          <span style={{ color: "var(--wc-text-primary)", fontSize: 12 }}>
            {status.device_label
              ? `${status.device_label} · ${status.connected ? (en ? "connected" : "подключён") : (en ? "disconnected" : "не подключён")}`
              : en ? "No remote bound" : "Пульт не привязан"}
          </span>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <select value={deviceId} onChange={(event) => setDeviceId(event.target.value)} disabled={loading || devices.length === 0}
            style={{ flex: 1, minWidth: 0, padding: "6px 8px", background: "var(--wc-bg-input)", color: "var(--wc-text-primary)", border: "1px solid var(--wc-border)", borderRadius: 4 }}>
            {devices.length === 0 && <option value="">{en ? "No keyboard device found" : "Клавиатура не найдена"}</option>}
            {devices.map((device, index) => <option key={device.id} value={device.id}>{device.label}{devices.filter((item) => item.label === device.label).length > 1 ? ` · ${index + 1}` : ""}</option>)}
          </select>
          <button style={buttonStyle} onClick={() => void refresh().catch((reason) => setError(String(reason)))} disabled={loading}>{en ? "Refresh" : "Обновить"}</button>
        </div>
      </div>

      <div style={{ border: "1px solid var(--wc-border)", borderRadius: 6, padding: 14, marginBottom: 14 }}>
        <div style={{ fontSize: 11, color: "var(--wc-text-muted)", textTransform: "uppercase", letterSpacing: ".06em", marginBottom: 12 }}>
          {en ? "Paging buttons" : "Кнопки перелистывания"}
        </div>
        {(["previous", "next"] as const).map((direction) => {
          const label = direction === "previous" ? (en ? "Previous" : "Назад") : (en ? "Next" : "Вперёд");
          const key = direction === "previous" ? status.previous_key : status.next_key;
          const isBinding = status.binding === direction;
          return (
            <div key={direction} style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 9 }}>
              <span style={{ width: 90, fontSize: 12, color: "var(--wc-text-secondary)" }}>{label}</span>
              <kbd style={{ minWidth: 88, textAlign: "center", padding: "4px 8px", border: "1px solid var(--wc-border)", borderRadius: 4, color: "var(--wc-text-bright)", fontSize: 11 }}>
                {key ?? (en ? "Not set" : "Не задана")}
              </kbd>
              <button style={buttonStyle} onClick={() => void bind(direction)} disabled={!deviceId || loading || Boolean(status.binding) || Boolean(status.error)}>
                {isBinding ? (en ? "Press Page Up/Down…" : "Нажмите Page Up/Down…") : en ? "Bind" : "Назначить"}
              </button>
            </div>
          );
        })}
        {status.binding && <button style={buttonStyle} onClick={() => void cancel()}>{en ? "Cancel binding" : "Отменить привязку"}</button>}
      </div>

      {(status.error || error) && <div role="alert" style={{ color: "#fb7185", fontSize: 12, marginBottom: 12 }}>{status.error ?? error}</div>}
      <button style={{ ...buttonStyle, color: "var(--wc-text-secondary)" }} onClick={() => void forget()} disabled={!status.device_id && !status.binding}>
        {en ? "Forget device and bindings" : "Забыть устройство и кнопки"}
      </button>
    </section>
  );
}
