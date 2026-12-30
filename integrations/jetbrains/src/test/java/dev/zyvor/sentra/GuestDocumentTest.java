// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Function;
import org.junit.Test;

public class GuestDocumentTest {
    private static String pin(String text) {
        return GuestDocument.revisionOf(text.getBytes(StandardCharsets.UTF_8));
    }

    private static GuestDocument open(String text, Function<JsonObject, JsonObject> call) {
        return new GuestDocument(call, "/tmp/vm", "file", Json.object("text", text, "revision", pin(text)));
    }

    @Test public void cancelConflictAndBadReceiptLeaveTheRevisionIntact() {
        List<String> revisions = new ArrayList<>();
        GuestDocument document = open("a", request -> {
            revisions.add(request.get("revision").getAsString());
            return JsonParser.parseString(revisions.size() == 1 ? "{\"conflict\":true}" : "{\"revision\":\"bad\"}")
                    .getAsJsonObject();
        });
        assertThrows(SentraException.class, () -> document.save("b", () -> false));
        for (String invalid : new String[] {"A".repeat(65537), "\ud800", "\0"})
            assertThrows(SentraException.class, () -> document.save(invalid, () -> {
                throw new AssertionError("must not confirm");
            }));
        assertEquals(0, revisions.size());
        assertThrows(SentraException.class, () -> document.save("b", () -> true));
        assertThrows(SentraException.class, () -> document.save("b", () -> true));
        assertEquals(List.of(pin("a"), pin("a")), revisions);
        assertEquals("a", document.editorText());
    }

    @Test public void overlappingSavesCannotProceed() {
        GuestDocument[] document = new GuestDocument[1];
        document[0] = open("a", request -> {
            assertThrows(SentraException.class, () -> document[0].save("c", () -> true));
            return Json.object("revision", pin(request.get("text").getAsString()));
        });
        document[0].save("b", () -> true);
        assertEquals("b", document[0].editorText());
    }

    @Test public void crlfIsKeptAndMixedEndingsAreRefused() {
        List<String> sent = new ArrayList<>();
        GuestDocument document = open("a\r\nb\r\n", request -> {
            sent.add(request.get("text").getAsString());
            return Json.object("revision", pin(request.get("text").getAsString()));
        });
        assertEquals("a\nb\n", document.editorText());
        document.save("a\nc\n", () -> true);
        assertEquals(List.of("a\r\nc\r\n"), sent);
        assertThrows(SentraException.class, () -> open("a\r\nb\n", request -> null));
        assertThrows(SentraException.class, () -> open("a\rb", request -> null));
    }

    @Test public void corruptReadIsRefused() {
        assertThrows(SentraException.class, () -> new GuestDocument(request -> null, "/tmp/vm", "file",
                Json.object("text", "a", "revision", pin("b"))));
    }
}
