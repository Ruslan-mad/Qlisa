import type { NormalizationJob } from "../../stores/normalizationQueue";

export interface CueHistoryEntry {
  id: number;
  kind: "added" | "removed" | "moved" | "edited" | "normalized";
  cues: { id: string; name: string; changes: string[] }[];
  created_at_ms: number;
}

export function visibleNormalizationJobs(jobs: readonly NormalizationJob[]) {
  // A committed normalization appears in the edit history, where it can be undone.
  return jobs.filter((job) => job.status !== "done");
}

export function historyUndoSelection(entries: readonly CueHistoryEntry[], target: CueHistoryEntry) {
  const head = entries[0];
  return head ? { expectedHeadId: head.id, targetId: target.id } : null;
}

const fieldLabels: Record<string, readonly [string, string]> = {
  added: ["Добавили кью", "Cue added"],
  removed: ["Удалили кью", "Cue removed"],
  moved: ["Переместили кью", "Cue moved"],
  name: ["Название", "Name"],
  number: ["Номер", "Number"],
  notes: ["Заметки", "Notes"],
  color: ["Цвет", "Color"],
  volume_db: ["Громкость", "Volume"],
  muted: ["Отключение звука", "Mute"],
  pan: ["Панорама", "Pan"],
  normalization_enabled: ["Нормализацию включили", "Normalization enabled"],
  normalization_disabled: ["Нормализацию выключили", "Normalization disabled"],
  normalization: ["Профиль нормализации", "Normalization profile"],
  loop_count: ["Цикл", "Loop"],
  slices: ["Цикл и срезы", "Loop and slices"],
  image_effect: ["Эффект изображения", "Image effect"],
  start_time_ms: ["Обрезка", "Trim"],
  end_time_ms: ["Обрезка", "Trim"],
  output_id: ["Видеовыходы", "Video outputs"],
  output_ids: ["Видеовыходы", "Video outputs"],
  output_surface_id: ["Видеовыходы", "Video outputs"],
  screen_index: ["Видеовыходы", "Video outputs"],
  output_patch_id: ["Аудиовыход", "Audio output"],
  input_patch_id: ["Аудиовход", "Audio input"],
  input_channels: ["Входные каналы", "Input channels"],
  geometry: ["Геометрия", "Geometry"],
  geometry_by_output: ["Геометрия", "Geometry"],
  layer_style: ["Стиль слоя", "Layer style"],
  gain_envelope: ["Огибающая громкости", "Volume envelope"],
  level_matrix: ["Матрица уровней", "Level matrix"],
  fade_in_ms: ["Плавное появление", "Fade in"],
  fade_in_curve: ["Плавное появление", "Fade in"],
  fade_out_ms: ["Плавное затухание", "Fade out"],
  fade_out_curve: ["Плавное затухание", "Fade out"],
  video_fade_in_ms: ["Появление видео", "Video fade in"],
  video_fade_in_curve: ["Появление видео", "Video fade in"],
  video_fade_out_ms: ["Затухание видео", "Video fade out"],
  video_fade_out_curve: ["Затухание видео", "Video fade out"],
  fade_curve: ["Кривая перехода", "Fade curve"],
  fade_shapes: ["Кривая перехода", "Fade curve"],
  fade_duration_ms: ["Длительность перехода", "Fade duration"],
  fade_volume: ["Переход громкости", "Volume fade"],
  target_volume_db: ["Целевая громкость", "Target volume"],
  target_brightness_pct: ["Целевая яркость", "Target brightness"],
  target_pan: ["Целевая панорама", "Target pan"],
  target_cue_id: ["Целевые кью", "Target cues"],
  target_cue_ids: ["Целевые кью", "Target cues"],
  target_cue_number: ["Целевые кью", "Target cues"],
  target_cue_numbers: ["Целевые кью", "Target cues"],
  file_path: ["Файл", "File"],
  is_disabled: ["Доступность кью", "Cue enabled"],
  rate: ["Скорость", "Rate"],
  playback_rate: ["Скорость", "Playback rate"],
  pre_wait_ms: ["Пауза до запуска", "Pre-wait"],
  post_wait_ms: ["Пауза после запуска", "Post-wait"],
  continue_mode: ["Автопереход", "Continue mode"],
  display_duration_ms: ["Время показа", "Display duration"],
  wait_duration_ms: ["Длительность ожидания", "Wait duration"],
  hold_last_frame: ["Удержание последнего кадра", "Hold last frame"],
  background_screensaver: ["Фоновый режим", "Background mode"],
  stop_at_end: ["Остановка в конце", "Stop at end"],
  hard_stop_mode: ["Принудительная остановка", "Hard stop"],
  group_mode: ["Режим группы", "Group mode"],
  source: ["Источник", "Source"],
  ndi_quality: ["Качество NDI", "NDI quality"],
  url: ["Адрес страницы", "Page URL"],
  reload_on_go: ["Обновление страницы при запуске", "Reload on GO"],
  zoom: ["Масштаб", "Zoom"],
  memo_text: ["Текст заметки", "Memo text"],
  text: ["Текст", "Text"],
  font: ["Шрифт", "Font"],
  font_size: ["Размер шрифта", "Font size"],
  text_color: ["Цвет текста", "Text color"],
  position: ["Положение", "Position"],
  messages: ["Сообщения", "Messages"],
  port_name: ["Порт", "Port"],
  midi_port: ["Порт MIDI", "MIDI port"],
  tc_type: ["Тип таймкода", "Timecode type"],
  start_frame: ["Начальный кадр", "Start frame"],
  end_frame: ["Конечный кадр", "End frame"],
  targets: ["Цели", "Targets"],
  fade: ["Переход", "Fade"],
  command: ["Команда", "Command"],
  args: ["Аргументы", "Arguments"],
  working_dir: ["Рабочая папка", "Working directory"],
  timeout_ms: ["Время ожидания", "Timeout"],
  crossfade_in_ms: ["Переход при входе", "Crossfade in"],
  crossfade_out_ms: ["Переход при выходе", "Crossfade out"],
  playlist_loop: ["Цикл плейлиста", "Playlist loop"],
  finish_and_hide: ["Скрытие по завершении", "Hide on finish"],
  format: ["Формат", "Format"],
  mode: ["Режим", "Mode"],
  sound_start: ["Звук запуска", "Start sound"],
  sound_start_path: ["Файл звука запуска", "Start sound file"],
  sound_start_preset: ["Звуковой сигнал запуска", "Start sound preset"],
  sound_end: ["Звук завершения", "End sound"],
  sound_end_path: ["Файл звука завершения", "End sound file"],
  sound_end_preset: ["Звуковой сигнал завершения", "End sound preset"],
  sound_patch_id: ["Аудиовыход", "Audio output"],
  sound_volume: ["Громкость звука", "Sound volume"],
  timer_duration_ms: ["Длительность таймера", "Timer duration"],
};

export function historyChangeLabels(changes: readonly string[], locale: "ru" | "en") {
  return [...new Set(changes.map((key) => fieldLabels[key]?.[locale === "ru" ? 0 : 1] ?? key.replace(/_/g, " ")))];
}
export function historyPopoverPosition(
  trigger: Pick<DOMRect, "right" | "top" | "bottom">,
  viewport: { width: number; height: number },
) {
  const margin = 8;
  const width = Math.min(440, Math.max(1, viewport.width - 2 * margin));
  const below = viewport.height - trigger.bottom - 2 * margin;
  const above = trigger.top - 2 * margin;
  return {
    left: Math.max(margin, Math.min(trigger.right - width, viewport.width - width - margin)),
    top: below >= above ? trigger.bottom + margin : undefined,
    bottom: below < above ? viewport.height - trigger.top + margin : undefined,
    width,
    maxHeight: Math.max(1, Math.min(540, Math.max(below, above))),
  };
}
