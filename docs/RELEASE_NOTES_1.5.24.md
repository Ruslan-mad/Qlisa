# Qlisa 1.5.24

## Русский

- Исправлено завершение группы в режиме «Последовательно» с действием «Без продолжения». Группа остаётся на текущем шаге до следующего GO и не завершает поздно запущенный дочерний Cue по старому общему таймеру.
- В Active Cues время карточки группы рассчитывается по реально работающим дочерним Cue. Группа, ожидающая ручной GO, больше не отображается как активное воспроизведение.
- В Cue List и Cart ожидающая GO-группа выглядит как готовая к следующему действию. Индикатор, фон и прогресс воспроизведения появляются снова, когда GO запускает дочерний Cue.
- При закрытии приложения группа, ожидающая GO без активных дочерних Cue, не вызывает предупреждение об активном воспроизведении.

## English

- Fixed completion for a group in Sequential mode with Do Not Continue. The group now waits for the next GO and does not complete a late-started child using the old aggregate timer.
- Active Cues now calculates a group's card timing from its children that are actually playing. A group parked for manual GO is no longer reported as active playback.
- In Cue List and Cart, a group waiting for GO now looks ready for the next action. Playback indicators, tint, and progress return when GO starts a child cue.
- Closing the app no longer warns about active playback when a group is waiting for GO and has no active children.
