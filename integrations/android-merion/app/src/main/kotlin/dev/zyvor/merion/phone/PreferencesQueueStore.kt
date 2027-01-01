// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

package dev.zyvor.merion.phone

import android.content.SharedPreferences
import dev.zyvor.merion.kit.QueueStore

/** The decision queue in private app preferences, excluded from backup. */
class PreferencesQueueStore(private val storage: SharedPreferences) : QueueStore {
    override fun all(): Map<String, String> = storage.all.mapValues { it.value as String }
    override fun put(id: String, row: String): Boolean = storage.edit().putString(id, row).commit()
    override fun remove(id: String): Boolean = storage.edit().remove(id).commit()
}
