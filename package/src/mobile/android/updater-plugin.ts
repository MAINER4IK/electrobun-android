export function renderUpdaterPlugin(packageId: string): string {
	return `package ${packageId}

${String.raw`import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Persists the latest install status so it survives process death and Bun
 * restarts, and lets an active plugin emit status events as the system reports
 * them.
 */
internal object ElectrobunUpdaterStore {
    private const val PREFS = "electrobun.updater"
    private const val LAST_STATUS = "last_status"
    @Volatile private var listener: ((JSONObject) -> Unit)? = null

    fun canInstall(context: Context): Boolean {
        val app = context.applicationContext
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            app.packageManager.canRequestPackageInstalls()
        } else {
            @Suppress("DEPRECATION")
            Settings.Secure.getInt(
                app.contentResolver,
                Settings.Secure.INSTALL_NON_MARKET_APPS,
                0,
            ) == 1
        }
    }

    private fun read(context: Context): JSONObject {
        val raw = context.applicationContext
            .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(LAST_STATUS, null)
        if (raw.isNullOrEmpty()) return JSONObject()
        return runCatching { JSONObject(raw) }.getOrDefault(JSONObject())
    }

    fun status(context: Context): JSONObject {
        val app = context.applicationContext
        val status = read(app)
        if (!status.has("state")) status.put("state", "idle")
        status.put("packageName", app.packageName)
        status.put("canRequestPackageInstalls", canInstall(app))
        return status
    }

    @Synchronized
    fun save(context: Context, status: JSONObject): JSONObject {
        val app = context.applicationContext
        val stored = JSONObject(status.toString())
        stored.remove("canRequestPackageInstalls")
        stored.put("packageName", app.packageName)
        app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString(LAST_STATUS, stored.toString())
            .apply()
        val current = status(app)
        listener?.invoke(current)
        return current
    }

    /** Do not replace a receiver callback that raced with the commit return. */
    @Synchronized
    fun markCommitted(context: Context, sessionId: Int, status: JSONObject): JSONObject {
        val app = context.applicationContext
        val current = read(app)
        if (current.optInt("sessionId", -1) == sessionId) {
            val state = current.optString("state", "")
            if (state == "pending-user-action" || state == "success" || state == "failed") {
                return status(app)
            }
        }
        return save(app, status)
    }

    fun setListener(value: (JSONObject) -> Unit) {
        listener = value
    }

    fun clearListener() {
        listener = null
    }
}

/**
 * Receives PackageInstaller session callbacks. It is declared in the manifest
 * with exported=false and targeted by an explicit mutable PendingIntent.
 */
class ElectrobunPackageInstallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ElectrobunUpdaterPlugin.INSTALL_STATUS_ACTION) return
        val app = context.applicationContext
        val statusCode = intent.getIntExtra(
            PackageInstaller.EXTRA_STATUS,
            PackageInstaller.STATUS_FAILURE,
        )
        val sessionId = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)
        val detail = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        val previous = ElectrobunUpdaterStore.status(app)
        val sameSession = sessionId >= 0 && previous.optInt("sessionId", -1) == sessionId
        val requireUserAction = if (sameSession) {
            previous.optString("requireUserAction", "unspecified")
        } else {
            "unspecified"
        }
        val status = JSONObject()
            .put(
                "state",
                when (statusCode) {
                    PackageInstaller.STATUS_PENDING_USER_ACTION -> "pending-user-action"
                    PackageInstaller.STATUS_SUCCESS -> "success"
                    else -> "failed"
                },
            )
            .put("statusCode", statusCode)
            .put("requireUserAction", requireUserAction)
            .put("timestamp", System.currentTimeMillis())
        if (sessionId >= 0) status.put("sessionId", sessionId)
        if (!detail.isNullOrEmpty()) {
            status.put("message", detail)
        } else if (
            statusCode != PackageInstaller.STATUS_SUCCESS &&
            statusCode != PackageInstaller.STATUS_PENDING_USER_ACTION
        ) {
            status.put("message", failureMessage(statusCode))
        }

        // Always launch EXTRA_INTENT when asked, including when the session was
        // committed with USER_ACTION_NOT_REQUIRED: the platform decides whether
        // user confirmation is still needed.
        if (statusCode == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            @Suppress("DEPRECATION")
            val pending = intent.getParcelableExtra(Intent.EXTRA_INTENT) as? Intent
            if (pending == null) {
                status.put("state", "failed")
                status.put("message", "Package installer did not provide a confirmation intent")
            } else {
                try {
                    app.startActivity(
                        Intent(pending).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    )
                } catch (error: Exception) {
                    status.put("state", "failed")
                    status.put(
                        "message",
                        "Could not show the install confirmation: " +
                            (error.message ?: error.toString()),
                    )
                }
            }
        }
        ElectrobunUpdaterStore.save(app, status)
    }

    private fun failureMessage(statusCode: Int): String = when (statusCode) {
        PackageInstaller.STATUS_FAILURE_ABORTED -> "Installation was aborted"
        PackageInstaller.STATUS_FAILURE_BLOCKED -> "Installation was blocked"
        PackageInstaller.STATUS_FAILURE_CONFLICT ->
            "Installation conflicted with an existing package"
        PackageInstaller.STATUS_FAILURE_INCOMPATIBLE ->
            "The update is incompatible with this device"
        PackageInstaller.STATUS_FAILURE_INVALID -> "The update package is invalid"
        PackageInstaller.STATUS_FAILURE_STORAGE -> "Not enough storage for the update"
        PackageInstaller.STATUS_FAILURE_TIMEOUT -> "Installation timed out"
        else -> "Package installation failed (status " + statusCode + ")"
    }
}

