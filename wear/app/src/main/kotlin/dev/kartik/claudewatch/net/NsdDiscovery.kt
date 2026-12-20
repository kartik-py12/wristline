package dev.kartik.claudewatch.net

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.util.Log
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume

data class FoundMac(
    val serviceName: String,
    /** TXT name=, falls back to the service name */
    val name: String,
    val host: String,
    val port: Int,
    /** TXT id= (8 hex chars) */
    val bridgeId: String?,
)

/**
 * mDNS / DNS-SD browse for `_claudewatch._tcp` (PROTOCOL.md section 1). Emits the full list of
 * resolved Macs each time it changes. Holds a multicast lock while collecting.
 */
class NsdDiscovery(private val context: Context) {
    private val nsd = context.getSystemService(NsdManager::class.java)

    fun discover(): Flow<List<FoundMac>> = callbackFlow {
        val found = LinkedHashMap<String, FoundMac>()
        val toResolve = Channel<NsdServiceInfo>(Channel.UNLIMITED)

        val wifi = context.applicationContext.getSystemService(WifiManager::class.java)
        val lock = wifi?.createMulticastLock("claudewatch-mdns")?.apply { setReferenceCounted(false); acquire() }

        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) {}
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) { Log.w(TAG, "start failed $errorCode") }
            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
            override fun onServiceFound(info: NsdServiceInfo) { toResolve.trySend(info) }
            override fun onServiceLost(info: NsdServiceInfo) {
                synchronized(found) { if (found.remove(info.serviceName) != null) trySend(found.values.toList()) }
            }
        }

        // NsdManager resolves one service at a time, so resolve sequentially.
        val resolver = launch {
            for (info in toResolve) {
                val r = resolve(info) ?: continue
                synchronized(found) {
                    found[r.serviceName] = r
                    trySend(found.values.toList())
                }
            }
        }

        trySend(emptyList())
        nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)

        awaitClose {
            resolver.cancel()
            runCatching { nsd.stopServiceDiscovery(listener) }
            runCatching { lock?.release() }
        }
    }

    @Suppress("DEPRECATION") // resolveService is deprecated on API 34 but still works and covers API 30-33.
    private suspend fun resolve(info: NsdServiceInfo): FoundMac? = suspendCancellableCoroutine { cont ->
        nsd.resolveService(info, object : NsdManager.ResolveListener {
            override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                Log.w(TAG, "resolve ${serviceInfo.serviceName} failed $errorCode")
                if (cont.isActive) cont.resume(null)
            }

            override fun onServiceResolved(s: NsdServiceInfo) {
                val host = s.host?.hostAddress
                val txt = s.attributes ?: emptyMap()
                fun attr(k: String) = txt[k]?.let { String(it, Charsets.UTF_8) }
                val mac = if (host == null) null else FoundMac(
                    serviceName = s.serviceName,
                    name = attr("name")?.takeIf { it.isNotBlank() } ?: s.serviceName,
                    host = host.substringBefore('%'), // drop IPv6 scope id
                    port = s.port,
                    bridgeId = attr("id"),
                )
                if (cont.isActive) cont.resume(mac)
            }
        })
    }

    companion object {
        const val SERVICE_TYPE = "_claudewatch._tcp"
        private const val TAG = "NsdDiscovery"
    }
}
