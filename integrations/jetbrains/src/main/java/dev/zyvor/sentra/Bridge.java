// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.google.gson.JsonParser;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * Runs one operation in an isolated Python process, using the same bridge.py as the VS Code extension.
 * The request, including any bearer token, only travels on standard input.
 */
public final class Bridge {
    static final String FAILED = "Sentra operation failed. Check the SDK, guest agent and file. "
            + "Verify uncertain writes before retrying.";
    private static final int MAX_OUTPUT = 1024 * 1024;

    private Bridge() {}

    public static JsonElement invoke(String python, String target, JsonObject request) {
        return invoke(python, target, request, 45);
    }

    static JsonElement invoke(String python, String target, JsonObject request, int timeoutSeconds) {
        if (!python.equals("python3") && !Path.of(python).isAbsolute())
            throw new SentraException("Choose an absolute Python path.");
        Path directory = null;
        Path script = null;
        Process child = null;
        try {
            // A private directory holding only the bridge, since Python may import from beside a script.
            directory = Files.createTempDirectory("sentra-bridge");
            script = directory.resolve("bridge.py");
            try (InputStream source = Bridge.class.getResourceAsStream("/bridge/bridge.py")) {
                if (source == null) throw new SentraException("The Sentra bridge is missing from this plugin.");
                Files.copy(source, script);
            }
            child = new ProcessBuilder(python, "-I", "-B", script.toString(), target)
                    .directory(directory.toFile())
                    .redirectError(ProcessBuilder.Redirect.DISCARD)
                    .start();
            Process running = child;
            byte[] input = Json.COMPACT.toJson(request).getBytes(StandardCharsets.UTF_8);
            start(() -> {
                try (OutputStream stdin = running.getOutputStream()) {
                    stdin.write(input);
                } catch (IOException ignored) {
                    // A process that stops reading reports failure through its exit status.
                }
            });
            CompletableFuture<byte[]> output = new CompletableFuture<>();
            start(() -> {
                try {
                    byte[] data = running.getInputStream().readNBytes(MAX_OUTPUT + 1);
                    if (data.length > MAX_OUTPUT) running.destroyForcibly();
                    output.complete(data);
                } catch (IOException error) {
                    output.completeExceptionally(error);
                }
            });
            if (!child.waitFor(timeoutSeconds, TimeUnit.SECONDS) || child.exitValue() != 0)
                throw new SentraException(FAILED);
            byte[] data = output.get(5, TimeUnit.SECONDS);
            if (data.length > MAX_OUTPUT) throw new SentraException(FAILED);
            try {
                return JsonParser.parseString(new String(data, StandardCharsets.UTF_8));
            } catch (JsonParseException invalid) {
                throw new SentraException("Invalid response from Sentra.");
            }
        } catch (IOException | UncheckedIOException | ExecutionException | TimeoutException error) {
            throw new SentraException(FAILED);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new SentraException(FAILED);
        } finally {
            if (child != null && child.isAlive()) child.destroyForcibly();
            delete(script);
            delete(directory);
        }
    }

    private static void start(Runnable work) {
        Thread thread = new Thread(work, "sentra-bridge");
        thread.setDaemon(true);
        thread.start();
    }

    private static void delete(Path path) {
        if (path == null) return;
        try {
            Files.deleteIfExists(path);
        } catch (IOException ignored) {
            // The directory is private to this user and holds no request data.
        }
    }
}
