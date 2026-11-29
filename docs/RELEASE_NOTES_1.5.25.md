# Qlisa 1.5.25

## Русский

- Добавлена нормализация громкости для Audio и Video по пиковому уровню или интегральной громкости LUFS. Режим LUFS учитывает ограничение True Peak. Применение профиля к Cue не меняет исходный файл; громкость Cue, огибающая и фейды остаются отдельными настройками.
- Окно нормализации показывает слои «Было» и «Станет» на общей шкале и отдельно для каналов L/R. Превью, Live и дорожки Number отображают активную нормализацию.
- Можно сохранить обработанный файл на месте или создать копию, выбрав весь файл или обрезанный фрагмент. Обрезанный фрагмент нельзя записать поверх исходника. Экспорт целого видео сохраняет видеоряд; при экспорте фрагмента видео перекодируется.
- Параметры нормализации сохраняются в проекте. При изменении медиа, обрезки или скорости устаревший профиль не применяется.

## English

- Added Peak and integrated LUFS normalization for Audio and Video. LUFS mode applies a True Peak ceiling. Applying a profile to a cue leaves the source file unchanged; cue volume, gain envelopes, and fades remain separate settings.
- The normalization dialog shows Before and After layers on one scale, with separate L/R channels. Preview, Live, and Number tracks display active normalization.
- Save the processed file in place or create a copy. Choose the whole file or the trimmed region. A trimmed region cannot replace the source file. Whole-file video export preserves the video stream; trimmed video is re-encoded.
- Normalization settings persist with the project. A profile no longer applies when its media, trim, or playback rate has changed.
