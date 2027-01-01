// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

package dev.zyvor.merion.kit

import org.json.JSONObject
import java.io.IOException
import java.security.MessageDigest

/** Durable rows keyed by approval id. Writes return false when they were not saved. */
interface QueueStore {
    fun all(): Map<String, String>
    fun put(id: String, row: String): Boolean
    fun remove(id: String): Boolean
}

data class RetryResult(val sent: Int, val refused: Int, val failed: Int)

/**
 * Signed decisions whose delivery is not confirmed. A row holds a signature and hashes, never a
 * bearer token or the action body. The server accepts one decision per approval.
 */
class DecisionQueue(
    private val storage: QueueStore,
    private val now: () -> Long = { System.currentTimeMillis() / 1000 },
) {
    private fun digest(value: String) = MessageDigest.getInstance("SHA-256")
        .digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

    private fun scope(host: String, device: String) = digest(host.length.toString() + ":" + host + device)

    private fun expired(row: JSONObject) = row.getLong("expires") <= now()

    private fun prune() {
        for ((id, value) in storage.all()) {
            if (expired(JSONObject(value))) check(storage.remove(id))
        }
    }

    /** The unconfirmed decision held for this approval, if any. Does not wait for a delivery. */
    fun queued(host: String, device: String, id: String): Decision? {
        val row = JSONObject(storage.all()[id] ?: return null)
        if (row.getString("scope") != scope(host, device) || expired(row)) return null
        return Decision.valueOf(row.getString("decision"))
    }

    /**
     * Save and deliver a decision the person has just signed. It replaces an unconfirmed one for
     * the same approval, so that a later retry never sends a choice they have since changed.
     */
    @Synchronized
    fun send(host: String, token: String, device: String, id: String, decision: Decision,
             signature: String, payload: String, expires: Long) {
        val client = MerionClient(host, token)
        prune()
        require(device.isNotBlank()) { "Enter the device id before signing." }
        val rows = storage.all()
        require(rows.size < 64 || id in rows) { "Too many unconfirmed decisions. Retry them first." }
        val row = JSONObject().put("scope", scope(host, device))
            .put("expires", expires).put("payload", digest(payload))
            .put("signature", signature).put("decision", decision.name)
        require(!expired(row)) { "Signing window expired." }
        check(storage.put(id, row.toString()))
        deliver(client, id, decision, device, signature)
    }

    /** Resend the rows that still match what the server is asking. */
    @Synchronized
    fun retry(host: String, token: String, device: String): RetryResult {
        prune()
        val client = MerionClient(host, token)
        val pending = client.inbox().pending.associateBy { it.id }
        var sent = 0
        var refused = 0
        var failed = 0
        for ((id, value) in storage.all()) {
            val row = JSONObject(value)
            if (row.getString("scope") != scope(host, device)) continue
            val approval = pending[id] ?: continue
            val decision = Decision.valueOf(row.getString("decision"))
            if (approval.sign == null || expired(row) || approval.status != "pending") continue
            if (digest(ApprovalPayload.text(approval, decision)) != row.getString("payload")) continue
            try {
                deliver(client, id, decision, device, row.getString("signature"))
                sent++
            } catch (e: MerionHttpException) {
                // One row the server will not take must not hold back the others.
                if (isRefusal(e)) refused++ else failed++
            } catch (e: IOException) {
                failed++
            }
        }
        return RetryResult(sent, refused, failed)
    }

    private fun deliver(client: MerionClient, id: String, decision: Decision, device: String, signature: String) {
        try {
            client.decide(id, decision, device, signature)
        } catch (e: MerionHttpException) {
            // Sending the same request again cannot succeed, so the person has to review and sign anew.
            if (isRefusal(e)) check(storage.remove(id))
            throw e
        }
        check(storage.remove(id))
    }

    companion object {
        /** Answers that reject this request for good. A 401, a rate limit or a server error may pass later. */
        fun isRefusal(e: MerionHttpException) = e.status in setOf(400, 403, 404, 409)
    }
}
