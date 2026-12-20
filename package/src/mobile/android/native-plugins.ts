import type { ResolvedAndroidConfig } from "../types.js";

export function renderAndroidPlugins(android: ResolvedAndroidConfig): string {
	const policy = JSON.stringify(JSON.stringify(android.capabilities ?? {})).replaceAll("$", "\\$");
	const registrations = Object.entries(android.plugins ?? {}).map(
		([id, plugin]) => `        plugins["${id}"] = ${plugin.className}(context("${id}"))`,
	).join("\n");
	return `package ${android.packageId}

${String.raw`import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.WebView
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean

class ElectrobunPluginContext internal constructor(
    val activity: Activity,
    private val publish: (String, Any?) -> Unit,
) {
    val applicationContext: Context get() = activity.applicationContext
    fun emit(event: String, data: Any? = null) = publish(event, data)
}

/** A Kotlin plugin belongs to one Activity. Its callbacks run on the main thread. */
abstract class ElectrobunPlugin(protected val context: ElectrobunPluginContext) {
    abstract val commands: Map<String, (ElectrobunPluginCall) -> Unit>
    open fun onCreate(savedState: Bundle?) {}
    open fun onWebViewChanged(webView: WebView) {}
    open fun onBunReady() {}
    open fun onBunDetached() {}
    open fun onResume() {}
    open fun onPause() {}
    open fun onNewIntent(intent: Intent) {}
    open fun onSaveState(state: Bundle) {}
    open fun onDestroy() {}
}

class ElectrobunPluginCall internal constructor(
    val args: JSONObject,
    val capability: String,
    private val authorities: Set<String>,
    private val result: (Boolean, Any?) -> Unit,
    private val publish: (Any?) -> Unit,
) {
    private val active = AtomicBoolean(true)
    private val cancelled = AtomicBoolean(false)
    val isActive: Boolean get() = active.get()
    val isCancelled: Boolean get() = cancelled.get()

    fun requireContentUri(value: String): Uri {
        val uri = Uri.parse(value)
        require(uri.scheme == "content" && uri.authority != null && uri.userInfo == null) {
            "Expected a content URI"
        }
        check("*" in authorities || uri.authority in authorities) { "Content URI authority is outside the capability scope" }
        return uri
    }

    fun resolve(value: Any? = null): Boolean {
        if (!active.compareAndSet(true, false)) return false
        result(true, value)
        return true
    }

    fun reject(message: String) {
        if (active.compareAndSet(true, false)) result(false, message)
    }

    fun progress(value: Any?) {
        if (isActive) publish(value)
    }

    internal fun cancel(message: String) {
        if (active.compareAndSet(true, false)) {
            cancelled.set(true)
            result(false, message)
        }
    }
}

internal class ElectrobunPlugins(private val activity: Activity) {
    private val main = Handler(Looper.getMainLooper())
    private val plugins = linkedMapOf<String, ElectrobunPlugin>()
    private data class Request(val call: ElectrobunPluginCall, val deadline: Runnable)
    private val pending = mutableMapOf<Int, Request>()
    private var send: ((JSONObject) -> Unit)? = null
    private var closed = false
    private var generation = 0L

    private fun context(name: String) = ElectrobunPluginContext(activity) { event, payload ->
        main.post {
            if (!closed) send?.invoke(JSONObject().put("type", "event")
                .put("name", "plugin:" + name + ":" + event).put("payload", payload ?: JSONObject.NULL))
        }
    }

    val saf = ElectrobunSafPlugin(context("saf"))
    val updater = ElectrobunUpdaterPlugin(context("updater"))

    init {
        plugins["saf"] = saf
        plugins["updater"] = updater
`}
${registrations}
    }

    private val capabilities = JSONObject(${policy})

${String.raw`    fun create(state: Bundle?, webView: WebView) {
        each { name, plugin -> plugin.onCreate(state?.getBundle("electrobun.plugin." + name)) }
        webViewChanged(webView)
    }

    fun webViewChanged(webView: WebView) = each { _, plugin -> plugin.onWebViewChanged(webView) }
    fun resume() = each { _, plugin -> plugin.onResume() }
    fun pause() = each { _, plugin -> plugin.onPause() }
    fun newIntent(intent: Intent) = each { _, plugin -> plugin.onNewIntent(intent) }
    fun save(state: Bundle) = each { name, plugin ->
        val bundle = Bundle()
        plugin.onSaveState(bundle)
        state.putBundle("electrobun.plugin." + name, bundle)
    }

    fun attachBun(sender: (JSONObject) -> Unit) {
        send = sender
        each { _, plugin -> plugin.onBunReady() }
    }

    fun detachBun() {
        if (send == null) return
        send = null
        generation++
        val requests = pending.values.toList()
        pending.clear()
        for (request in requests) {
            main.removeCallbacks(request.deadline)
            request.call.cancel("Bun runtime disconnected")
        }
        each { _, plugin -> plugin.onBunDetached() }
    }

    fun destroy() {
        detachBun()
        closed = true
        each { _, plugin -> plugin.onDestroy() }
        plugins.clear()
    }

    fun cancel(id: Int) {
        pending[id]?.call?.cancel("Plugin request cancelled")
    }

    fun invoke(id: Int, params: JSONObject, reply: (Boolean, Any?) -> Unit) {
        if (closed || send == null) {
            reply(false, "Plugin runtime is unavailable")
            return
        }
        val plugin = params.optString("plugin")
        val name = params.optString("command")
        val permission = plugin + ":" + name
        val capability = params.optString("capability")
        val grant = capabilities.optJSONObject(capability)
        if (grant == null || permission !in strings(grant, "allow") || permission in strings(grant, "deny")) {
            reply(false, "Capability denied: " + permission)
            return
        }
        val command = plugins[plugin]?.commands?.get(name)
        if (command == null || pending.containsKey(id)) {
            reply(false, "Unavailable plugin command: " + permission)
            return
        }
        val requestGeneration = generation
        val call = ElectrobunPluginCall(
            params.optJSONObject("args") ?: JSONObject(), capability, strings(grant, "authorities"),
            { ok, value ->
                main.post {
                    val request = if (requestGeneration == generation) pending.remove(id) else null
                    if (request != null) {
                        main.removeCallbacks(request.deadline)
                        reply(ok, value)
                    }
                }
            },
            { data ->
                main.post {
                    if (requestGeneration == generation && pending.containsKey(id)) send?.invoke(JSONObject().put("type", "host-progress")
                        .put("requestId", id).put("payload", data ?: JSONObject.NULL))
                }
            },
        )
        val deadline = Runnable { call.cancel("Plugin request timed out: " + permission) }
        pending[id] = Request(call, deadline)
        main.postDelayed(deadline, params.optLong("timeoutMs", 30_000L).coerceIn(1L, 300_000L))
        try {
            command(call)
        } catch (error: Exception) {
            call.reject(error.message ?: "Plugin command failed")
        }
    }

    private fun strings(objectValue: JSONObject, key: String): Set<String> {
        val array = objectValue.optJSONArray(key) ?: return emptySet()
        return (0 until array.length()).map { array.getString(it) }.toSet()
    }

    private fun each(action: (String, ElectrobunPlugin) -> Unit) {
        for ((name, plugin) in plugins) {
            try {
                action(name, plugin)
            } catch (error: Exception) {
                Log.e("ElectrobunPlugin", "Lifecycle callback failed: " + name, error)
            }
        }
    }
}
`}`;
}