/**
 * Android in-app app updates backed by PackageInstaller.
 *
 * APK staging runs on a worker thread. The commit callback is delivered to
 * ElectrobunPackageInstallReceiver, which persists status and launches the
 * pending confirmation intent on Android 12+ when required.
 */
internal class ElectrobunUpdaterPlugin(context: ElectrobunPluginContext) : ElectrobunPlugin(context) {
    companion object {
        const val INSTALL_STATUS_ACTION = "electrobun.updater.INSTALL_STATUS"
        private const val CHUNK = 64 * 1024
    }

    private data class Source(val file: File, val cleanup: Boolean)
    private val worker = Executors.newSingleThreadExecutor()
    private val busy = AtomicBoolean(false)
    private val appContext get() = context.applicationContext
    private val packageName get() = appContext.packageName
    private val statusListener: (JSONObject) -> Unit = { status ->
        context.emit("status", status)
    }

    init {
        ElectrobunUpdaterStore.setListener(statusListener)
    }

    override val commands = mapOf<String, (ElectrobunPluginCall) -> Unit>(
        "status" to { call -> call.resolve(ElectrobunUpdaterStore.status(appContext)) },
        "install" to ::install,
        "openInstallSettings" to ::openInstallSettings,
    )

    override fun onBunReady() {
        context.emit("status", ElectrobunUpdaterStore.status(appContext))
    }

    override fun onDestroy() {
        ElectrobunUpdaterStore.clearListener()
        worker.shutdownNow()
    }

    private fun install(call: ElectrobunPluginCall) {
        val rawSource = call.args.optString("source", "")
        require(rawSource.isNotBlank()) {
            "Updater install requires an app-private APK path or content URI"
        }
        val requireAction = requireUserAction(call.args.optString("requireUserAction", "unspecified"))
        if (requireAction != "unspecified" && Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            error(
                "requireUserAction \"" + requireAction +
                    "\" requires Android 12 (API 31) or newer; use \"unspecified\" on older devices",
            )
        }
        check(ElectrobunUpdaterStore.canInstall(appContext)) {
            "This app cannot install packages yet. Call Android.updater.openInstallSettings() " +
                "and allow installs from this source."
        }
        check(busy.compareAndSet(false, true)) {
            "An update installation is already being prepared"
        }
        try {
            worker.execute {
                try {
                    if (!call.isActive) return@execute
                    if (!call.resolve(performInstall(call, rawSource, requireAction))) {
                        // The request timed out or its Bun runtime disconnected.
                        // The PackageInstaller session continues and its receiver
                        // still persists the final status for status()/events.
                    }
                } catch (error: Throwable) {
                    call.reject(error.message ?: "Package installation failed")
                } finally {
                    busy.set(false)
                }
            }
        } catch (error: Throwable) {
            busy.set(false)
            throw error
        }
    }

