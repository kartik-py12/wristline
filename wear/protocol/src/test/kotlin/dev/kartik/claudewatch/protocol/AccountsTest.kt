package dev.kartik.claudewatch.protocol

import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AccountsTest {
    private val accountsJson = """
        [{"id":"main","label":"Work 1","email":"k@example.com","active":true,"loggedIn":true,
          "fiveHour":{"pct":71.4,"resetsAt":1766230000000},"sevenDay":{"pct":40,"resetsAt":1766700000000},
          "updatedAt":1766217000000,"limited":false,"limitedUntil":null,"sessions":2,"future":1},
         {"id":"spare","label":"Spare 3","active":false,"limited":true,"limitedUntil":1766231000000,
          "fiveHour":{"pct":100,"resetsAt":1766231000000},"sevenDay":null}]
    """.trimIndent()

    @Test fun parsesAccountsAndUpdates() {
        val m = Wire.parse("""{"t":"accounts","id":"w3","activeId":"main","accounts":$accountsJson}""") as Inbound.Accounts
        assertEquals("w3", m.replyTo)
        assertEquals("main", m.activeId)
        assertEquals(2, m.accounts.size)
        with(m.accounts[0]) {
            assertEquals("Work 1", displayName)
            assertEquals(71.4, fiveHour!!.pct, 0.001)
            assertEquals(1766230000000L, fiveHour!!.resetsAt)
            assertEquals(71.4, load!!, 0.001)
            assertEquals(2, sessions)
        }
        with(m.accounts[1]) {
            assertTrue(limited)
            assertNull(sevenDay)
            assertEquals(100.0, load!!, 0.001)
            assertTrue(loggedIn) // default when the bridge leaves it out
        }
        val u = Wire.parse("""{"t":"accounts.updated","activeId":"spare","accounts":$accountsJson}""") as Inbound.AccountsUpdated
        assertEquals("spare", u.activeId)
    }

    @Test fun parsesAlertAndAckWithMoves() {
        val a = Wire.parse(
            """{"t":"account.alert","accountId":"main","label":"Work 1","window":"five_hour","level":95,"pct":96.2,
                "resetsAt":1766230000,"suggest":{"id":"spare","label":"Spare 3"}}""",
        ) as Inbound.AccountAlertMsg
        assertEquals(95, a.alert.level)
        assertEquals("5-hour", a.alert.windowName)
        assertEquals(1766230000000L, a.alert.resetsAt) // seconds accepted
        assertEquals("Spare 3", a.alert.suggestLabel)

        val ack = Wire.parse("""{"t":"ack","id":"w4","ok":true,"moved":[{"sessionId":"s1","ok":true},{"sessionId":"s2","ok":false,"error":"Busy"}]}""") as Inbound.Ack
        assertEquals(2, ack.moved.size)
        assertFalse(ack.moved[1].ok)
        assertEquals("Busy", ack.moved[1].error)
    }

    @Test fun storeKeepsAccountsAndSignalsAlerts() {
        val store = SessionStore()
        store.apply(Wire.parse("""{"t":"accounts","id":"w1","activeId":"main","accounts":$accountsJson}"""))
        assertEquals("Work 1", store.state.value.activeAccount?.label)
        assertEquals("Spare 3", store.state.value.account("spare")?.label)
        store.apply(Wire.parse("""{"t":"accounts.updated","activeId":"spare","accounts":$accountsJson}"""))
        assertEquals("spare", store.state.value.activeAccountId)
        val signals = store.apply(Wire.parse("""{"t":"account.alert","accountId":"main","label":"Work 1","window":"seven_day","level":80,"pct":81}"""))
        val sig = signals.single() as Signal.Usage
        assertEquals("weekly", sig.alert.windowName)
        assertNull(sig.alert.suggestId)
    }

    @Test fun sessionCarriesAccount() {
        val m = Wire.parse("""{"t":"session.updated","session":{"id":"x","account":"spare","limited":true}}""") as Inbound.SessionUpdated
        assertEquals("spare", m.session.account)
        assertTrue(m.session.limited)
        val old = Wire.parse("""{"t":"session.updated","session":{"id":"y"}}""") as Inbound.SessionUpdated
        assertNull(old.session.account)
        assertFalse(old.session.limited)
    }

    @Test fun outboundSwitch() {
        val o = Out.accountSwitch("w9", "spare", listOf("s1", "s2"))
        assertEquals("account.switch", o["t"]!!.jsonPrimitive.content)
        assertEquals("spare", o["accountId"]!!.jsonPrimitive.content)
        assertEquals(listOf("s1", "s2"), o["move"]!!.jsonArray.map { it.jsonPrimitive.content })
        assertNull(Out.accountSwitch("w10", "main")["move"])
        assertEquals("accounts.list", Out.accountsList("w11")["t"]!!.jsonPrimitive.content)
    }
}
