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
        SessionStatus.NEEDS_PERMISSION -> permissionSummary?.let { "Wants to run $it" } ?: (s.activity ?: "Waiting for approval")
        SessionStatus.WAITING_INPUT -> s.lastMessage?.take(80) ?: "Waiting for your reply"
        SessionStatus.WORKING -> listOfNotNull(s.activity?.takeIf { it.isNotBlank() } ?: "Working", todoFraction(s)).joinToString(" · ")
        SessionStatus.IDLE -> "Done · ${ago(s.lastActivityAt)}".trimEnd(' ', '·')
        SessionStatus.ENDED -> "Ended · ${ago(s.lastActivityAt)}".trimEnd(' ', '·')
    }

    fun todoFraction(s: Session): String? = if (s.todos.isEmpty()) null else "${s.todosDone}/${s.todos.size}"

    fun statusWord(s: SessionStatus): String = when (s) {
        SessionStatus.NEEDS_PERMISSION -> "Needs approval"
        SessionStatus.WAITING_INPUT -> "Waiting for you"
        SessionStatus.WORKING -> "Working"
        SessionStatus.IDLE -> "Done"
        SessionStatus.ENDED -> "Ended"
    }
}
