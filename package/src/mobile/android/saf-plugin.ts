export function renderSafPlugin(packageId: string): string {
	return `package ${packageId}

${String.raw`import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.DocumentsContract
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.io.InputStream
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/** Android Storage Access Framework. All provider I/O runs off the main thread. */
internal class ElectrobunSafPlugin(context: ElectrobunPluginContext) : ElectrobunPlugin(context) {
    companion object {
        const val PICK = 4602
        private const val CHUNK = 64 * 1024
        private const val READ = Intent.FLAG_GRANT_READ_URI_PERMISSION
        private const val WRITE = Intent.FLAG_GRANT_WRITE_URI_PERMISSION
    }
    private data class Picker(val call: ElectrobunPluginCall, val persist: Boolean)
    private data class Stream(val capability: String, val uri: Uri, val resource: Closeable)
    private val worker = Executors.newSingleThreadExecutor()
    private val resolver get() = context.applicationContext.contentResolver
    private val selected = ConcurrentHashMap<Uri, Int>()
    private val streams = mutableMapOf<String, Stream>()
    private var picker: Picker? = null

    override val commands = mapOf<String, (ElectrobunPluginCall) -> Unit>(
        "pick" to ::pick,
        "open" to { call ->
            work(call, onDiscard = { value -> closeHandle((value as JSONObject).getString("handle")) }) { open(call) }
        },
        "read" to { call -> work(call) { read(call) } },
        "write" to { call -> work(call) { write(call) } },
        "close" to { call -> work(call) { close(call) } },
        "list" to { call -> work(call) { list(call) } },
        "release" to { call -> work(call) { release(call) } },
    )

    private fun pick(call: ElectrobunPluginCall) {
        check(picker == null) { "A SAF picker is already open" }
        val mode = call.args.optString("mode", "open")
        val action = when (mode) {
            "open" -> Intent.ACTION_OPEN_DOCUMENT
            "create" -> Intent.ACTION_CREATE_DOCUMENT
            "tree" -> Intent.ACTION_OPEN_DOCUMENT_TREE
            else -> throw IllegalArgumentException("Expected picker mode open, create, or tree")
        }
        val persist = call.args.optBoolean("persist")
        val intent = Intent(action).apply {
            if (mode != "tree") {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = call.args.optString("mimeType", "*/*")
            }
            if (mode == "open" && call.args.optBoolean("multiple")) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            if (mode == "create") putExtra(Intent.EXTRA_TITLE, call.args.optString("name", "document"))
            if (persist) addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && call.args.has("initialUri")) {
                putExtra(DocumentsContract.EXTRA_INITIAL_URI, call.requireContentUri(call.args.getString("initialUri")))
            }
        }
        picker = Picker(call, persist)
        try {
            context.activity.startActivityForResult(intent, PICK)
        } catch (error: Exception) {
            picker = null
            throw error
        }
    }

    fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?): Boolean {
        if (requestCode != PICK) return false
        val request = picker
        picker = null
        if (request == null || !request.call.isActive) return true
        if (resultCode != Activity.RESULT_OK || data == null) {
            request.call.resolve(null)
            return true
        }
        val uris = linkedSetOf<Uri>()
        data.data?.let { uris.add(it) }
        data.clipData?.let { clip ->
            for (index in 0 until clip.itemCount) clip.getItemAt(index).uri?.let { uris.add(it) }
        }
        val flags = data.flags and (READ or WRITE)
        work(request.call) {
            val result = JSONArray()
            val checked = uris.map { request.call.requireContentUri(it.toString()) }
            if (request.persist && (data.flags and Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION == 0 || flags == 0)) {
                error("This document provider did not offer a persistent grant")
            }
            for (uri in checked) {
                if (request.persist) resolver.takePersistableUriPermission(uri, flags)
                selected[uri] = (selected[uri] ?: 0) or flags
                result.put(JSONObject().put("uri", uri.toString()).put("persisted", request.persist)
                    .put("readable", flags and READ != 0).put("writable", flags and WRITE != 0))
            }
            result
        }
        return true
    }

    private fun requireAccess(call: ElectrobunPluginCall, access: Int): Uri {
        val uri = call.requireContentUri(call.args.getString("uri"))
        if (hasAccess(uri, access)) return uri
        error("Use the SAF picker to grant access to this document")
    }

    private fun hasAccess(uri: Uri, access: Int): Boolean {
        fun covers(granted: Uri): Boolean {
            if (granted == uri) return true
            return granted.authority == uri.authority && DocumentsContract.isTreeUri(granted) &&
                DocumentsContract.isTreeUri(uri) &&
                DocumentsContract.getTreeDocumentId(granted) == DocumentsContract.getTreeDocumentId(uri)
        }
        return selected.any { (granted, flags) -> flags and access == access && covers(granted) } ||
            resolver.persistedUriPermissions.any { grant ->
                (access and READ == 0 || grant.isReadPermission) &&
                    (access and WRITE == 0 || grant.isWritePermission) && covers(grant.uri)
            }
    }

    private fun open(call: ElectrobunPluginCall): JSONObject {
        check(streams.size < 32) { "Too many open SAF streams" }
        val mode = call.args.optString("mode", "r")
        require(mode in setOf("r", "wt", "wa")) { "Expected stream mode r, wt, or wa" }
        val uri = requireAccess(call, if (mode == "r") READ else WRITE)
        val resource = if (mode == "r") resolver.openInputStream(uri) else resolver.openOutputStream(uri, mode)
        checkNotNull(resource) { "The provider did not open a stream" }
        if (!call.isActive) {
            resource.close()
            error("Request cancelled while opening stream")
        }
        val handle = UUID.randomUUID().toString()
        streams[handle] = Stream(call.capability, uri, resource)
        return JSONObject().put("handle", handle)
    }

    private fun stream(call: ElectrobunPluginCall): Stream {
        val stream = streams[call.args.getString("handle")]
        check(stream != null && stream.capability == call.capability) { "Unknown SAF stream handle" }
        return stream
    }

    private fun read(call: ElectrobunPluginCall): JSONObject {
        val input = stream(call).resource as? InputStream ?: error("Stream is not readable")
        val size = call.args.optInt("size", CHUNK)
        require(size in 1..CHUNK) { "Read size must be between 1 and 65536" }
        val buffer = ByteArray(size)
        val count = input.read(buffer)
        val data = if (count > 0) Base64.encodeToString(buffer, 0, count, Base64.NO_WRAP) else ""
        return JSONObject().put("eof", count < 0).put("data", data)
    }

    private fun write(call: ElectrobunPluginCall): JSONObject {
        val output = stream(call).resource as? OutputStream ?: error("Stream is not writable")
        val data = call.args.getString("data")
        require(data.length <= ((CHUNK + 2) / 3) * 4) { "Write chunk is too large" }
        val bytes = Base64.decode(data, Base64.DEFAULT)
        require(bytes.size <= CHUNK) { "Write chunk is too large" }
        output.write(bytes)
        return JSONObject().put("size", bytes.size)
    }

    private fun close(call: ElectrobunPluginCall): Any? {
        stream(call)
        closeHandle(call.args.getString("handle"))
        return null
    }

    private fun closeHandle(handle: String) {
        streams.remove(handle)?.resource?.close()
    }

    private fun list(call: ElectrobunPluginCall): JSONArray {
        val uri = requireAccess(call, READ)
        require(DocumentsContract.isTreeUri(uri)) { "Directory listing requires a SAF tree URI" }
        val id = runCatching { DocumentsContract.getDocumentId(uri) }
            .getOrElse { DocumentsContract.getTreeDocumentId(uri) }
        val directory = DocumentsContract.buildChildDocumentsUriUsingTree(uri, id)
        val columns = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
        )
        val result = JSONArray()
        val limit = call.args.optInt("limit", 256).coerceIn(1, 1024)
        resolver.query(directory, columns, null, null, null)?.use { cursor ->
            while (result.length() < limit && call.isActive && cursor.moveToNext()) {
                result.put(JSONObject().put("uri", DocumentsContract.buildDocumentUriUsingTree(uri, cursor.getString(0)).toString())
                    .put("name", cursor.getString(1)).put("mimeType", cursor.getString(2)))
            }
        } ?: error("The provider did not return directory entries")
        return result
    }

    private fun release(call: ElectrobunPluginCall): Any? {
        val uri = call.requireContentUri(call.args.getString("uri"))
        val grant = resolver.persistedUriPermissions.find { it.uri == uri }
            ?: error("This URI has no persistent grant")
        val handles = streams.filterValues { it.uri == uri }.keys.toList()
        for (handle in handles) closeHandle(handle)
        val flags = (if (grant.isReadPermission) READ else 0) or (if (grant.isWritePermission) WRITE else 0)
        resolver.releasePersistableUriPermission(uri, flags)
        selected.remove(uri)
        return null
    }

    private fun work(call: ElectrobunPluginCall, onDiscard: ((Any?) -> Unit)? = null, operation: () -> Any?) {
        worker.execute {
            if (!call.isActive) return@execute
            try {
                val value = operation()
                if (!call.resolve(value)) onDiscard?.invoke(value)
            } catch (error: Exception) {
                call.reject(error.message ?: "Document provider operation failed")
            }
        }
    }

    override fun onBunDetached() {
        worker.execute { closeStreams() }
    }

    override fun onDestroy() {
        worker.execute { closeStreams() }
        worker.shutdown()
    }

    private fun closeStreams() {
        for (stream in streams.values) runCatching { stream.resource.close() }
        streams.clear()
    }
}
`}`;
}
