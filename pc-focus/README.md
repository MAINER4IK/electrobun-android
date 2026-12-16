# Focus — таймер глубокой работы для ПК

Небольшое десктопное и мобильное приложение на Electrobun: помидорный таймер с
сохранением сессий, статистикой за день и сериями дней. Один и тот же UI и
главный процесс собираются в нативное окно Windows (WebView2) и в Android APK.

## Что умеет

- Режимы **Focus 25**, **Short 5**, **Long 15**; старт, пауза, сброс.
- Горячие клавиши: `Space` — старт/пауза, `R` — сброс, `1`/`2`/`3` — режим.
- По завершении фокуса сессия уходит в Bun-процесс и сохраняется в JSON
  (`Utils.paths.userData`), затем обновляются счётчики.
- Статистика: минуты и сессии за сегодня, всего сессий, серия дней, точки по
  завершённым раундам.
- Кнопка **Clear** удаляет сегодняшние сессии.
- Звуковой сигнал по окончании (WebAudio, без внешних файлов).

## Структура

```
pc-focus/
├── electrobun.config.ts   # как собрать приложение (окно, view, копирование)
├── hutch.config.ts        # задачи Hutch и пин версии devkit
├── src/bun/index.ts       # главный процесс: окно, RPC, файл сессий
├── src/mainview/          # UI: index.html + index.css + index.ts
└── build/                 # результат сборки (в git не попадает)
```

Обмен между UI и Bun идёт через типизированный RPC
(`BrowserView.defineRPC` ↔ `Electroview.defineRPC`): `getState`,
`recordSession`, `clearToday`.

## Запуск

Из папки `pc-focus`:

```bash
hutch run dev      # сборка + окно + пересборка при изменениях
hutch run start    # собрать и запустить без watch
hutch run build    # стабильная сборка в build/
```

Отдельные команды: `hutch electrobun dev`, `hutch electrobun build --env=dev`
(в `build/dev-win-x64/…`), `hutch electrobun prepare` (обновить `.hutch/devkit`).

Готовый dev-билд можно открыть напрямую:

```powershell
.\build\dev-win-x64\Focus-dev\bin\launcher.exe
```

## Данные

Сессии лежат в
`%LOCALAPPDATA%\focus.electrobun.dev\dev\focus-sessions.json`
(путь также показан в самом приложении). Формат — массив объектов
`{ id, mode, seconds, finishedAt }`; запись и чтение делает Bun-процесс.

На Android тот же код пишет файл в приватный каталог приложения
(`files/focus-sessions.json` внутри sandbox-а), поэтому статистика живёт на
телефоне отдельно от ПК. Удалите файл (или `adb shell pm clear
focus.electrobun.dev`), чтобы начать с нуля.

## Android

Мобильная сборка запускается из корня репозитория CLI этого форка. В самом
`pc-focus` ничего менять не нужно: `build.android` не задан, поэтому packageId
(`focus.electrobun.dev`), имя и версия берутся из `app`, а SDK/ABI/формат
используют значения по умолчанию (`minSdk 24`, `targetSdk 36`, `arm64-v8a`).

```bash
# из корня репозитория
bun package/src/mobile/cli.ts android build --apk --root=pc-focus
bun package/src/mobile/cli.ts android run --device=<serial> --root=pc-focus --no-build
```

Готовый APK: `pc-focus/artifacts/android/Focus-0.1.0-debug.apk` (~50 МБ,
подписан debug-ключом). Сгенерированный Gradle-проект и web-payload лежат в
`pc-focus/build/mobile` (в git не попадают).

Что должно быть установлено локально:

- Android SDK + NDK (28.2.13676358) и JDK 17; Kotlin из Android Studio;
- Zig 0.17.0 в `%USERPROFILE%\.electrobun-tools\zig-0.17.0\zig.exe`
  (или `ELECTROBUN_ZIG`);
- Bun Android runtime `bun-linux-aarch64-android` (GitHub, v1.4.5) в
  `pc-focus/build/mobile/runtime/arm64-v8a/bun` (или `ELECTROBUN_BUN_ANDROID`).

UI адаптирован под телефон: в портрете — одна колонка, в ландшафте — компактный
циферблат, длинный экран прокручивается. Проверено на RMX3472 (Android 16,
arm64): таймер, звук, RPC-сохранение сессии и статистика работают, в логах
`logcat` ошибок нет.

## Заметки

- `hutch.config.ts` пинит devkit **2.0.7** — это собранный Windows-x64 devkit,
  который уже есть в локальном кэше Hutch (`~/.hutch/releases/electrobun`).
  Для этого форка можно поднять пин до `2.0.9-beta.24`, когда devkit будет
  доступен локально или через сервис артефактов.
- В проекте нет npm-зависимостей: `hutch install` не нужен, сборка идёт на
  встроенных средствах Hutch/Bun.
- Если окно не в фокусе, WebView2 троттлит таймеры; приложение догоняет время
  по `visibilitychange`/`focus`, а оставшееся время считается от `Date.now()`,
  поэтому счётчик не «уезжает».
