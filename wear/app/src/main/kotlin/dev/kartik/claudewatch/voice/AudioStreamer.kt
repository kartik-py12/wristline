package dev.kartik.claudewatch.voice

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlin.math.sqrt

/**
 * 16 kHz mono PCM16 (little-endian, the native order on ARM) from the mic, delivered in ~100 ms
 * chunks (3200 bytes) together with a 0..1 loudness level for the waveform.
 */
class AudioStreamer {
    private var job: Job? = null

    /** Caller must hold RECORD_AUDIO. Returns false if the mic could not be opened. */
    @SuppressLint("MissingPermission")
    fun start(scope: CoroutineScope, onChunk: (pcm: ByteArray, level: Float) -> Unit): Boolean {
        if (job?.isActive == true) return true
        val minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (minBuf <= 0) return false
        val rec = try {
            AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                maxOf(minBuf, CHUNK_BYTES * 4),
            )
        } catch (e: Exception) {
            return false
        }
        if (rec.state != AudioRecord.STATE_INITIALIZED) {
            rec.release()
            return false
        }
        rec.startRecording()
        job = scope.launch(Dispatchers.IO) {
            val buf = ByteArray(CHUNK_BYTES)
            try {
                while (isActive) {
                    var off = 0
                    while (off < CHUNK_BYTES && isActive) {
                        val n = rec.read(buf, off, CHUNK_BYTES - off)
                        if (n <= 0) break
                        off += n
                    }
                    if (off == 0) break
                    onChunk(buf.copyOf(off), level(buf, off))
                }
            } finally {
                // Released here, on the reading thread, so stop() never races a blocking read().
                runCatching { rec.stop() }
                rec.release()
            }
        }
        return true
    }

    fun stop() {
        job?.cancel()
        job = null
    }

    private fun level(buf: ByteArray, len: Int): Float {
        var sum = 0.0
        var i = 0
        while (i + 1 < len) {
            val s = ((buf[i + 1].toInt() shl 8) or (buf[i].toInt() and 0xff)).toShort().toDouble()
            sum += s * s
            i += 2
        }
        val rms = sqrt(sum / (len / 2).coerceAtLeast(1))
        return (rms / 6000.0).toFloat().coerceIn(0f, 1f)
    }

    companion object {
        const val SAMPLE_RATE = 16_000
        const val CHUNK_BYTES = SAMPLE_RATE * 2 / 10 // 100 ms of 16-bit mono
    }
}
