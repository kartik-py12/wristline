package dev.kartik.claudewatch.protocol

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.time.Instant

// ---------------------------------------------------------------------------------------------
// Data model (PROTOCOL.md section 4). Every field has a default so a bridge that omits or adds
// fields never crashes the watch.
// ---------------------------------------------------------------------------------------------

@Serializable
data class Todo(
    val content: String = "",
    val status: String = "pending", // completed | in_progress | pending
) {
    val isCompleted get() = status == "completed"
    val isInProgress get() = status == "in_progress"
}

@Serializable
data class Controllable(val tmux: Boolean = false, val sdk: Boolean = false, val terminal: Boolean = false, val agent: Boolean = false)

/** A folder on the Mac where sessions ran: a choice for "New session". */
@Serializable
data class Project(val path: String = "", val name: String = "", val lastUsed: Long = 0)

@Serializable
data class Session(
    val id: String,
    val name: String = "",
    val cwd: String = "",
    val branch: String? = null,
    val status: String = "idle",
    val startedAt: Long? = null,
    val lastActivityAt: Long? = null,
    val activity: String? = null,
    val lastMessage: String? = null,
    val todos: List<Todo> = emptyList(),
    val pendingPermissionId: String? = null,
    val controllable: Controllable = Controllable(),
    val model: String? = null,
    /** A Claude Code process still has the session open: idle means paused, not done. */
    val open: Boolean = false,
    /** Id of the Claude account it runs on, if the bridge knows. */
    val account: String? = null,
    /** The last turn was stopped by a usage limit. */
    val limited: Boolean = false,
) {
    val state: SessionStatus get() = SessionStatus.fromWire(status)
    val displayName: String get() = name.ifBlank { cwd.substringAfterLast('/').ifBlank { id.take(8) } }
    val todosDone: Int get() = todos.count { it.isCompleted }
}

enum class SessionStatus(val wire: String, val rank: Int) {
    NEEDS_PERMISSION("needs_permission", 0),
    WAITING_INPUT("waiting_input", 1),
    WORKING("working", 2),
    IDLE("idle", 3),
    ENDED("ended", 4);

    val needsYou get() = this == NEEDS_PERMISSION || this == WAITING_INPUT
    val isDone get() = this == IDLE || this == ENDED

    companion object {
        fun fromWire(s: String): SessionStatus = entries.firstOrNull { it.wire == s } ?: IDLE
    }
}

/** One usage window: percent used (0-100) and when it resets (epoch ms, Mac clock). */
@Serializable
data class UsageWindow(val pct: Double = 0.0, val resetsAt: Long? = null)

/** A Claude account on the Mac (its own Claude Code config folder) with its latest usage reading. */
@Serializable
data class Account(
    val id: String,
    val label: String = "",
    val email: String? = null,
    val active: Boolean = false,
    val loggedIn: Boolean = true,
    val fiveHour: UsageWindow? = null,
    val sevenDay: UsageWindow? = null,
    /** When the last reading came in (epoch ms), null if never. */
    val updatedAt: Long? = null,
    val limited: Boolean = false,
    val limitedUntil: Long? = null,
    /** Open sessions running on it. */
    val sessions: Int = 0,
) {
    val displayName: String get() = label.ifBlank { id }

    /** The fuller of the two windows, 0-100, or null before the first reading. */
    val load: Double?
        get() = if (limited) 100.0 else listOfNotNull(fiveHour?.pct, sevenDay?.pct).maxOrNull()
}

/** What happened to one session the switch tried to move. */
@Serializable
data class MoveResult(val sessionId: String = "", val ok: Boolean = false, val error: String? = null)

/** An account crossed 80, 95 or 100% of a window. */
data class UsageAlert(
    val accountId: String,
    val label: String,
    val window: String, // five_hour | seven_day
    val level: Int,
    val pct: Double,
    val resetsAt: Long?,
    val suggestId: String?,
    val suggestLabel: String?,
) {
    val windowName: String get() = if (window == "seven_day") "weekly" else "5-hour"
}

@Serializable
data class Event(
    val ts: Long = 0,
    val kind: String = "notification",
    val text: String = "",
    val tool: String? = null,
    val ok: Boolean? = null,
)

data class PermissionRequest(
    val requestId: String,
    val sessionId: String,
    val sessionName: String,
    val tool: String,
    val summary: String,
    val detail: String,
    /** Epoch ms on the Mac's clock, or null if the bridge sent nothing usable. */
    val expiresAt: Long?,
)

