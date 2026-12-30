// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra;

/** A failure whose message is safe to show to the developer. */
public final class SentraException extends RuntimeException {
    public SentraException(String message) {
        super(message);
    }
}
