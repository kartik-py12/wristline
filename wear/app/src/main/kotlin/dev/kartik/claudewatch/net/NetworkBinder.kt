package dev.kartik.claudewatch.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.util.Log
import dev.kartik.claudewatch.protocol.HostPolicy
import dev.kartik.claudewatch.protocol.HostPort
import dev.kartik.claudewatch.protocol.WatchClient
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Dns
import okhttp3.OkHttpClient
import java.net.InetAddress

/**
 * On Wear OS the default network is often the Bluetooth proxy through the phone (or LTE), which
 * cannot reach a Mac on the home LAN. For LAN hosts we explicitly request wifi (this also wakes
 * the wifi radio) and bind OkHttp's sockets + DNS to that network. Tailscale and other hosts use
 * the default network (LTE works there if the watch is on the tailnet).
 *
 * Holding a wifi request costs battery; it is released when nobody needs it (ref-counted).
 */
class NetworkBinder(context: Context, private val onWifiAvailable: () -> Unit = {}) {
    private val cm = context.getSystemService(ConnectivityManager::class.java)
    private val _wifi = MutableStateFlow<Network?>(null)
    val wifi: StateFlow<Network?> = _wifi.asStateFlow()
    private val holders = mutableSetOf<String>()
    private var callback: ConnectivityManager.NetworkCallback? = null

    private val baseClient: OkHttpClient by lazy { WatchClient.defaultHttpClient() }

    @Synchronized
    fun acquireWifi(holder: String) {
        holders += holder
        if (callback != null) return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                _wifi.value = network
                onWifiAvailable()
            }
            override fun onLost(network: Network) {
                if (_wifi.value == network) _wifi.value = null
            }
        }
        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            // A home LAN may have no validated internet; we only need the LAN.
            .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        try {
            cm.requestNetwork(request, cb)
            callback = cb
        } catch (e: Exception) {
            Log.w(TAG, "wifi request failed", e)
        }
    }

    @Synchronized
    fun releaseWifi(holder: String) {
        holders -= holder
        if (holders.isNotEmpty()) return
        callback?.let { runCatching { cm.unregisterNetworkCallback(it) } }
        callback = null
        _wifi.value = null
    }

    /** OkHttp client for [target]: wifi-bound for LAN hosts when wifi comes up within a few seconds. */
    suspend fun clientFor(target: HostPort): OkHttpClient {
        if (!HostPolicy.isLanHost(target.host)) return baseClient
        acquireWifi(HOLDER_CONNECTION)
        val network = withTimeoutOrNull(WIFI_WAIT_MS) { wifi.first { it != null } } ?: return baseClient
        return baseClient.newBuilder()
            .socketFactory(network.socketFactory)
            .dns(object : Dns {
                override fun lookup(hostname: String): List<InetAddress> = network.getAllByName(hostname).toList()
            })
            .build()
    }

    companion object {
        const val HOLDER_CONNECTION = "connection"
        const val HOLDER_DISCOVERY = "discovery"
        private const val WIFI_WAIT_MS = 8_000L
        private const val TAG = "NetworkBinder"
    }
}
