package dev.kartik.claudewatch.ui

import dev.kartik.claudewatch.protocol.Session
import dev.kartik.claudewatch.protocol.SessionStatus

object Fmt {
    fun ago(ms: Long?, now: Long = System.currentTimeMillis()): String {
        if (ms == null || ms <= 0) return ""
        val s = ((now - ms) / 1000).coerceAtLeast(0)
        return when {
            s < 45 -> "just now"
            s < 3600 -> "${(s + 30) / 60} min ago"
            s < 86_400 -> "${s / 3600} h ago"
            else -> "${s / 86_400} d ago"
        }
    }

    fun duration(fromMs: Long?, now: Long = System.currentTimeMillis()): String {
        if (fromMs == null || fromMs <= 0) return ""
        val m = ((now - fromMs) / 60_000).coerceAtLeast(0)
        return if (m < 60) "$m min" else "${m / 60} h ${m % 60} min"
    }

    fun countdown(remainingMs: Long): String {
        val s = (remainingMs / 1000).coerceAtLeast(0)
        return "%d:%02d".format(s / 60, s % 60)
    }

    /** /Users/kartik/code/pulse-api -> ~/code/pulse-api */
    fun shortPath(cwd: String): String = Regex("^/Users/[^/]+").replace(cwd, "~").ifBlank { cwd }

    /** Subtitle under a session in the list (design screen 2). */
    fun listSubtitle(s: Session, permissionSummary: String?): String = when (s.state) {
        SessionStatus.NEEDS_PERMISSION -> permissionSummary?.let { "Needs OK: $it" } ?: (s.activity ?: "Waiting for approval")
        SessionStatus.WAITING_INPUT -> s.lastMessage?.take(80) ?: "Waiting for your reply"
        SessionStatus.WORKING -> listOfNotNull(todoFraction(s), s.activity?.takeIf { it.isNotBlank() } ?: "Working").joinToString(" · ")
        SessionStatus.IDLE -> "${if (s.open) "Idle" else "Done"} · ${ago(s.lastActivityAt)}".trimEnd(' ', '·')
        SessionStatus.ENDED -> "Ended · ${ago(s.lastActivityAt)}".trimEnd(' ', '·')
    }

    fun todoFraction(s: Session): String? = if (s.todos.isEmpty()) null else "${s.todosDone}/${s.todos.size}"

    fun statusWord(s: SessionStatus, open: Boolean = false): String = when (s) {
        SessionStatus.NEEDS_PERMISSION -> "Needs approval"
        SessionStatus.WAITING_INPUT -> "Waiting for you"
        SessionStatus.WORKING -> "Working"
        SessionStatus.IDLE -> if (open) "Idle" else "Done"
        SessionStatus.ENDED -> "Ended"
    }

    /** The permission summary without a verb that the screen already says ("wants to run"). */
    fun permissionBody(tool: String, summary: String): String =
        if (tool == "Bash" || tool == "PowerShell") summary.removePrefix("Run: ") else summary

    /** Which way prompts reach this session, in words, or null if they can't. */
    fun sendPath(s: Session): String? = when {
        s.controllable.tmux -> "tmux"
        s.controllable.terminal -> "Terminal"
        s.controllable.agent -> "background session"
        s.controllable.sdk -> "headless"
        else -> null
    }
}
