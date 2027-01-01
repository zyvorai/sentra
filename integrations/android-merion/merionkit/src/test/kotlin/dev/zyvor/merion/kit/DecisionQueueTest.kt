// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

package dev.zyvor.merion.kit

import com.sun.net.httpserver.HttpServer
import org.json.JSONObject
import java.net.InetSocketAddress
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

private class MemoryStore : QueueStore {
    val rows = linkedMapOf<String, String>()
    override fun all(): Map<String, String> = rows.toMap()
    override fun put(id: String, row: String): Boolean { rows[id] = row; return true }
    override fun remove(id: String): Boolean { rows.remove(id); return true }
}

class DecisionQueueTest {
    private var clock = 1000L
    private val store = MemoryStore()
    private val queue = DecisionQueue(store) { clock }

    /** Answer for each approval's POST, and what was posted. */
    private val answers = mutableMapOf<String, Int>()
    private val posted = mutableListOf<Pair<String, String>>()
    private var pending = listOf("a1", "a2")
    private var challenge = "c"

    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        createContext("/") { ex ->
            val body = ex.requestBody.readBytes().decodeToString()
            var status = 200
            var reply = "{}"
            if (ex.requestURI.path == "/v1/inbox") {
                val items = pending.joinToString(",") {
                    """{"id":"$it","kind":"send","prompt":"p","status":"pending","sign":{"format":"merion-approval-v1",
                      "challenge":"$challenge","expires_at":2000,"action_sha256":"s","algorithms":["p256"]}}"""
                }
                reply = """{"pending_approvals":[$items]}"""
            } else {
                val id = ex.requestURI.path.substringAfterLast('/')
                posted += id to JSONObject(body).getString("decision")
                status = answers[id] ?: 200
            }
            val bytes = reply.toByteArray()
            ex.sendResponseHeaders(status, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        start()
    }
    private val host = "http://127.0.0.1:${server.address.port}"

    @AfterTest
    fun stop() = server.stop(0)

    private fun payload(id: String, decision: Decision) =
        ApprovalPayload.text(id, decision, "send", null, SignInfo("merion-approval-v1", "c", 2000, "s", listOf("p256")))

    private fun send(id: String, decision: Decision) =
        queue.send(host, "tok", "phone", id, decision, "sig-$id-${decision.wire}", payload(id, decision), 2000)

    private fun sendUnconfirmed(id: String, decision: Decision) {
        answers[id] = 503
        assertFailsWith<MerionHttpException> { send(id, decision) }
        answers.remove(id)
    }

    @Test
    fun `an unconfirmed decision is kept without the token and resent once`() {
        sendUnconfirmed("a1", Decision.APPROVED)
        assertEquals(Decision.APPROVED, queue.queued(host, "phone", "a1"))
        assertFalse(store.rows.getValue("a1").contains("tok"))
        assertEquals(RetryResult(1, 0, 0), queue.retry(host, "tok", "phone"))
        assertTrue(store.rows.isEmpty())
        assertEquals(RetryResult(0, 0, 0), queue.retry(host, "tok", "phone"))
        assertEquals(2, posted.size)
    }

    @Test
    fun `a new signature replaces the queued one so the old choice is never sent`() {
        sendUnconfirmed("a1", Decision.APPROVED)
        sendUnconfirmed("a1", Decision.DENIED)
        posted.clear()
        queue.retry(host, "tok", "phone")
        assertEquals(listOf("a1" to "denied"), posted)
    }

    @Test
    fun `a refused row is dropped and does not block the rest`() {
        sendUnconfirmed("a1", Decision.APPROVED)
        sendUnconfirmed("a2", Decision.DENIED)
        answers["a1"] = 403
        assertEquals(RetryResult(1, 1, 0), queue.retry(host, "tok", "phone"))
        assertTrue(store.rows.isEmpty())
    }

    @Test
    fun `a refusal on first delivery leaves nothing queued`() {
        answers["a1"] = 409
        assertFailsWith<MerionHttpException> { send("a1", Decision.APPROVED) }
        assertTrue(store.rows.isEmpty())
    }

    @Test
    fun `nothing is resent for another device, a changed challenge, a decided approval or after expiry`() {
        sendUnconfirmed("a1", Decision.APPROVED)
        posted.clear()
        queue.retry(host, "tok", "other-phone")
        challenge = "changed"
        queue.retry(host, "tok", "phone")
        challenge = "c"
        pending = listOf("a2")
        queue.retry(host, "tok", "phone")
        pending = listOf("a1")
        clock = 2000
        queue.retry(host, "tok", "phone")
        assertTrue(posted.isEmpty())
        assertTrue(store.rows.isEmpty())
    }
}
