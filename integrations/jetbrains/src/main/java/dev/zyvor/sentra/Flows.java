// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.regex.Pattern;

/** The editor flows, independent of IDE widgets. They match the VS Code extension. */
public final class Flows {
    /** Dialogs. A null or negative answer means the developer cancelled. */
    public interface Ui {
        String input(String prompt, String initial);
        String secret(String prompt);
        int choose(String title, List<String> choices);
        /** Shows plain text and returns the pressed button, or null. */
        String confirm(String title, String detail, String... buttons);
        void info(String message);
        Path chooseDirectory();
    }

    @FunctionalInterface
    public interface Runner {
        JsonElement run(String target, JsonObject request);
    }

    private static final Set<String> TERMINAL = Set.of("completed", "failed", "expired", "cancelled");
    private static final Pattern CHECKPOINT = Pattern.compile("[A-Za-z][A-Za-z0-9_-]{0,47}");
    private static final int MAX_PREVIEW = 3000;
    static final int WATCH_READS = 60;

    private final Ui ui;
    private final Runner runner;
    private final BooleanSupplier trusted;

    public Flows(Ui ui, Runner runner, BooleanSupplier trusted) {
        this.ui = ui;
        this.runner = runner;
        this.trusted = trusted;
    }

    private JsonElement run(String target, JsonObject request) {
        if (!trusted.getAsBoolean()) throw new SentraException("Sentra requires a trusted project.");
        return runner.run(target, request);
    }

    /** Asks for the runtime URL and token. Neither is stored. */
    private Function<JsonObject, JsonElement> runtime() {
        String url = ui.input("Runtime URL (HTTPS or loopback)", "http://127.0.0.1:9096");
        if (empty(url)) return null;
        String token = ui.secret("Bearer token for this command (empty for local)");
        if (token == null) return null;
        return action -> {
            JsonObject request = Json.object("url", url, "token", token);
            request.add("action", action);
            return run("--runtime", request);
        };
    }

    private static boolean empty(String value) {
        return value == null || value.isEmpty();
    }

    private static String text(JsonObject row, String key) {
        JsonElement value = row.get(key);
        return value == null || value.isJsonNull() ? null : value.getAsString();
    }

    public void launch() {
        Function<JsonObject, JsonElement> call = runtime();
        if (call == null) return;
        String agent = ui.input("Deployed agent name", "");
        if (empty(agent)) return;
        String pin = ui.input("Full SHA-256 deployment digest", "");
        if (empty(pin)) return;
        String input = ui.input("Task text sent to this agent", "");
        if (empty(input)) return;
        String requestId = UUID.randomUUID().toString();
        JsonObject shown = Json.object("agent", agent, "pin", pin, "request_id", requestId, "input", input);
        if (!"Launch".equals(ui.confirm("Start a verified session?", Json.PRETTY.toJson(shown), "Launch"))) return;
        JsonObject action = Json.object("op", "launch");
        action.add("request", Json.object("agent", agent, "expected_digest_sha256", pin,
                "input", input, "request_id", requestId));
        JsonObject reply = call.apply(action).getAsJsonObject();
        String session = text(reply, "session_id");
        ui.info("Sentra " + text(reply, "state") + " · " + (session != null ? session : requestId));
    }

    /** A session being watched. Run it off the UI thread. */
    public static final class Watch {
        private final Function<JsonObject, JsonElement> call;
        public final String session;

        private Watch(String session, Function<JsonObject, JsonElement> call) {
            this.session = session;
            this.call = call;
        }

        /** Returns the terminal status, or null if watching stopped first. The agent keeps running. */
        public String poll(Consumer<String> progress, BooleanSupplier cancelled, Runnable pause) {
            for (int i = 0; i < WATCH_READS && !cancelled.getAsBoolean(); i++) {
                JsonObject row = call.apply(Json.object("op", "status", "session", session)).getAsJsonObject();
                String status = text(row, "status");
                progress.accept(status + " · event " + text(row, "sequence"));
                if (status != null && TERMINAL.contains(status)) return status;
                pause.run();
            }
            return null;
        }
    }

    public Watch watch() {
        String session = ui.input("Session UUID", "");
        if (empty(session)) return null;
        Function<JsonObject, JsonElement> call = runtime();
        return call == null ? null : new Watch(session, call);
    }

