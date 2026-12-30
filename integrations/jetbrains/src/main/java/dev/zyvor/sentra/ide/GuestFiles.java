// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra.ide;

import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.fileTypes.FileType;
import com.intellij.openapi.fileTypes.FileTypeManager;
import com.intellij.openapi.fileTypes.PlainTextFileType;
import com.intellij.openapi.util.Key;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.testFramework.LightVirtualFile;
import dev.zyvor.sentra.GuestDocument;

/** Guest files live only in memory. Saving in the IDE never writes to the guest. */
final class GuestFiles {
    private static final Key<GuestDocument> GUEST = Key.create("dev.zyvor.sentra.guest");

    private GuestFiles() {}

    static VirtualFile create(GuestDocument document) {
        String name = document.name().substring(document.name().lastIndexOf('/') + 1);
        FileType type = FileTypeManager.getInstance().getFileTypeByFileName(name);
        // Guest files are text. Extensionless and image-like names would otherwise open without an editor.
        if (type.isBinary()) type = PlainTextFileType.INSTANCE;
        LightVirtualFile file = new LightVirtualFile(name, type, document.editorText());
        file.putUserData(GUEST, document);
        return file;
    }

    static GuestDocument of(VirtualFile file) {
        return file == null ? null : file.getUserData(GUEST);
    }

    static String editorText(VirtualFile file) {
        var document = FileDocumentManager.getInstance().getDocument(file);
        if (document == null) throw new IllegalStateException("Guest file is not open as text.");
        return document.getText();
    }
}