// ---------------------------------------------------------------------------------------------
// Inbound (bridge -> watch, inside encryption)
// ---------------------------------------------------------------------------------------------

sealed interface Inbound {
    /** Request id this message answers, if any. */
    val replyTo: String? get() = null

    data class Pong(val id: String?) : Inbound { override val replyTo get() = id }
    data class Sessions(val id: String?, val sessions: List<Session>) : Inbound { override val replyTo get() = id }
    data class Snapshot(val id: String?, val session: Session, val events: List<Event>) : Inbound { override val replyTo get() = id }
    data class SessionEvent(val sessionId: String, val event: Event) : Inbound
    data class SessionUpdated(val session: Session) : Inbound
    data class SessionRemoved(val sessionId: String) : Inbound
    data class Permission(val request: PermissionRequest) : Inbound
    data class PermissionResolved(val requestId: String, val decision: String, val by: String) : Inbound
    data class Ack(
        val id: String?,
        val ok: Boolean,
        val via: String?,
        val error: String?,
        val sessionId: String? = null,
        val moved: List<MoveResult> = emptyList(),
    ) : Inbound { override val replyTo get() = id }
    data class Accounts(val id: String?, val accounts: List<Account>, val activeId: String?) : Inbound { override val replyTo get() = id }
    data class AccountsUpdated(val accounts: List<Account>, val activeId: String?) : Inbound
    data class AccountAlertMsg(val alert: UsageAlert) : Inbound
    data class Projects(val id: String?, val projects: List<Project>) : Inbound { override val replyTo get() = id }
    data class Insight(val id: String?, val sessionId: String, val summary: String, val replies: List<String>, val pending: Boolean, val failed: Boolean) : Inbound {
        override val replyTo get() = id
    }
    data class History(val id: String?, val sessionId: String, val events: List<Event>, val more: Boolean) : Inbound { override val replyTo get() = id }
    data class SttResult(val streamId: String, val text: String, val isFinal: Boolean) : Inbound
    data class SttEnd(val streamId: String) : Inbound
    data class Error(val code: String, val message: String, val id: String?) : Inbound { override val replyTo get() = id }
    data class Paired(val deviceId: String, val deviceSecret: ByteArray, val bridgeId: String, val name: String) : Inbound
    /** Where to find the Mac when it can't be reached directly (docs/RELAY.md); null = no relay. */
    data class RelayInfo(val url: String?) : Inbound
    /** The Mac forgot this watch after our `device.unpair` (PROTOCOL.md 2a). */
    data class DeviceUnpaired(val id: String?, val ok: Boolean) : Inbound { override val replyTo get() = id }
    /** Answer to hub.hello (PROTOCOL.md 4c): the agreed app protocol version and what this device may do. */
    data class HubWelcome(
        val id: String?,
        val app: String,
        val proto: Int,
        val features: List<String>,
        val scopes: List<String>,
        val routes: List<String>,
        val hubVersion: Int,
        val hubFeatures: List<String>,
    ) : Inbound { override val replyTo get() = id }
    data class Unknown(val type: String, val raw: JsonObject) : Inbound
}

