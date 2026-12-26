package dev.kartik.claudewatch.service

import android.content.Context
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager

/** Distinct buzz patterns so you can tell what happened without looking. */
class Haptics(context: Context) {
    private val vibrator: Vibrator? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            context.getSystemService(VibratorManager::class.java)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            context.getSystemService(Vibrator::class.java)
        }

    @Volatile var enabled: Boolean = true

    /** Strong double-double: a session is blocked on your approval. */
    fun permissionRequest() = play(longArrayOf(0, 180, 90, 180, 260, 180, 90, 180), intArrayOf(0, 255, 0, 255, 0, 255, 0, 255))

    /** Two medium taps: a session is waiting for your reply. */
    fun needsInput() = play(longArrayOf(0, 120, 100, 120), intArrayOf(0, 200, 0, 200))

    /** One soft long tap: a session finished. */
    fun done() = play(longArrayOf(0, 260), intArrayOf(0, 140))

    /** Three quick light taps: an account is running low on usage. */
    fun usageAlert() = play(longArrayOf(0, 70, 80, 70, 80, 70), intArrayOf(0, 160, 0, 160, 0, 160))

    fun tick() {
        if (!enabled) return
        vibrator?.vibrate(VibrationEffect.createPredefined(VibrationEffect.EFFECT_TICK))
    }

    private fun play(timings: LongArray, amplitudes: IntArray) {
        if (!enabled) return
        val v = vibrator ?: return
        if (!v.hasVibrator()) return
        val effect = if (v.hasAmplitudeControl()) VibrationEffect.createWaveform(timings, amplitudes, -1)
        else VibrationEffect.createWaveform(timings, -1)
        v.vibrate(effect)
    }
}
