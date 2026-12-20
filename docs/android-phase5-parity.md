# Phase 5 · Electrobun Android и Tauri 2

Аудит рабочего дерева на базе `55d83bc`. Сравнение Tauri привязано к core 2.11.5, runtime 2.11.3, runtime-wry 2.11.4, Wry 0.55.1, dialog 2.7.3, fs 2.5.2 и notification 2.4.0. SDK Electrobun проверен по исходникам, включая desktop wrappers. Windows-прогон использует текущие TypeScript-исходники и DLL из devkit 2.0.9-beta.24, проверенного по SHA-256. Electrobun Android проверен на ARM64 RMX3472. Для Tauri завершены чтение исходников, генерация Android-проекта и сборка Rust ARM64.

## Архитектура и передача данных

```mermaid
flowchart LR
  A[System WebView] -->|preload JSON| K[Kotlin Activity]
  K -->|NDJSON loopback| B[Bun SDK]
  B -->|host request| K
  K -->|Android API and response| B
  B -->|renderer RPC| K
  K -->|evaluateJavascript| A
  B -->|bun FFI| Z[Zig core]
  T[Tauri WebView] -->|invoke with callback IDs| R[Rust command and ACL]
  R -->|JNI plugin dispatch| P[Kotlin plugin]
  P -->|resolve or reject| R
  R -->|IPC response or event| T
```