object Wire {
    val json = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
        explicitNulls = false
        encodeDefaults = true
    }

    fun parseObject(text: String): JsonObject = try {
        json.parseToJsonElement(text).jsonObject
    } catch (e: Exception) {
        throw ProtocolException("not a JSON object", e)
    }

    fun encode(obj: JsonObject): String = obj.toString()

    fun parse(text: String): Inbound = parse(parseObject(text))

    fun parse(o: JsonObject): Inbound {
        val t = o.str("t") ?: throw ProtocolException("message without t")
        return try {
            when (t) {
                "pong" -> Inbound.Pong(o.str("id"))
                "sessions" -> Inbound.Sessions(o.str("id"), decodeList(o["sessions"]))
                "session.snapshot" -> Inbound.Snapshot(
                    o.str("id"),
                    json.decodeFromJsonElement(o.req("session")),
                    decodeList(o["events"]),
                )
                "session.event" -> Inbound.SessionEvent(o.reqStr("sessionId"), json.decodeFromJsonElement(o.req("event")))
                "session.updated" -> Inbound.SessionUpdated(json.decodeFromJsonElement(o.req("session")))
                "session.removed" -> Inbound.SessionRemoved(o.reqStr("sessionId"))
                "permission.request" -> Inbound.Permission(
                    PermissionRequest(
                        requestId = o.reqStr("requestId"),
                        sessionId = o.str("sessionId") ?: "",
                        sessionName = o.str("sessionName") ?: "",
                        tool = o.str("tool") ?: "",
                        summary = o.str("summary") ?: "",
                        detail = o.str("detail") ?: "",
                        expiresAt = parseEpochMs(o["expiresAt"]),
                    ),
                )
                "permission.resolved" -> Inbound.PermissionResolved(o.reqStr("requestId"), o.str("decision") ?: "", o.str("by") ?: "")
                "ack" -> Inbound.Ack(o.str("id"), o.bool("ok") ?: false, o.str("via"), o.str("error"), o.str("sessionId"), decodeList(o["moved"]))
                "accounts" -> Inbound.Accounts(o.str("id"), decodeList(o["accounts"]), o.str("activeId"))
                "accounts.updated" -> Inbound.AccountsUpdated(decodeList(o["accounts"]), o.str("activeId"))
                "account.alert" -> Inbound.AccountAlertMsg(
                    UsageAlert(
                        accountId = o.reqStr("accountId"),
                        label = o.str("label") ?: "",
                        window = o.str("window") ?: "five_hour",
                        level = o.int("level") ?: 0,
                        pct = (o["pct"] as? JsonPrimitive)?.doubleOrNull ?: 0.0,
                        resetsAt = parseEpochMs(o["resetsAt"]),
                        suggestId = (o["suggest"] as? JsonObject)?.str("id"),
                        suggestLabel = (o["suggest"] as? JsonObject)?.str("label"),
                    ),
                )
                "projects" -> Inbound.Projects(o.str("id"), decodeList(o["projects"]))
                "session.insight" -> Inbound.Insight(
                    o.str("id"),
                    o.reqStr("sessionId"),
                    o.str("summary") ?: "",
                    decodeList<String>(o["replies"]).filter { it.isNotBlank() },
                    o.bool("pending") ?: false,
                    o.bool("failed") ?: false,
                )
                "session.history" -> Inbound.History(o.str("id"), o.str("sessionId") ?: "", decodeList(o["events"]), o.bool("more") ?: false)
                "stt.result" -> Inbound.SttResult(o.reqStr("streamId"), o.str("text") ?: "", o.bool("isFinal") ?: false)
                "stt.end" -> Inbound.SttEnd(o.reqStr("streamId"))
                "error" -> Inbound.Error(o.str("code") ?: "error", o.str("message") ?: "", o.str("id"))
                "paired" -> Inbound.Paired(
                    deviceId = o.reqStr("deviceId"),
                    deviceSecret = B64.decode(o.reqStr("deviceSecret")),
                    bridgeId = o.reqStr("bridgeId"),
                    name = o.str("name") ?: "Mac",
                )
                "hub.welcome" -> {
                    val hub = o["hub"] as? JsonObject
                    val policy = o["policy"] as? JsonObject
                    Inbound.HubWelcome(
                        o.str("id"), o.reqStr("app"), o.int("proto") ?: throw ProtocolException("missing proto"),
                        decodeList(o["features"]), decodeList(o["scopes"]), decodeList(policy?.get("routes")),
                        hub?.int("version") ?: 0, decodeList(hub?.get("features")),
                    )
                }
                "device.unpaired" -> Inbound.DeviceUnpaired(o.str("id"), o.bool("ok") ?: false)
                "relay" -> Inbound.RelayInfo(o.str("url")?.trim()?.takeIf { it.isNotEmpty() })
                else -> Inbound.Unknown(t, o)
            }
        } catch (e: ProtocolException) {
            throw e
        } catch (e: Exception) {
            throw ProtocolException("malformed $t message: ${e.message}", e)
        }
    }

    private inline fun <reified T> decodeList(e: JsonElement?): List<T> =
        if (e == null || e is JsonNull) emptyList() else json.decodeFromJsonElement(e)

    /**
     * expiresAt's unit is not pinned down in PROTOCOL.md. Accept epoch ms (expected), epoch seconds,
     * numeric strings and ISO-8601 strings.
     */
    fun parseEpochMs(e: JsonElement?): Long? {
        if (e == null || e is JsonNull || e !is JsonPrimitive) return null
        val n: Long? = if (e.isString) e.content.toLongOrNull() else (e.longOrNull ?: e.doubleOrNull?.toLong())
        if (n != null) return if (n < 100_000_000_000L) n * 1000 else n
        return if (e.isString) runCatching { Instant.parse(e.content).toEpochMilli() }.getOrNull() else null
    }
}

