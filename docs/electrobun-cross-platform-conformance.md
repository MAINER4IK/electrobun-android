# Кроссплатформенное поведение Electrobun

## Как проверяется переносимость

[Android Lab](../android-lab/README.md) использует одну конфигурацию, один вход Bun, один WebView и один набор TypeScript-файлов. Сценарий **conformance** использует обычные `BrowserWindow`, `BrowserView.defineRPC` и `Electroview.defineRPC`. Сценарий корзины и команды состояния не импортируют Android SDK и не читают признак платформы. Другие кнопки лаборатории отдельно вызывают системные операции.

| Что проверяется | Наблюдаемый результат |
|---|---|
| Начальное состояние и две валидные команды | Ревизии 0 → 1 → 2, количество 0 → 2 → 5 |
| Ошибка с бизнес-ограничением | RPC возвращает `Invalid cart quantity`. Состояние после ошибки остаётся на ревизии 2 |
| Сохранение | Команда `read` перечитывает JSON из файловой системы Bun и возвращает 5 товаров и сумму 1495 центов |
| Параллельные RPC | Искусственно замедленный ответ для `α` и более быстрый для `β` соотносятся с исходными запросами. Тест сравнивает ID и результат каждого ответа |
| События | UI получает два события успешного обновления в порядке ревизий. Отклонённая операция не меняет журнал |
| UI | Документ отображает `5 items · 1495 cents · r2`. Проверка читает полученный DOM-текст |

Протоколы сохраняются кнопкой **Save JSON**. [Скрипт сравнения](../android-lab/assert-conformance.ts) требует отчёты обеих платформ, проверяет каждый протокол против ожидаемого и затем сравнивает их. Он не использует время исполнения, PID, системные пути, размеры окна и другие данные среды как доказательство эквивалентности. Unit-тест запускает тот же сценарий без WebView отдельно от интеграционного прогона.

Прогоны на Windows WebView2 и физическом ARM64 RMX3472 совпали по всем проверяемым полям. Оба отчёта прошли `assert-conformance.ts`. Дополнительные общие проверки Screen, JavaScript execution, navigation rules, RPC echo и ожидаемой RPC-ошибки прошли на обоих устройствах. [Windows](../android-lab/results/windows-conformance.json) и [Android](../android-lab/results/android-conformance.json).

## Где проходит граница общего SDK

Подробное сравнение платформенных API и прежние результаты находятся в [Phase 5](android-phase5-parity.md). Таблица ниже описывает состояние после исправлений.

| Слой | Единый контракт и остающиеся различия |
|---|---|
| Конфигурация и сборка | Android использует объявленный общий `build.bun.entrypoint`. `build.android.bun` позволяет переопределить binary, entrypoint и alias. `false` оставляет Android без Bun. Общие define, external, minify, sourcemap и alias передаются Android-бандлеру. У нативного ARM64 Bun свои системные зависимости. External-пакеты следует предоставить в обеих сборках |
| Bun и Zig | Бизнес-логика исполняется общим Bun-бандлом. Android Zig Core предоставляет совместимые Installation и Insights. Desktop работает через native wrapper, Kotlin владеет Android Activity и системными API. Закрытие Activity, завершение Bun и process death имеют разные последствия для памяти |
| Renderer и IPC | UI использует один `electrobun/view` и одинаковую RPC-схему. Android адаптер сериализует запросы в JSON и передаёт их через WebView → Kotlin → Bun. Новый путь Kotlin-плагинов использует тот же host bridge, ID запросов, progress, AbortSignal, таймауты и ошибки. Legacy IPC и плагины сохраняют отдельные точки входа. Прямое обращение WebView к Kotlin-плагинам не является публичным API |
| Window, BrowserView, Navigation | Одно окно и один BrowserView привязаны к Activity, повторное создание явно отклоняется. Viewport зависит от системных inset. На Android setSize, setPosition, minimize и maximize возвращают false и сохраняют реальные показания SDK. Правила навигации и main-frame load errors реализованы в Kotlin. Android разрешает загрузку доверенных view origins внутри WebView, внешние URL передаются системе. CEF, capture, часть фокусировки, управление вкладками и отдельные event фазы остаются платформенными |
| Session, Clipboard и Notifications | Синхронный SDK использует локальные снимки Bun. WebView cookies и хранилище Android остаются общими для Activity, полноценная изоляция desktop partitions отсутствует. Clipboard зависит от foreground policy. `showNotificationAsync` возвращает отказ Kotlin при отключении уведомлений, ОС всё ещё определяет показ и доставку tap |
| Файлы | Bun и Node работают с app-private путями на Android. Старый picker может вернуть cache path или URI, standalone Android SAF умеет открывать выдаваемые системой URI как потоки, сохранять и отпускать выданные OS grants. URI из Android нельзя передавать в Node fs как обычные пути |
| Lifecycle, deep links и capabilities | Supervisor владеет поколением Bun. Activity управляет native lifecycle, plugins восстанавливают состояние через Bundle, WebView восстанавливает историю при совпадении логического стартового URL. Pending и потоки после process death надо открывать заново. Android custom links используют `app.urlSchemes`. Проверенные HTTPS App Links требуют отдельной доменной конфигурации |
| Updater, Tray, Dock и process | Платформенные поверхности различаются. Android updater, Dock/Tray и встраивание Desktop shell отсутствуют. Исходники бизнес-логики могут быть общими, функции продукта на основе этих поверхностей требуют платформенной политики |

