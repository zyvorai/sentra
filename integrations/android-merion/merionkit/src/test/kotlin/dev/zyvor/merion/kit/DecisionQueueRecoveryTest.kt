// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

package dev.zyvor.merion.kit

import com.sun.net.httpserver.HttpServer
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.InetSocketAddress
import java.util.Properties
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Rows on disk, so that a second instance sees what a restarted app would. */
private class FileStore(private val file: File) : QueueStore {
    private fun load() = Properties().also { p -> if (file.exists()) file.reader().use(p::load) }
    private fun save(p: Properties): Boolean { file.writer().use { p.store(it, null) }; return true }
    override fun all(): Map<String, String> = load().let { p -> p.stringPropertyNames().associateWith { p.getProperty(it) } }
    override fun put(id: String, row: String) = load().let { it.setProperty(id, row); save(it) }
    override fun remove(id: String) = load().let { it.remove(id); save(it) }
}

class DecisionQueueRecoveryTest {
    private var clock = 1000L
    private val file = File.createTempFile("queue", ".properties").apply { delete(); deleteOnExit() }
    private fun newQueue() = DecisionQueue(FileStore(file)) { clock }
    private fun rows() = FileStore(file).all()

    private val answers = mutableMapOf<String, Int>()
    /** Approvals whose POST the server records and then answers with a broken connection. */
    private val dropped = mutableSetOf<String>()
    private val recorded = mutableListOf<String>()
    private val pending = linkedSetOf("a1", "a2")

    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        createContext("/") { ex ->
            ex.requestBody.readBytes()
            var status = 200
            var reply = "{}"
            if (ex.requestURI.path == "/v1/inbox") {
                val items = pending.joinToString(",") {
                    """{"id":"$it","kind":"send","prompt":"p","status":"pending","sign":{"format":"merion-approval-v1",
                      "challenge":"c","expires_at":2000,"action_sha256":"s","algorithms":["p256"]}}"""
                }
                reply = """{"pending_approvals":[$items]}"""
            } else {
                val id = ex.requestURI.path.substringAfterLast('/')
                recorded += id
                if (id in dropped) {
                    pending -= id
                    ex.close()
                    return@createContext
                }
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

    private fun send(queue: DecisionQueue, id: String, expires: Long = 2000, device: String = "phone") {
        val sign = SignInfo("merion-approval-v1", "c", 2000, "s", listOf("p256"))
        queue.send(host, "tok", device, id, Decision.APPROVED, "sig-$id",
            ApprovalPayload.text(id, Decision.APPROVED, "send", null, sign), expires)
    }

    private fun sendUnconfirmed(queue: DecisionQueue, id: String, status: Int = 503) {
        answers[id] = status
        assertFailsWith<MerionHttpException> { send(queue, id) }
        answers.remove(id)
    }

    @Test
    fun `a queued decision survives a restart and is sent once`() {
        sendUnconfirmed(newQueue(), "a1")
        val restarted = newQueue()
        assertEquals(Decision.APPROVED, restarted.queued(host, "phone", "a1"))
        assertEquals(RetryResult(1, 0, 0), restarted.retry(host, "tok", "phone"))
        assertTrue(rows().isEmpty())
    }

    @Test
    fun `a lost response is not sent again and the row goes at expiry`() {
        dropped += "a1"
        assertFailsWith<IOException> { send(newQueue(), "a1") }
        val after = recorded.size
        assertEquals(RetryResult(0, 0, 0), newQueue().retry(host, "tok", "phone"))
        assertEquals(after, recorded.size)
        // The server has it, but the app cannot tell and still shows it as queued.
        assertEquals(Decision.APPROVED, newQueue().queued(host, "phone", "a1"))
        clock = 2000
        assertNull(newQueue().queued(host, "phone", "a1"))
        newQueue().retry(host, "tok", "phone")
        assertTrue(rows().isEmpty())
    }

    @Test
    fun `an expired signature is neither stored nor sent`() {
        assertFailsWith<IllegalArgumentException> { send(newQueue(), "a1", expires = 1000) }
        assertTrue(rows().isEmpty())
        assertTrue(recorded.isEmpty())
    }

    @Test
    fun `a blank device id stores and sends nothing`() {
        assertFailsWith<IllegalArgumentException> { send(newQueue(), "a1", device = " ") }
        assertTrue(rows().isEmpty())
        assertTrue(recorded.isEmpty())
    }

    @Test
    fun `answers that may pass later keep the row`() {
        val queue = newQueue()
        for (status in listOf(401, 429, 500)) {
            sendUnconfirmed(queue, "a1", status)
            assertEquals(setOf("a1"), rows().keys, "after $status")
        }
    }

    @Test
    fun `the queue holds 64 rows and still lets a held one be replaced`() {
        val queue = newQueue()
        repeat(64) { sendUnconfirmed(queue, "r$it") }
        assertFailsWith<IllegalArgumentException> { send(queue, "one-more") }
        sendUnconfirmed(queue, "r0")
        assertEquals(64, rows().size)
    }

    @Test
    fun `a connection failure on one row does not hold back the others`() {
        val queue = newQueue()
        sendUnconfirmed(queue, "a1")
        sendUnconfirmed(queue, "a2")
        // Break whichever row the store yields first, so that the other one comes after it.
        val first = rows().keys.first()
        val second = (rows().keys - first).single()
        dropped += first
        recorded.clear()
        runCatching { queue.retry(host, "tok", "phone") }
        assertTrue(second in recorded, "$second was never sent after $first failed; posted $recorded")
    }
}
