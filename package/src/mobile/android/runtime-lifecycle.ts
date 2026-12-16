export function renderRuntimeLifecycle(packageId: string): string {
	return `package ${packageId}

${String.raw`import android.app.Activity
import android.os.Handler
import android.os.Looper
import org.json.JSONObject

/** Owns one Bun generation at a time. Activity callbacks and frame routing use the main thread. */
internal class ElectrobunRuntimeLifecycle(
    private val activity: Activity,
    private val onFrame: (JSONObject) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private var generation = 0
    private var fallback: Runnable? = null
    var runtime: BunRuntime? = null
        private set
    var ready = false
        private set

    fun start(script: String?, onWindowTimeout: () -> Unit) {
        stop()
        val current = generation
        val child = BunRuntime(activity, script) { frame ->
            main.post {
                if (current != generation) return@post
                when (frame.optString("type")) {
                    "ready" -> {
                        if (ready) return@post
                        ready = true
                    }
                    "runtime-disconnected" -> ready = false
                }
                onFrame(frame)
            }
        }
        runtime = child
        child.start()
        val timeout = Runnable { if (current == generation) onWindowTimeout() }
        fallback = timeout
        main.postDelayed(timeout, 6000L)
    }

    fun stop() {
        generation++
        ready = false
        fallback?.let { main.removeCallbacks(it) }
        fallback = null
        val previous = runtime
        runtime = null
        previous?.stop()
    }
}
`}`;
}