    public void review() {
        String session = ui.input("Session UUID", "");
        if (empty(session)) return;
        Function<JsonObject, JsonElement> call = runtime();
        if (call == null) return;
        JsonArray rows = call.apply(Json.object("op", "pending", "session", session)).getAsJsonArray();
        if (rows.isEmpty()) {
            ui.info("No pending approvals.");
            return;
        }
        List<String> ids = new ArrayList<>();
        for (JsonElement row : rows) ids.add(text(row.getAsJsonObject(), "id"));
        int selected = ui.choose("Pending approvals", ids);
        if (selected < 0) return;
        JsonObject row = rows.get(selected).getAsJsonObject();
        String detail = printable(Json.PRETTY.toJson(row));
        if (detail.length() > MAX_PREVIEW)
            throw new SentraException("Large preview. Review this decision in the runtime console.");
        String choice = ui.confirm("Review the complete action before deciding.", detail, "Approve Once", "Deny");
        if (!"Approve Once".equals(choice) && !"Deny".equals(choice)) return;
        JsonObject result = call.apply(Json.object("op", "decide", "session", session, "review", text(row, "review"),
                "decision", choice.equals("Approve Once") ? "approved" : "denied")).getAsJsonObject();
        if (result.has("apply_error") && result.get("apply_error").getAsBoolean())
            throw new SentraException("Decision recorded but application failed. Inspect the runtime.");
        ui.info("Sentra decision recorded: " + text(result, "decision"));
    }

    /** Escapes everything but printable ASCII so hidden or look-alike characters stay visible. */
    static String printable(String value) {
        StringBuilder result = new StringBuilder(value.length());
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '\n' || (c >= 0x20 && c <= 0x7e)) result.append(c);
            else result.append(String.format("\\u%04x", (int) c));
        }
        return result.toString();
    }

    public GuestDocument open() {
        Path folder = ui.chooseDirectory();
        if (folder == null) return null;
        String directory = folder.toString();
        Function<JsonObject, JsonObject> call = request -> run(directory, request).getAsJsonObject();
        String name = "";
        while (true) {
            JsonArray entries = run(directory, Json.object("op", "list", "name", name)).getAsJsonArray();
            List<String> labels = new ArrayList<>();
            List<String> names = new ArrayList<>();
            List<Boolean> files = new ArrayList<>();
            if (!name.isEmpty()) {
                labels.add("..");
                names.add(name.substring(0, Math.max(0, name.lastIndexOf('/'))));
                files.add(false);
            }
            for (JsonElement entry : entries) {
                JsonArray pair = entry.getAsJsonArray();
                String leaf = pair.get(0).getAsString();
                boolean file = pair.get(1).getAsString().equals("file");
                labels.add(file ? leaf : leaf + "/");
                names.add(name.isEmpty() ? leaf : name + "/" + leaf);
                files.add(file);
            }
            if (labels.isEmpty()) {
                ui.info("No visible files in the guest workspace.");
                return null;
            }
            int selected = ui.choose("Guest workspace /" + name, labels);
            if (selected < 0) return null;
            name = names.get(selected);
            if (files.get(selected)) break;
        }
        return read(call, directory, name);
    }

    private static GuestDocument read(Function<JsonObject, JsonObject> call, String directory, String name) {
        return new GuestDocument(call, directory, name, call.apply(Json.object("op", "read", "name", name)));
    }

    public boolean save(GuestDocument document, String editorText) {
        if (!trusted.getAsBoolean()) throw new SentraException("Sentra requires a trusted project.");
        return document.save(editorText, () -> "Save to Guest".equals(ui.confirm(
                "Replace " + document.name() + " in the guest?", document.directory(), "Save to Guest")));
    }

    /** A fresh snapshot to compare against. The revision used to save does not change. */
    public GuestDocument snapshot(GuestDocument document) {
        return read(document.call(), document.directory(), document.name());
    }

    public void checkpoint(GuestDocument document) {
        String name = ui.input("Checkpoint name", "");
        if (empty(name)) return;
        if (!CHECKPOINT.matcher(name).matches())
            throw new SentraException("Use a letter followed by up to 47 letters, digits, _ or -.");
        if (!"Checkpoint".equals(ui.confirm(
                "Capture guest RAM and disk, including secrets? Unsaved editor changes are excluded.",
                document.directory(), "Checkpoint"))) return;
        // The bridge answers a checkpoint with a bare boolean.
        run(document.directory(), Json.object("op", "checkpoint", "name", name));
        ui.info("Created checkpoint " + name);
    }
}