// ---------------------------------------------------------------------------------------------
// Outbound (watch -> bridge, inside encryption)
// ---------------------------------------------------------------------------------------------

object Out {
    fun ping(id: String) = msg("ping") { put("id", id) }
    fun sessionsList(id: String) = msg("sessions.list") { put("id", id) }
    fun subscribe(id: String, sessionId: String) = msg("session.subscribe") { put("id", id); put("sessionId", sessionId) }
    fun unsubscribe(sessionId: String) = msg("session.unsubscribe") { put("sessionId", sessionId) }
    fun insight(id: String, sessionId: String) = msg("session.insight") { put("id", id); put("sessionId", sessionId) }
    fun projectsList(id: String) = msg("projects.list") { put("id", id) }
    fun accountsList(id: String) = msg("accounts.list") { put("id", id) }
    fun accountSwitch(id: String, accountId: String, move: List<String> = emptyList()) = msg("account.switch") {
        put("id", id)
        put("accountId", accountId)
        if (move.isNotEmpty()) put("move", kotlinx.serialization.json.JsonArray(move.map { JsonPrimitive(it) }))
    }
    fun sessionCreate(id: String, cwd: String, prompt: String) = msg("session.create") { put("id", id); put("cwd", cwd); put("prompt", prompt) }
    fun history(id: String, sessionId: String, before: Long?, limit: Int = 40) = msg("session.history") {
        put("id", id)
        put("sessionId", sessionId)
        if (before != null) put("before", before)
        put("limit", limit)
    }
    fun promptSend(id: String, sessionId: String, text: String) =
        msg("prompt.send") { put("id", id); put("sessionId", sessionId); put("text", text) }
    fun interrupt(id: String, sessionId: String) = msg("session.interrupt") { put("id", id); put("sessionId", sessionId) }
    fun permissionRespond(id: String, requestId: String, allow: Boolean, message: String? = null) =
        msg("permission.respond") {
            put("id", id)
            put("requestId", requestId)
            put("decision", if (allow) "allow" else "deny")
            if (message != null) put("message", message)
        }
    fun sttStart(id: String, streamId: String, language: String? = null) = msg("stt.start") {
        put("id", id)
        put("streamId", streamId)
        put("sampleRate", 16000)
        put("encoding", "linear16")
        put("channels", 1)
        if (language != null) put("language", language)
    }
    fun sttAudio(streamId: String, pcm16le: ByteArray) = msg("stt.audio") { put("streamId", streamId); put("data", B64.encode(pcm16le)) }
    fun sttStop(streamId: String) = msg("stt.stop") { put("streamId", streamId) }
    /** Agree on the app protocol (PROTOCOL.md 4c). [apps]: app id to supported [min, max]. */
    fun hubHello(id: String, apps: Map<String, IntRange>, features: List<String> = emptyList(), clientName: String? = null, clientVersion: String? = null) =
        msg("hub.hello") {
            put("id", id)
            put("apps", buildJsonObject { apps.forEach { (k, r) -> put(k, buildJsonArray { add(JsonPrimitive(r.first)); add(JsonPrimitive(r.last)) }) } })
            put("features", buildJsonArray { features.forEach { add(JsonPrimitive(it)) } })
            if (clientName != null || clientVersion != null) put("client", buildJsonObject { put("name", clientName ?: ""); put("version", clientVersion ?: "") })
        }
    /** Ask the Mac to forget this watch now (PROTOCOL.md 2a). */
    fun deviceUnpair(id: String) = msg("device.unpair") { put("id", id) }

    private inline fun msg(t: String, crossinline body: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit): JsonObject =
        buildJsonObject { put("t", t); body() }
}

// JSON helpers ----------------------------------------------------------------------------------

internal fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
internal fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
internal fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull
internal fun JsonObject.req(key: String): JsonElement = this[key]?.takeIf { it !is JsonNull } ?: throw ProtocolException("missing $key")
internal fun JsonObject.reqStr(key: String): String = str(key) ?: throw ProtocolException("missing $key")
