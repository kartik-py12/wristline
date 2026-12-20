package dev.kartik.claudewatch

import android.app.Application

class ClaudeWatchApp : Application() {
    lateinit var graph: AppGraph
        private set

    override fun onCreate() {
        super.onCreate()
        graph = AppGraph(this)
        graph.start()
    }
}
