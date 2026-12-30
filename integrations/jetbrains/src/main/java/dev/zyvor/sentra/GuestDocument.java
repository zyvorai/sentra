// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra;

import com.google.gson.JsonObject;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.function.BooleanSupplier;
import java.util.function.Function;

/** One selected guest file and the revision a save must still match. */
public final class GuestDocument {
    private static final int LIMIT = 65536;

    private final Function<JsonObject, JsonObject> call;
    private final String name;
    private final String directory;
    private final boolean crlf;
    private byte[] bytes;
    private String revision;
    private boolean busy;

    GuestDocument(Function<JsonObject, JsonObject> call, String directory, String name, JsonObject initial) {
        this.call = call;
        this.directory = directory;
        this.name = name;
        String text = initial.get("text").getAsString();
        update(text.getBytes(StandardCharsets.UTF_8), initial.get("revision").getAsString());
        // IDE editors hold LF only. Uniform CRLF is converted back on save, anything else is refused.
        String rest = text.replace("\r\n", "");
        crlf = !rest.equals(text) && rest.indexOf('\n') < 0;
        if (rest.indexOf('\r') >= 0 || (!crlf && !rest.equals(text)))
            throw new SentraException("Mixed or CR-only line endings cannot be edited safely in this IDE.");
    }

    public String name() {
        return name;
    }

    public String directory() {
        return directory;
    }

    public String editorText() {
        String text = new String(bytes, StandardCharsets.UTF_8);
        return crlf ? text.replace("\r\n", "\n") : text;
    }

    Function<JsonObject, JsonObject> call() {
        return call;
    }

    static String revisionOf(byte[] data) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(data));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private void update(byte[] data, String pin) {
        boolean nul = false;
        for (byte b : data) nul |= b == 0;
        if (data.length > LIMIT || nul || !revisionOf(data).equals(pin))
            throw new SentraException("Invalid file receipt.");
        bytes = data.clone();
        revision = pin;
    }

    /** Returns false when the text already matches the last guest revision. */
    boolean save(String editorText, BooleanSupplier confirm) {
        if (busy) throw new SentraException("A save is already in progress.");
        String text = crlf ? editorText.replace("\n", "\r\n") : editorText;
        byte[] data;
        try {
            ByteBuffer encoded = StandardCharsets.UTF_8.newEncoder().encode(java.nio.CharBuffer.wrap(text));
            data = new byte[encoded.remaining()];
            encoded.get(data);
        } catch (CharacterCodingException invalid) {
            throw new SentraException("Select UTF-8 text up to 64 KiB.");
        }
        if (data.length > LIMIT || text.indexOf('\0') >= 0)
            throw new SentraException("Select UTF-8 text up to 64 KiB.");
        if (Arrays.equals(data, bytes)) return false;
        busy = true;
        try {
            if (!confirm.getAsBoolean()) throw new SentraException("Save cancelled.");
            JsonObject request = Json.object("op", "save", "name", name, "text", text, "revision", revision);
            JsonObject result = call.apply(request);
            if (result.has("conflict") && result.get("conflict").getAsBoolean())
                throw new SentraException("Guest file changed. Run Sentra: Compare with Current Guest File before reopening.");
            if (!result.has("revision")) throw new SentraException("Invalid file receipt.");
            update(data, result.get("revision").getAsString());
            return true;
        } finally {
            busy = false;
        }
    }
}
