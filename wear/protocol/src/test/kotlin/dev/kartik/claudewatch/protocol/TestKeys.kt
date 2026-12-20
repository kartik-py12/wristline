package dev.kartik.claudewatch.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.io.File
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPair
import java.security.PrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECPrivateKeySpec

object TestKeys {
    private val params = (P256.generateKeyPair().public as ECPublicKey).params

    fun privateFromHex(hex: String): PrivateKey =
        KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(BigInteger(1, Hex.decode(hex)), params))

    fun keyPair(privHex: String, pubHex: String) = KeyPair(P256.publicFromRaw(Hex.decode(pubHex)), privateFromHex(privHex))
}

/** Vectors produced by testvectors/gen-vectors.mjs with Node's crypto (OpenSSL), not javax.crypto. */
object Vectors {
    val all: List<JsonObject> by lazy {
        val f = listOf(File("testvectors/vectors.json"), File("protocol/testvectors/vectors.json")).first { it.exists() }
        Json.parseToJsonElement(f.readText()).jsonArray.map { it.jsonObject }
    }

    fun JsonObject.s(key: String) = this[key]!!.jsonPrimitive.content
    fun JsonObject.arr(key: String): JsonArray = this[key]!!.jsonArray
    fun JsonObject.l(key: String) = this[key]!!.jsonPrimitive.long
}
