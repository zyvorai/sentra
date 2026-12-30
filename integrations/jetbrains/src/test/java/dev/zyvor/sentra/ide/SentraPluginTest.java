// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra.ide;

import com.intellij.openapi.actionSystem.ActionManager;
import com.intellij.openapi.actionSystem.AnActionEvent;
import com.intellij.openapi.actionSystem.CommonDataKeys;
import com.intellij.openapi.actionSystem.impl.SimpleDataContext;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.command.WriteCommandAction;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.testFramework.TestActionEvent;
import com.intellij.testFramework.fixtures.BasePlatformTestCase;
import dev.zyvor.sentra.Flows;
import dev.zyvor.sentra.GuestDocument;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.List;

/** Loads the plugin in a headless IDE. */
public class SentraPluginTest extends BasePlatformTestCase {
    private String listed = "file.txt";

    public void testActionsAreRegisteredAndGuestActionsNeedAGuestFile() throws Exception {
        for (String id : new String[] {"launch", "watch", "review", "open", "diff", "save", "checkpoint"})
            assertNotNull(id, ActionManager.getInstance().getAction("sentra." + id));
        VirtualFile plain = myFixture.configureByText("plain.txt", "text").getVirtualFile();
        assertTrue(enabled("sentra.launch", plain));
        assertFalse(enabled("sentra.save", plain));
        assertFalse(enabled("sentra.diff", plain));
        VirtualFile guest = GuestFiles.create(open("a\r\nb\r\n"));
        assertTrue(enabled("sentra.save", guest));
        assertTrue(enabled("sentra.diff", guest));
        assertTrue(enabled("sentra.checkpoint", guest));
    }

    public void testEditsStayInMemoryAndDiffAgainstTheSnapshot() throws Exception {
        GuestDocument document = open("a\r\nb\r\n");
        VirtualFile file = GuestFiles.create(document);
        assertFalse(file.isInLocalFileSystem());
        var editor = FileDocumentManager.getInstance().getDocument(file);
        WriteCommandAction.runWriteCommandAction(getProject(), () -> editor.setText("a\nchanged\n"));
        ApplicationManager.getApplication().runWriteAction(() -> FileDocumentManager.getInstance().saveAllDocuments());
        // An IDE save leaves the guest revision alone; only Save to Guest advances it.
        assertEquals("a\nb\n", document.editorText());
        assertEquals("a\nchanged\n", GuestFiles.editorText(file));
        var request = SentraActions.Compare.request(getProject(), document, file);
        assertEquals(2, request.getContents().size());
    }

    public void testAnyFileNameOpensAsText() throws Exception {
        for (String name : new String[] {"Makefile", "work", "picture.png"}) {
            listed = name;
            VirtualFile file = GuestFiles.create(open("text"));
            assertEquals(name, file.getName());
            assertEquals("text", GuestFiles.editorText(file));
        }
    }

    private boolean enabled(String id, VirtualFile file) {
        var action = ActionManager.getInstance().getAction(id);
        var context = SimpleDataContext.builder()
                .add(CommonDataKeys.PROJECT, getProject())
                .add(CommonDataKeys.VIRTUAL_FILE, file)
                .build();
        AnActionEvent event = TestActionEvent.createTestEvent(action, context);
        action.update(event);
        return event.getPresentation().isEnabled();
    }

    private GuestDocument open(String text) throws Exception {
        String revision = HexFormat.of().formatHex(
                MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8)));
        String read = "{\"text\":\"" + text.replace("\r", "\\r").replace("\n", "\\n")
                + "\",\"revision\":\"" + revision + "\"}";
        Flows flows = new Flows(new Flows.Ui() {
            @Override public String input(String prompt, String initial) { return null; }
            @Override public String secret(String prompt) { return null; }
            @Override public int choose(String title, List<String> choices) { return 0; }
            @Override public String confirm(String title, String detail, String... buttons) { return null; }
            @Override public void info(String message) {}
            @Override public java.nio.file.Path chooseDirectory() { return java.nio.file.Path.of("/tmp/vm"); }
        }, (target, request) -> com.google.gson.JsonParser.parseString(
                request.get("op").getAsString().equals("list") ? "[[\"" + listed + "\",\"file\"]]" : read), () -> true);
        return flows.open();
    }
}
