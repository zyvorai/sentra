// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.merion.phone

import android.content.SharedPreferences
import dev.zyvor.merion.kit.ApprovalPayload
import dev.zyvor.merion.kit.Decision
import dev.zyvor.merion.kit.MerionClient
import org.json.JSONObject
import java.security.MessageDigest

/** Private app storage, excluded from backup. Never persist a bearer token or action body. */
class DecisionQueue(private val storage: SharedPreferences) {
    private fun digest(value: String) = MessageDigest.getInstance("SHA-256")
        .digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

    private fun expired(row: JSONObject) =
        row.getLong("expires") <= System.currentTimeMillis() / 1000

    private fun prune() {
        val editor = storage.edit()
        for ((id, value) in storage.all) {
            if (expired(JSONObject(value as String))) editor.remove(id)
        }
        check(editor.commit())
    }

    @Synchronized
    fun send(host: String, token: String, device: String, id: String, decision: Decision,
             signature: String, payload: String, expires: Long) {
        val client = MerionClient(host, token)
        prune()
        require(device.isNotBlank() && storage.all.size < 64 && !storage.contains(id)) {
            "Check pending signed decisions before signing again."
        }
        val row = JSONObject().put("scope", digest(host.length.toString() + ":" + host + device))
            .put("expires", expires).put("payload", digest(payload))
            .put("signature", signature).put("decision", decision.name)
        require(!expired(row)) { "Signing window expired." }
        check(storage.edit().putString(id, row.toString()).commit())
        client.decide(id, decision, device, signature)
        check(storage.edit().remove(id).commit())
    }

    @Synchronized
    fun retry(host: String, token: String, device: String): Int {
        prune()
        val client = MerionClient(host, token)
        val pending = client.inbox().pending.associateBy { it.id }
        var sent = 0
        for ((id, value) in storage.all) {
            val row = JSONObject(value as String)
            if (row.getString("scope") != digest(host.length.toString() + ":" + host + device)) continue
            val approval = pending[id] ?: continue
            val decision = Decision.valueOf(row.getString("decision"))
            if (approval.sign == null || expired(row) || approval.status != "pending") continue
            if (digest(ApprovalPayload.text(approval, decision)) != row.getString("payload")) continue
            client.decide(id, decision, device, row.getString("signature"))
            check(storage.edit().remove(id).commit())
            sent++
        }
        return sent
    }
}