- **Electrobun.** `views.ts::writeRendererPreload` устанавливает host globals и подключает общий preload. `project.ts::ElectrobunBridge.handle` разбирает JSON и маршрутизирует прямые mobile channels в Kotlin. Renderer RPC идёт через `ElectrobunHost.forwardRenderer` и `android-main.ts::handleRendererFrame` в обработчик конкретного BrowserView. Метод SDK попадает в `proc/native.ts::createFfiRequestProxy`. Синхронные методы используют Bun-снимки и отправляют команду без ожидания. Асинхронные методы регистрируют запрос по ID, Kotlin отвечает success/payload либо error. `hostDeliverRpc` возвращает пользовательский RPC через JS в WebView. Android Zig Core загружается дочерним процессом через `runtime/native-core.ts::AndroidNativeCore`. Clipboard, picker и Window выполняет Activity. На Desktop тот же SDK вызывает Zig и native wrapper через Bun FFI, а платформенный wrapper управляет окнами и WebView.
- **Tauri.** Frontend `invoke` передаёт объект параметров и callback IDs во внутренний IPC. Rust обрабатывает команды приложения и IPC-права, а mobile plugin отправляет JSON в JNI. `tauri/src/plugin/mobile.rs::run_command` связывает ответ с ID, `PluginManager.kt::runCommand` вызывает plugin, а `Invoke.kt` формирует resolve/reject. `event.listen` оформляет отдельную подписку и возвращает функцию снятия. Wry Activity передаёт lifecycle в Rust и WebView. У Tauri нет дочернего Bun и синхронного зеркала JS для представленных команд. [Frontend core](https://raw.githubusercontent.com/tauri-apps/tauri/dev/packages/api/src/core.ts), [Frontend events](https://raw.githubusercontent.com/tauri-apps/tauri/dev/packages/api/src/event.ts), [Tauri mobile dispatch](https://docs.rs/crate/tauri/2.11.5/source/src/plugin/mobile.rs).

## Матрица API и поведения

**Ограничено** означает основную работоспособность в рамках Android. **Отличается** означает изменение контракта или состояния. **Отсутствует** указывает на заглушку, отсутствие native consumer или явную ошибку. **Недостаточно данных** указывает на требование к прогону. Оценки относятся к Desktop → Electrobun Android. Совпадение отдельной проверки не подтверждает полную эквивалентность API.

| API | Desktop SDK и native source | Electrobun Android | Tauri Android |
|---|---|---|---|
| BrowserView / Electroview | Конструктор, renderer, preload, sandbox, history, RPC и события с ID. WebView2/WKWebView/WebKitGTK/CEF зависят от backend | **Отличается.** `createWebview` привязывает ID к одному System WebView. `loadURL`/`loadHTML` отправляют команды без результата загрузки. Resize и passthrough подтверждаются без действия, text zoom меняет текст. Renderer RPC реален, internal RPC для webview tags не обрабатывается | Wry WebView и асинхронный frontend IPC. Модель создания окон и настройки мобильного WebView зависит от runtime, прямой замены BrowserView нет |
| Window | ID, frame, show/hide, focus, resize, move, close. Native window определяет реальные bounds | **Отличается.** Activity одна, hide скрывает View. Bun заранее возвращает ID и хранит предполагаемый frame, даже когда host отвергает setSize/setPosition/minimize/maximize. Fullscreen меняет системные панели. Close завершает Activity | Wry Activity с системным WebView. `innerSize` и события окна идут через runtime. Поддержка desktop window-management ограничена |
| Screen | Синхронные display list, bounds, workArea и позиция курсора. Платформенный capture | **Ограничено.** Один display и dp, workArea равна bounds, курсор всегда (0,0). Snapshot из env и последующих кадров. Без native capture. Метрики ресурсов могут расходиться с WebView после системных inset | Асинхронные window/monitor getters через runtime. Измерение viewport доступно в DOM, соответствие Android метрик требует запуска |
| Session | `fromPartition`, `defaultSession`, `clearStorageData`, native session stores | **Отличается.** Map по partition живёт в Bun, Android storage общий. Kotlin стирает cookie/cache/web storage с крупной гранулярностью. Завершение WebStorage не подтверждается в SDK | Wry WebView storage и контекст приложения, общий эквивалент синхронных Electrobun partitions не обнаружен |
| Cookies | Sync get/set/remove. Native wrapper фильтрует реальный store, включая WebView2 CookieManager | **Отличается.** `cookieMirror` обновляется оптимистично. Kotlin CookieManager не получает partition и не возвращает `document.cookie` в зеркало. Set формирует Domain, Path, Secure, HttpOnly, SameSite и Max-Age. Native readback отдаёт только name/value. Remove с Path=/ не гарантирует удаление произвольного Path. После рестарта mirror пуст | WebView cookies через Wry APIs, включая `cookies_for_url`; DOM ограничен правилами HttpOnly. Нет Bun mirror |
| Clipboard | `string \| null`, Uint8Array PNG или null, форматы и void setters. Системный native wrapper | **Отличается.** Sync cache возвращает пустую строку по умолчанию. Kotlin listener и снимок обновляют cache. PNG передаётся base64 через FileProvider. Чтение image/* помечает сырые байты PNG без проверки конвертации. Отказ host скрыт от sync setter | Мобильный clipboard plugin зависит от выбранной версии и платформенной реализации. В этой пробе clipboard не измерен |
| File dialogs | `openFileDialog(options): Promise<string[]>`, обычные пути, [] при отмене. `showMessageBox` возвращает индекс кнопки | **Отличается.** SAF `ACTION_OPEN_DOCUMENT\|TREE` возвращает content URI. Utils копирует в cache, при сбое отдаёт URI в том же массиве. directory имеет приоритет; allowed types, starting folder и canChooseFiles не реализованы полностью. Отмена и host error превращаются в []. Kotlin AlertDialog имеет отдельное отображение | Dialog Kotlin открывает SAF picker. Rust возвращает FilePath и добавляет выбранные пути в scope. Kotlin reject на cancel, публичный результат нормализуется в Option через mobile wrapper. FS принимает поддерживаемые URI вместо обязательного cache-copy |
| File system | Bun.file, node:fs, пути SDK и shell reveal. ОС определяет доступ | **Ограничено.** Обычный I/O Bun в app-private dirs. content URI требует ContentResolver. Copy потоковый, cache может быть удалён системой. FileProvider выдаёт URI для разрешённых путей | Rust FS и capability-scoped frontend plugin. `FsPlugin.kt` и `FsUtils.kt` обслуживают поддерживаемые Android URL/URI |
| Notifications | Sync string ID. macOS click event и JSON, Windows/Linux поддержка отличается | **Отличается.** Sync ID подтверждает принятие SDK, отказ доставки не возвращается. Kotlin channel, PendingIntent и permissions.request. Click передаёт ID, actionIdentifier и data в Bun, UI зависит от RPC приложения. Очередь в Activity инициализируется заново при её пересоздании | Kotlin `NotificationPlugin.show` возвращает native ID, действие приходит через `actionPerformed` Channel. Rust notify возвращает unit. Порядок cold start до регистрации listener требуется измерить |
| IPC | request/response, message, подписки, timeout общего RPC. Native bridge или выбранный транспорт Desktop | **Ограничено.** IDs и JSON сохранены. Два пути renderer RPC и mobile.invoke с разными таймаутами. Bun ↔ Kotlin pending вызовы отдельные, не гарантируют очистку при разрыве. После HMR pending старого Bun не восстанавливаются | Rust invoke, errors, scoped events и Channel. Async frontend. Нет соответствия между вызовом без ответа Kotlin и Tauri invoke по форме |
| Utils | Пути, внешние программы, trash, quit, message box, clipboard, dialog, notification | **Отличается.** App-private paths из env, открытие через Intent, sync true может предшествовать отказу. Trash/reveal false. Quit закрывает Activity, Desktop-обработчики отмены не эквивалентны | Path, dialog, opener, process и notification plugins имеют собственные promises и permissions |
| BuildConfig | Sync/async cache метаданных build.json/version.json | **Ограничено.** Синтез из env в `androidBuildConfig`, desktop renderer options неприменимы. Debug channel задаёт Android packaging | Rust compile-time config и frontend getters дают иную форму |
| Installation | `app.getInstallationId(): string \| null` через Zig/local storage | **Ограничено.** Android Zig и filesDir, те же операции identity. Отдельная device regression существует и была пропущена. configure не переназначает storage из JS | Прямого аналога встроенной managed identity нет |
| Insights | Configure/enable/track/flush через Zig spool | **Ограничено.** Android Bun FFI использует Zig core, app config из env. Сбои загрузки позволяют вернуть false/недоступность. Отправка и перезапуск на устройстве не проверены | Прямого core аналога нет |
| Native plugins | FFI и расширения SDK/devkit с зависимостями платформы | **Отличается.** Встроенные Kotlin host channels и Zig FFI. Публичный механизм регистрации произвольного Kotlin plugin с ACL не обнаружен | `register_android_plugin`, `@TauriPlugin` / `@Command`, scopes, permission and Activity callbacks |
| Lifecycle | quit, close, focus и window lifecycle. Нет Activity/process recreation | **Отличается.** `lifecycle.resume/pause/back/destroy` в WebView, SDK видит window focus/blur. WebView state сохраняется в Bundle, Bun build заново запрашивает главное окно и не восстанавливает его из Bundle | Wry доставляет Activity lifecycle в Rust; PluginManager вызывает pause/resume/newIntent. Frontend наблюдает visibility/focus отдельно |
| Navigation | `will-navigate`, commit, did-navigate, DOM ready. Backend-specific rule implementation | **Отличается.** `shouldOverrideUrlLoading` покрывает не все host loads. Строка URL вместо JSON detail Windows. Rules сохраняются без применения в WebViewClient. Main-frame load/error сигнал отсутствует. Back browser history либо Activity close | Wry native navigation handler, PageLoad Started/Finished, Android WebViewClient обрабатывает errors. Фазы не взаимозаменяемы |
| Custom protocols | views:// и FFI-конфигурация allowed schemes | **Отличается.** views:// преобразуется в HTTPS synthetic origin, WebViewClient читает assets. `setNextWebviewAllowedProtocols` подтверждается без действия. Общая регистрация произвольных schemes отсутствует | Wry регистрирует custom protocol в Rust, Android адаптирует URL к HTTP(S) custom host и перехватывает requests |
| Deep links | `open-url` SDK и настройки упаковки, различия ОС | **Отсутствует.** Generated manifest содержит launcher intent filter, `onNewIntent` разбирает уведомление и dev commands. Android scheme/app-link routing в SDK не реализован | Deep-link plugin и Android integration зависят от manifest/config, проба его не подключает |
| Network access | Bun fetch и WebView fetch с разными origins, desktop proxy зависит от backend | **Ограничено.** INTERNET и networkState, `app.network` возвращает capability INTERNET, не проверяет валидацию и доступ к конкретному URI. Bun и WebView fetch имеют разные CORS/cookie state | WebView fetch плюс scoped HTTP plugin. Разрешение и CORS зависят от транспорта, smoke probe не измеряет HTTP |
| Shell / process | `Bun.spawn`, native open, упакованный updater и платформенные программы | **Ограничено.** Bun child под Android UID. Kotlin openExternal через Intent, cache files через FileProvider. Нет общего доступа к desktop shell | Shell plugin mobile поддерживает ограниченный набор, frontend process spawning зависит от платформы и scope |
| Updater | `Updater` и Zig core проверяют и применяют пакеты для Desktop | **Отсутствует.** `updaterNative.ts` явно сообщает unsupported, native availability false | Tauri updater plugin ориентирован на Desktop, Android обновляется через дистрибуцию APK / магазин |

## Порядок событий и проверяемые сценарии

| Путь | Последовательность по коду и граница наблюдения |
|---|---|
| Cold start | Activity создаёт WebView и BunRuntime. `onResume` может поставить событие до появления документа. Bun соединяется, в первом кадре отправляет ready. Host отправляет дисплей, clipboard и resize, затем очередь notification taps. Конструкторы Window/WebView отправляют IDs, Kotlin применяет загрузку. До первого layout события могут быть недоступны. Если Bun не открыл окно за 6 секунд, fallback может загрузить стартовую страницу |
| Navigation | `onPageStarted → load-started`, `onPageCommitVisible → did-commit-navigation + load-committed`, `onPageFinished → did-navigate + load-finished + history`. DOM ready приходит другим каналом через preload. Нельзя считать эти callbacks строгой последовательностью при redirect, cache либо load failure. Windows baseline за один start получил will-navigate → did-commit-navigation → did-navigate → dom-ready |
| Screen и focus | `sendInitialState` кэширует snapshot, layout сравнивает serialized viewport, window focus берётся отдельно из Activity. Последовательность между WebView viewport resize и Bun resize зависит от Android layout. `viewportJson` берёт metrics ресурсов, родственный layout callback измеряет другую сущность |
| Background и recreation | Pause/resume адресованы JS-документу. `destroy` планирует JS и немедленно разрушает WebView, поэтому доставка не гарантирована. На recreation с Bun создаются новые WebView и процесс. При process death pending handlers и mirror очищаются. Activity callbacks и DOM visibility могут дублировать смысл одного перехода |
| Picker | Результат host содержит JSON-строку массива URI. Utils вызывает copy для каждого URI, затем `Bun.file` читает первые 4096 байт в Lab. UI получает путь, длину и SHA-256 префикса. На телефоне при cancel вернулось [], при выборе тестовый файл из Downloads попал в cache и все 34 байта совпали по SHA-256. Одна попытка оставалась открытой дольше 180 секунд и завершилась RPC timeout. Directory URI, большие файлы, мультивыбор и recreation требуют отдельного прогона |
| Clipboard | Bun сначала обновляет mirror. Callback Kotlin затем отправляет новое состояние. В Lab вторым вызовом запрашивается Android ClipboardManager. При background Android может вернуть пустое значение. PNG clipboard хранит cache file и MIME, чужой JPEG может попасть в contract как PNG. Чтение больших изображений через `readBytes()` выполняет полное выделение памяти |
| Notification | Permission отдельно от `showNotification`. Click Intent содержит отдельные id и JSON, callback выполняется в Bun. Тап до ready ждёт в FIFO Activity. Cold start массива проверяется только на телефоне. Однократность после process death либо во время dev restart не гарантирована |
| Cookies | Сначала synchronous set в mirror, потом команда CookieManager. Отдельный native readback в Lab показывает результат без SDK-замены. WebView и mirror могут разойтись после внешнего изменения, storage clear или restart. Политики SameSite, expiration и JavaScript-доступ требуют запуска |
| IPC ошибки | `@JavascriptInterface` получает JSON envelope. Kotlin unknown channel отклоняет, если Bun не подключён. Raw SDK host request получает error либо payload; общий renderer RPC имеет свой timeout. Pending у BunRuntime и PostMessageBridge не полностью очищается при транспортном сбое. Большой payload на loopback обрабатывается построчно, лимит протокола не зафиксирован |

## Исправления и доказательства

| Сбой baseline | Изменение и проверка |
|---|---|
| Async SDK до первого окна навсегда ожидал ответ. `android-main.ts::hostTransport.postMessage` вызывал `write`, который не открывает сокет | Направлен через `send`, который начинает подключение и ставит кадр в очередь. `early-host.test.ts` с реальным TCP-сокетом и дочерним Bun упал до исправления и получил ready → host-request после него |
| `ElectrobunActivity.startBunRuntime` передавал `handleBunFrame` с потока socket reader. `sessionSetCookie` и history методы читают WebView на этом пути | Dispatch перенесён на Activity thread с проверкой поколения при исполнении. Старые кадры игнорируются при destroy. Генераторный regression и Kotlin build прошли. Стоимость clipboard и CookieManager на UI thread требует измерения |
| `ElectrobunHost.pickFile` перезаписывал pending ID. Два одноимённых копирования могли выбрать один timestamp-путь, а failed transfer оставлял кусок | Занятый picker отклоняет второй request. Ошибка при launch сбрасывает ID. Cache-copy использует уникальный temp file и удаляет частичный результат при сбое. Генераторные проверки прошли. SDK по-прежнему сворачивает picker error в [] |
| `onPageStarted` немедленно отправлял commit. `ElectrobunBridge.reset` стирал ранние lifecycle events | Commit перенесён в callback commit-visible. Очередь до bridge ready переживает первую загрузку. Проверки сгенерированного Kotlin прошли. Фактический порядок событий на устройстве требует прогона |
| `handleNotificationIntent` хранил один ранний tap, а проверка available означала готовность TCP. `showNotification` терял тип строкового JSON и сливал разные IDs с одинаковым hash | FIFO ждёт Bun ready, значения JSON сохраняют тип, Intent action и notification tag различают IDs. До API 33 permission call возвращает granted для runtime permission. Проверки шаблона и compile APK прошли. Отдельные кнопки `Aa` и `BB` проверяют коллизию на телефоне |
| Android `sessionRemoveCookie` создавал tombstone с `Path=/` без Domain и Secure. На RMX3472 после удаления SDK вернул [], а Kotlin вернул исходное `lab_probe=42` | `android-main.ts::sessionRemoveCookie` передаёт совпавшую запись из Bun mirror. Kotlin повторяет Domain, Path и Secure для tombstone. Повторный запуск того же сценария вернул [] и через CookieManager. Отдельный fallback применяется к cookies, о которых mirror не знает. |

## Выполненные прогоны

Кнопки SDK и сценарии для устройства описаны в [Android Lab](../android-lab/README.md). Порядок событий и результаты сохранены в [Windows JSON](../android-lab/results/windows-webview2.json), [Android перед исправлением cookie](../android-lab/results/android-rmx3472-baseline.json) и [Android после исправления](../android-lab/results/android-rmx3472.json). Сопоставление находится в [JSON сравнения](../android-lab/results/phase5-comparison.json). Из Android JSON убраны локальный installation ID и часть пути JNI. Сбор выполнялся через DevTools debug WebView, поскольку OEM SELinux отклонил `run-as`.

| Проверка | Результат |
|---|---|
| Electrobun Android | Локальный debug APK для arm64-v8a собран с Android SDK 36. Проверены v2/v3 подписи и наличие WebView assets, Bun и Zig core. Размер по CLI 50,48 MB |
| Windows runtime | Запущен реальный WebView2. Screen 18,2 мс, executeJavascript → marker 18,1 мс, RPC echo + event 16,1 мс, ожидаемая rejection 15,9 мс. По одной попытке, при запуске теста учитывается время до ответа. Core и Kotlin network отмечены unsupported |
| Desktop regression | 635 pass, 12 skip, 0 fail из 647. Первый запуск в песочнице дал 633 pass и две ошибки среды (без MSVC и с отказом создания symlink), затем полный повтор с MSVC прошёл. Из 12 skip часть зависит от Linux или телефона. macOS runtime и Linux runtime не запускались |
| Lab | 14 pass, 0 fail |
| Tauri | Rust ARM64 check и сборка shared library прошли после pin совместимых runtime. Gradle завершился ошибкой загрузки Kotlin compiler и Gson из Maven Central при TLS handshake. APK и runtime-прогон Tauri отсутствуют |
| Физическое устройство | ARM64 RMX3472, Bun 1.4.5. Шесть автоматических проверок прошли. После исправления cookie прошли Secure-cookie и clipboard text/PNG. Проверены отмена и чтение файла из picker через app cache. Разрешение на уведомления получено через системный диалог, два уведомления с hash-коллизией получили отдельные записи в Android. Получение tap payload на cold/warm start не подтверждено. Зафиксирован background → resume. Метрики единичные и включают WebView ↔ Bun round-trip |

| Сценарий | Windows WebView2 | Android RMX3472 после исправления |
|---|---:|---:|
| Screen и Window snapshot | 18,2 мс | 60,8 мс |
| Запрос executeJavascript | 18,1 мс | 55,3 мс |
| RPC echo | 16,1 мс | 91,4 мс |
| Ожидаемая ошибка RPC | 15,9 мс | 49,3 мс |
| Secure-cookie set/get/remove | Не измерено | 81,9 мс |
| Clipboard text / PNG | Не измерено | 56,9 / 65,4 мс |

Замеры отражают один запуск. Для команд с отдельным событием продолжительность записывается по приходу ответа, а журнал отдельно фиксирует доставку события. Это не сравнение производительности Tauri и Electrobun. В наблюдаемом cold start Android последовательность WebView была `load-started → did-commit-navigation → load-committed → dom-ready → did-navigate → load-finished`. Переключение на Home и обратно дало одну пару `lifecycle.pause → lifecycle.resume` и одну пару `blur → focus`.

## Оценка

| Измерение | Итог |
|---|---|
| API parity | Частичная. Базовые сигнатуры общие. Phantom success в sync setters, одно окно и неполное покрытие desktop surface |
| Behavioral parity | Частичная. File URI, cookie partition, notification permissions, navigation ordering и clipboard freshness отличаются |
| UI interaction parity | Round-trip, JavaScript marker и обработка ошибок подтверждены на Windows и RMX3472. Системные и lifecycle-сценарии покрыты частично |
| Native bridge parity | Async SDK и renderer IPC имеют отдельные маршруты. Ранний host-request исправлен и проверен на TCP. Disconnect, timeout и restart требуют доработки |
| Lifecycle parity | Низкая. Activity и Bun привязаны к одному жизненному циклу с потерей transient state при recreation |
| Developer Experience parity | Частичная. Android CLI собирает debug APK и имеет dev/HMR. Windows штатный CLI упёрся в загрузку vendor index, для baseline использован локальный devkit bundle |
| Overall Android parity | Частичная. Основной мост подтверждён на устройстве, полное поведение Desktop SDK и Tauri не подтверждено |

Ссылки на исходники плагинов для перепроверки `DialogPlugin`, notification cold tap и FS URI. [Dialog 2.7.3](https://docs.rs/crate/tauri-plugin-dialog/2.7.3/source/android/src/main/java/DialogPlugin.kt), [Notification 2.4.0](https://docs.rs/crate/tauri-plugin-notification/2.4.0/source/android/src/main/java/NotificationPlugin.kt), [FS 2.5.2](https://docs.rs/crate/tauri-plugin-fs/2.5.2/source/android/src/main/java/FsPlugin.kt), [Wry 0.55.1 Android WebViewClient](https://docs.rs/crate/wry/0.55.1/source/src/android/kotlin/RustWebViewClient.kt).
