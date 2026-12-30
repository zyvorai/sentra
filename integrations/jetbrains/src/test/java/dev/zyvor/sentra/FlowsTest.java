// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

public class FlowsTest {
    private final FakeUi ui = new FakeUi();
    private final List<JsonObject> requests = new ArrayList<>();
    private final List<String> targets = new ArrayList<>();
    private boolean trusted = true;

    private static String version(String text) {
        JsonObject row = Json.object("text", text,
                "revision", GuestDocument.revisionOf(text.getBytes(StandardCharsets.UTF_8)));
        return row.toString();
    }

    private Flows flows(java.util.function.Function<JsonObject, String> reply) {
        return new Flows(ui, (target, request) -> {
            targets.add(target);
            requests.add(request);
            return JsonParser.parseString(reply.apply(request));
        }, () -> trusted);
    }

    private JsonObject last() {
        return requests.get(requests.size() - 1);
    }

    @Test public void approvalNeedsConfirmationAndUsesTheSelectedDigest() {
        Flows flows = flows(request -> request.getAsJsonObject("action").get("op").getAsString().equals("pending")
                ? "[{\"id\":\"one\",\"review\":\"pin\",\"record\":{\"prompt\":\"send\",\"note\":null}}]"
                : "{\"decision\":\"approved\",\"apply_error\":false}");
        ui.answers("sid", "https://runtime.example");
        ui.token = "secret";
        flows.review();
        assertEquals(1, requests.size());
        assertTrue(ui.details.get(0).contains("\"note\": null"));

        ui.answers("sid", "https://runtime.example");
        ui.button = "Approve Once";
        flows.review();
        assertEquals("--runtime", targets.get(2));
        assertEquals("secret", last().get("token").getAsString());
        assertEquals(Json.object("op", "decide", "session", "sid", "review", "pin", "decision", "approved"),
                last().getAsJsonObject("action"));

        ui.answers("sid", "https://runtime.example");
        ui.button = "Deny";
        flows.review();
        assertEquals("denied", last().getAsJsonObject("action").get("decision").getAsString());
    }

    @Test public void largeAndHiddenContentIsNotApprovedBlind() {
        Flows flows = flows(request -> "[{\"id\":\"one\",\"review\":\"p\",\"record\":\"" + "a".repeat(3000) + "\"}]");
        ui.answers("sid", "http://127.0.0.1:1");
        ui.button = "Approve Once";
        assertThrows(SentraException.class, flows::review);
        assertEquals(1, requests.size());
        assertEquals("a\\u202eb\\u0007\n", Flows.printable("a\u202eb\u0007\n"));
    }

    @Test public void launchSendsAPinnedRequestOnlyAfterConfirmation() {
        Flows flows = flows(request -> "{\"state\":\"accepted\",\"session_id\":\"s1\"}");
        ui.answers("http://127.0.0.1:1", "ops", "f".repeat(64), "hello");
        flows.launch();
        assertTrue(requests.isEmpty());

        ui.answers("http://127.0.0.1:1", "ops", "f".repeat(64), "hello");
        ui.button = "Launch";
        flows.launch();
        JsonObject sent = last().getAsJsonObject("action").getAsJsonObject("request");
        assertEquals("f".repeat(64), sent.get("expected_digest_sha256").getAsString());
        assertTrue(ui.details.get(1).contains(sent.get("request_id").getAsString()));
        assertEquals("Sentra accepted · s1", ui.infos.get(0));
    }

    @Test public void cancelledPromptsSendNothing() {
        Flows flows = flows(request -> "{}");
        flows.launch();
        flows.review();
        assertNull(flows.watch());
        assertNull(flows.open());
        ui.token = null;
        ui.answers("sid", "http://127.0.0.1:1");
        flows.review();
        assertTrue(requests.isEmpty());
    }

    @Test public void watchStopsOnTerminalStatusCancellationOrLimit() {
        Flows flows = flows(request -> "{\"status\":\"" + (requests.size() < 3 ? "running" : "completed")
                + "\",\"sequence\":" + requests.size() + "}");
        ui.answers("sid", "http://127.0.0.1:1");
        List<String> progress = new ArrayList<>();
        assertEquals("completed", flows.watch().poll(progress::add, () -> false, () -> {}));
        assertEquals(List.of("running · event 1", "running · event 2", "completed · event 3"), progress);

        ui.answers("sid", "http://127.0.0.1:1");
        assertNull(flows.watch().poll(progress::add, () -> true, () -> {}));
        assertEquals(3, requests.size());

        Flows running = flows(request -> "{\"status\":\"running\",\"sequence\":1}");
        ui.answers("sid", "http://127.0.0.1:1");
        requests.clear();
        assertNull(running.watch().poll(progress::add, () -> false, () -> {}));
        assertEquals(Flows.WATCH_READS, requests.size());
    }

    @Test public void untrustedProjectNeverReachesTheBridge() {
        Flows flows = flows(request -> "[]");
        trusted = false;
        ui.answers("sid", "http://127.0.0.1:1");
        assertThrows(SentraException.class, flows::review);
        assertTrue(requests.isEmpty());
    }

    @Test public void openSaveCompareAndCheckpoint() {
        Flows flows = flows(request -> switch (request.get("op").getAsString()) {
            case "list" -> request.get("name").getAsString().isEmpty()
                    ? "[[\"src\",\"dir\"]]" : "[[\"file\",\"file\"]]";
            case "read" -> version("original");
            case "save" -> version(request.get("text").getAsString());
            default -> "true";
        });
        ui.directory = Path.of("/tmp/vm");
        GuestDocument document = flows.open();
        assertEquals("src/file", document.name());
        assertEquals("original", document.editorText());

        assertThrows(SentraException.class, () -> flows.save(document, "new"));
        ui.button = "Save to Guest";
        assertTrue(flows.save(document, "new"));
        assertFalse(flows.save(document, "new"));

        assertEquals("original", flows.snapshot(document).editorText());
        assertTrue(flows.save(document, "newer"));
        assertEquals(GuestDocument.revisionOf("new".getBytes(StandardCharsets.UTF_8)),
                last().get("revision").getAsString());

        ui.button = "Checkpoint";
        ui.answers("before");
        flows.checkpoint(document);
        assertEquals(Json.object("op", "checkpoint", "name", "before"), last());
        ui.answers("1bad");
        assertThrows(SentraException.class, () -> flows.checkpoint(document));
        assertTrue(targets.stream().allMatch(Path.of("/tmp/vm").toString()::equals));
    }
}