    private fun performInstall(
        call: ElectrobunPluginCall,
        rawSource: String,
        requireAction: String,
    ): JSONObject {
        var source: Source? = null
        var sessionId = -1
        try {
            val prepared = prepareSource(call, rawSource)
            source = prepared
            val size = prepared.file.length()
            check(size > 0L) { "APK source is empty" }
            val installer = appContext.packageManager.packageInstaller
            val params = PackageInstaller.SessionParams(
                PackageInstaller.SessionParams.MODE_FULL_INSTALL,
            )
            params.setSize(size)
            params.setAppPackageName(packageName)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                params.setInstallReason(PackageManager.INSTALL_REASON_USER)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                params.setRequireUserAction(requireUserActionValue(requireAction))
            }
            sessionId = installer.createSession(params)
            ElectrobunUpdaterStore.save(
                appContext,
                JSONObject()
                    .put("state", "preparing")
                    .put("sessionId", sessionId)
                    .put("requireUserAction", requireAction)
                    .put("timestamp", System.currentTimeMillis()),
            )
            val session = installer.openSession(sessionId)
            try {
                try {
                    prepared.file.inputStream().use { input ->
                        session.openWrite("base.apk", 0, size).use { output ->
                            val buffer = ByteArray(CHUNK)
                            var total = 0L
                            while (true) {
                                if (!call.isActive) {
                                    error("Update installation was cancelled")
                                }
                                val read = input.read(buffer)
                                if (read < 0) break
                                output.write(buffer, 0, read)
                                total += read
                            }
                            if (total != size) {
                                error("APK source changed while staging the update")
                            }
                            session.fsync(output)
                            output.flush()
                        }
                    }
                    if (!call.isActive) error("Update installation was cancelled")
                    session.commit(statusPendingIntent(sessionId).intentSender)
                } finally {
                    runCatching { session.close() }
                }
            } catch (error: Throwable) {
                runCatching { session.abandon() }
                runCatching { installer.abandonSession(sessionId) }
                ElectrobunUpdaterStore.save(
                    appContext,
                    JSONObject()
                        .put("state", "failed")
                        .put("sessionId", sessionId)
                        .put("requireUserAction", requireAction)
                        .put("message", error.message ?: "Package installation failed")
                        .put("timestamp", System.currentTimeMillis()),
                )
                throw error
            }
            return ElectrobunUpdaterStore.markCommitted(
                appContext,
                sessionId,
                JSONObject()
                    .put("state", "committed")
                    .put("sessionId", sessionId)
                    .put("requireUserAction", requireAction)
                    .put("timestamp", System.currentTimeMillis()),
            )
        } finally {
            source?.let { if (it.cleanup) runCatching { it.file.delete() } }
        }
    }

    private fun prepareSource(call: ElectrobunPluginCall, raw: String): Source {
        val uri = runCatching { Uri.parse(raw) }.getOrNull()
        if (raw.startsWith("content://") || uri?.scheme == "content") {
            return stageContent(call, call.requireContentUri(raw))
        }
        require(!raw.contains("://")) {
            "Updater source must be an app-private path or a content URI"
        }
        return Source(resolveAppPrivateFile(raw), false)
    }

    /** Only files inside the app's own files/ or cache/ roots may be installed. */
    private fun resolveAppPrivateFile(raw: String): File {
        val canonical = runCatching { File(raw).canonicalFile }.getOrNull()
            ?: error("Cannot resolve the APK source path")
        check(canonical.isFile && canonical.canRead()) {
            "APK source is not a readable file"
        }
        val roots = listOf(appContext.filesDir, appContext.cacheDir)
            .mapNotNull { runCatching { it.canonicalFile }.getOrNull() }
        check(roots.any { canonical.path.startsWith(it.path + File.separator) }) {
            "APK source must be inside the app's files or cache directory"
        }
        return canonical
    }

    /** Content URIs are copied so PackageInstaller gets a known exact size. */
    private fun stageContent(call: ElectrobunPluginCall, uri: Uri): Source {
        val directory = File(appContext.cacheDir, "electrobun-updates").apply { mkdirs() }
        val target = File.createTempFile("update-", ".apk", directory)
        try {
            val input = appContext.contentResolver.openInputStream(uri)
                ?: error("The content provider did not open the APK")
            input.use { source ->
                target.outputStream().use { output ->
                    val buffer = ByteArray(CHUNK)
                    while (true) {
                        if (!call.isActive) error("Update installation was cancelled")
                        val read = source.read(buffer)
                        if (read < 0) break
                        output.write(buffer, 0, read)
                    }
                    output.flush()
                }
            }
            check(target.length() > 0L) { "APK source is empty" }
            return Source(target, true)
        } catch (error: Throwable) {
            runCatching { target.delete() }
            throw error
        }
    }

    private fun statusPendingIntent(sessionId: Int): PendingIntent {
        val intent = Intent(appContext, ElectrobunPackageInstallReceiver::class.java).apply {
            action = INSTALL_STATUS_ACTION
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
        return PendingIntent.getBroadcast(appContext, sessionId, intent, flags)
    }

    private fun openInstallSettings(call: ElectrobunPluginCall) {
        val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + packageName),
            )
        } else {
            Intent(Settings.ACTION_SECURITY_SETTINGS)
        }
        context.activity.startActivity(intent)
        call.resolve(true)
    }

    private fun requireUserAction(raw: String): String = when (raw) {
        "unspecified", "required", "not-required" -> raw
        else -> throw IllegalArgumentException(
            "requireUserAction must be \"unspecified\", \"required\", or \"not-required\"",
        )
    }

    private fun requireUserActionValue(raw: String): Int = when (raw) {
        "required" -> PackageInstaller.SessionParams.USER_ACTION_REQUIRED
        "not-required" -> PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED
        else -> PackageInstaller.SessionParams.USER_ACTION_UNSPECIFIED
    }
}
`}`;
}