## Что перенесено из Tauri

Из Tauri использованы принципы отдельного реестра Kotlin команд, проверки разрешений до вызова, привязки plugin lifecycle к Activity, асинхронного завершения вызовов и использования `ContentResolver` для URI. Реестр Electrobun создаётся при сборке из деклараций проекта, а не через Rust или reflection. Capability выбирается доверенным Bun-кодом. Проверка allow/deny выполняется перед входом в Kotlin-плагин. SAF проверяет объявленные authorities, ранее выбранный документ и Android grant. Kotlin plugin API не является песочницей для самого кода плагина. [Реестр Tauri](https://docs.rs/crate/tauri/2.11.5/source/mobile/android/src/main/java/app/tauri/plugin/PluginManager.kt), [IPC authority Tauri](https://docs.rs/crate/tauri/2.11.5/source/src/ipc/authority.rs), [Android FS Tauri](https://docs.rs/crate/tauri-plugin-fs/2.5.2/source/android/src/main/java/FsPlugin.kt), [Wry WebViewClient](https://docs.rs/crate/wry/0.55.1/source/src/android/kotlin/RustWebViewClient.kt).

В первом Android-прогоне дополнительный тест плагина выявил замену строкового payload на пустой объект. После исправления Kotlin → Bun передаёт исходные JSON-значения. Новый тест проверяет строку, false, 0, null, массив и объект через TCP. Повторный запуск на RMX3472 подтвердил progress, plugin event, deny и AbortSignal. [Запуск с обнаруженным сбоем](../android-lab/results/android-before-event-fix.json).

На RMX3472 системный SAF picker создал тестовый документ. Приложение получило persistable read/write grant и проверило строку после записи и обратного чтения через `ContentResolver`. Оно сохранило URI для повторного чтения, без cache-копии документа. [SAF JSON](../android-lab/results/android-saf.json).

В отдельном прогоне `Activity.recreate()` восстановил счётчик Kotlin-плагина из Bundle. Результат показал одну recreation, а чтение по persistable URI повторно прошло. После остановки процесса через ADB и холодного запуска тот же URI снова читался. Холодная и тёплая ссылки доставили отдельные события `open-url`. `app.getLaunchUrls()` сохранил холодную ссылку после поступления тёплой. [Recreation JSON](../android-lab/results/android-recreation.json), [cold/warm JSON](../android-lab/results/android-cold-start.json).

## Как повторить

Соберите Desktop обычным devkit и Android через `bun run build:android` в `android-lab`. Откройте **TRACE → Run checks → Save JSON** на обеих системах. Запустите `bun assert-conformance.ts windows.json android.json`. Для ARM64 APK нужны Android SDK, NDK, Kotlin, Zig и Android Bun. Desktop baseline здесь использует Windows WebView2 и DLL devkit 2.0.9-beta.24. Полные прогоны Linux/macOS, восстановления после смерти процесса и специфических поверхностей требуют отдельных результатов.

Если установщик devkit для Windows недоступен, [локальный сборщик пробы](../android-lab/tools/prepare-windows.ts) использует уже распакованный Windows devkit, общий `electrobun.config.ts` и текущий SDK. Передайте путь к папке с DLL и `main.js`. Скрипт создаёт соседнюю `Resources`. Запустите `bun.exe ../Resources/main.js` из папки с DLL. Переменная `ELECTROBUN_LAB_AUTORUN=1` запускает общие проверки и сохраняет JSON при старте.
