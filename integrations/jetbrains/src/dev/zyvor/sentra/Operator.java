// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra;

import com.intellij.openapi.actionSystem.AnAction;
import com.intellij.openapi.actionSystem.AnActionEvent;
import com.intellij.openapi.application.ApplicationManager;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import javax.swing.*;

public final class Operator extends AnAction {
    @Override public void actionPerformed(AnActionEvent event) {
        String binary = System.getenv("SENTRA_OPERATOR");
        String url = System.getenv("SENTRA_URL");
        if (binary == null || !Path.of(binary).isAbsolute() || url == null) {
            message("Set SENTRA_OPERATOR to an absolute executable and SENTRA_URL before starting the IDE.");
            return;
        }
        String[] actions = {"Launch", "Status", "Pending approvals", "Approve once", "Deny"};
        int selected = JOptionPane.showOptionDialog(null, "Choose an operation", "Sentra",
                JOptionPane.DEFAULT_OPTION, JOptionPane.PLAIN_MESSAGE, null, actions, actions[1]);
        if (selected < 0) return;
        List<String> args = new ArrayList<>();
        args.add(binary);
        if (selected == 0) {
            JFileChooser chooser = new JFileChooser();
            if (chooser.showOpenDialog(null) != JFileChooser.APPROVE_OPTION) return;
            String file = chooser.getSelectedFile().getAbsolutePath();
            if (!confirm("Launch the verified request from this trusted file?\n" + file + "\n" + url)) return;
            args.addAll(List.of("launch", file));
        } else {
            String id = JOptionPane.showInputDialog("Session UUID");
            if (id == null) return;
            try { id = UUID.fromString(id.trim()).toString(); }
            catch (IllegalArgumentException invalid) { message("Invalid session ID"); return; }
            if (selected < 3) {
                args.addAll(List.of(selected == 1 ? "status" : "pending", id));
            } else {
                String digest = JOptionPane.showInputDialog("Paste the review digest from Pending approvals");
                if (digest == null || !digest.matches("[0-9a-f]{64}")) return;
                if (!confirm(actions[selected] + " for " + id + "?\n" + digest + "\n" + url)) return;
                args.addAll(List.of("decide", id, "--review", digest, "--decision",
                        selected == 3 ? "approved" : "denied"));
            }
        }
        ApplicationManager.getApplication().executeOnPooledThread(() -> {
            String output = execute(args);
            ApplicationManager.getApplication().invokeLater(() -> message(output));
        });
    }

    private static String execute(List<String> args) {
        Process child = null;
        try {
            child = new ProcessBuilder(args).redirectError(ProcessBuilder.Redirect.DISCARD).start();
            child.getOutputStream().close();
            Process running = child;
            var alarm = java.util.concurrent.CompletableFuture.delayedExecutor(60, TimeUnit.SECONDS);
            alarm.execute(() -> { if (running.isAlive()) running.destroyForcibly(); });
            byte[] data = child.getInputStream().readNBytes(1048577);
            if (data.length <= 1048576 && child.waitFor(60, TimeUnit.SECONDS) && child.exitValue() == 0)
                return new String(data, StandardCharsets.UTF_8);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        } catch (IOException unavailable) {
            return "Unable to run Sentra Operator. Inspect the runtime before retrying.";
        } finally {
            if (child != null && child.isAlive()) child.destroyForcibly();
        }
        return "Operation unconfirmed or response too large. Inspect the runtime before retrying.";
    }

    private static boolean confirm(String text) {
        JTextArea area = new JTextArea(text);
        area.setEditable(false);
        return JOptionPane.showConfirmDialog(null, area,
                "Sentra", JOptionPane.OK_CANCEL_OPTION) == JOptionPane.OK_OPTION;
    }

    private static void message(String text) {
        JTextArea area = new JTextArea(text, 22, 85);
        area.setEditable(false);
        area.setCaretPosition(0);
        JOptionPane.showMessageDialog(null, new JScrollPane(area), "Sentra", JOptionPane.PLAIN_MESSAGE);
    }
}
