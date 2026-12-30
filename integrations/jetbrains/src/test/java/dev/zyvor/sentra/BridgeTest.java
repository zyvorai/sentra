// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assume.assumeFalse;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/** The launch, watch and approve loop through the real bridge and SDK against a stub runtime. */
public class BridgeTest {
    private static final String SESSION = "00000000-0000-0000-0000-000000000001";
    private static final String APPROVAL = "00000000-0000-0000-0000-000000000002";

    private final List<String> writes = new ArrayList<>();
    private final List<String> authorizations = new ArrayList<>();
    private String status = "running";
    private HttpServer server;

    @Before public void start() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            authorizations.add(exchange.getRequestHeaders().getFirst("Authorization"));
            String path = exchange.getRequestURI().getPath();
            String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            String pending = "{\"id\":\"" + APPROVAL + "\",\"session_id\":\"" + SESSION
                    + "\",\"status\":\"pending\",\"prompt\":\"send report\"}";
            String reply = "{}";
            if (exchange.getRequestMethod().equals("POST")) {
                writes.add(path);
                if (path.equals("/v1/sessions/verified")) {
                    JsonObject row = JsonParser.parseString(body).getAsJsonObject().getAsJsonObject("request");
                    if (row == null) row = JsonParser.parseString(body).getAsJsonObject();
                    row.addProperty("id", SESSION);
                    row.addProperty("agent_version", "a".repeat(12));
                    reply = row.toString();
                } else {
                    reply = pending.replace("\"pending\"", "\"approved\"");
                    status = "completed";
                }
            } else if (path.equals("/v1/sessions")) {
                reply = "{\"items\":[]}";
            } else if (path.equals("/v1/approvals")) {
                reply = "{\"items\":[" + pending + "]}";
            } else if (path.equals("/v1/sessions/" + SESSION)) {
                reply = "{\"id\":\"" + SESSION + "\",\"agent\":\"ops\",\"status\":\"" + status
                        + "\",\"last_event_seq\":1,\"updated_at\":\"now\"}";
            }
            byte[] data = reply.getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, data.length);
            exchange.getResponseBody().write(data);
            exchange.close();
        });
        server.start();
    }

    @After public void stop() {
        server.stop(0);
    }

    @Test public void launchWatchAndApprove() {
        String python = System.getProperty("sentra.python", "");
        assumeFalse("SENTRA_TEST_PYTHON is not set", python.isEmpty());
        FakeUi ui = new FakeUi();
        ui.token = "demo";
        Flows flows = new Flows(ui, (target, request) -> Bridge.invoke(python, target, request), () -> true);
        String url = "http://127.0.0.1:" + server.getAddress().getPort();

        ui.answers(url, "ops", "a".repeat(64), "hello");
        ui.button = "Launch";
        flows.launch();
        assertEquals("Sentra accepted · " + SESSION, ui.infos.get(0));

        ui.answers(SESSION, url);
        ui.button = "Approve Once";
        flows.review();
        assertEquals("Sentra decision recorded: approved", ui.infos.get(1));

        ui.answers(SESSION, url);
        assertEquals("completed", flows.watch().poll(line -> {}, () -> false, () -> {}));
        assertEquals(List.of("/v1/sessions/verified", "/v1/approvals/" + APPROVAL), writes);
        assertEquals(List.of("Bearer demo"), authorizations.stream().distinct().toList());
    }

    @Test public void failuresAreSanitized() {
        assertThrows(SentraException.class, () -> Bridge.invoke("./relative", "/", new JsonObject()));
        SentraException missing = assertThrows(SentraException.class,
                () -> Bridge.invoke("/nonexistent/sentra-python", "/", new JsonObject()));
        assertEquals(Bridge.FAILED, missing.getMessage());
    }
}
