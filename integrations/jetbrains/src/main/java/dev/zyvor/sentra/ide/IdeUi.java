// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra.ide;

import com.intellij.openapi.fileChooser.FileChooser;
import com.intellij.openapi.fileChooser.FileChooserDescriptorFactory;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.ui.DialogWrapper;
import com.intellij.openapi.ui.Messages;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.ui.components.JBList;
import com.intellij.ui.components.JBScrollPane;
import dev.zyvor.sentra.Flows;
import dev.zyvor.sentra.SentraException;
import java.awt.BorderLayout;
import java.awt.Dimension;
import java.awt.event.ActionEvent;
import java.nio.file.Path;
import java.util.List;
import javax.swing.AbstractAction;
import javax.swing.Action;
import javax.swing.DefaultListCellRenderer;
import javax.swing.JComponent;
import javax.swing.JLabel;
import javax.swing.JPanel;
import javax.swing.JTextArea;
import javax.swing.ListSelectionModel;

final class IdeUi implements Flows.Ui {
    private static final String TITLE = "Sentra";
    private final Project project;

    IdeUi(Project project) {
        this.project = project;
    }

    @Override public String input(String prompt, String initial) {
        return Messages.showInputDialog(project, prompt, TITLE, null, initial, null);
    }

    @Override public String secret(String prompt) {
        return Messages.showPasswordDialog(project, prompt, TITLE, null);
    }

    @Override public void info(String message) {
        // Runtime values are shown as text, never interpreted as HTML.
        show(message, null);
    }

    @Override public Path chooseDirectory() {
        VirtualFile folder = FileChooser.chooseFile(FileChooserDescriptorFactory.createSingleFolderDescriptor()
                .withTitle("Select Trusted Sentra Machine Directory"), project, null);
        if (folder == null) return null;
        if (!folder.isInLocalFileSystem()) throw new SentraException("Select a local machine directory.");
        return folder.toNioPath();
    }

    @Override public int choose(String title, List<String> choices) {
        JBList<String> list = new JBList<>(choices);
        DefaultListCellRenderer renderer = new DefaultListCellRenderer();
        renderer.putClientProperty("html.disable", Boolean.TRUE);
        list.setCellRenderer(renderer);
        list.setSelectionMode(ListSelectionModel.SINGLE_SELECTION);
        list.setSelectedIndex(0);
        DialogWrapper dialog = new DialogWrapper(project) {
            {
                setTitle(TITLE);
                init();
            }

            @Override protected JComponent createCenterPanel() {
                JPanel panel = new JPanel(new BorderLayout(0, 8));
                panel.add(plainLabel(title), BorderLayout.NORTH);
                JBScrollPane scroll = new JBScrollPane(list);
                scroll.setPreferredSize(new Dimension(460, 320));
                panel.add(scroll, BorderLayout.CENTER);
                return panel;
            }

            @Override public JComponent getPreferredFocusedComponent() {
                return list;
            }
        };
        return dialog.showAndGet() ? list.getSelectedIndex() : -1;
    }

    @Override public String confirm(String title, String detail, String... buttons) {
        return show(title + "\n\n" + detail, buttons);
    }

    /** A plain-text dialog. With buttons, Cancel is the default so Enter never approves anything. */
    private String show(String text, String[] buttons) {
        String[] pressed = {null};
        DialogWrapper dialog = new DialogWrapper(project) {
            {
                setTitle(TITLE);
                init();
            }

            @Override protected JComponent createCenterPanel() {
                JTextArea area = new JTextArea(text);
                area.setEditable(false);
                area.setLineWrap(true);
                area.setWrapStyleWord(true);
                area.setCaretPosition(0);
                JBScrollPane scroll = new JBScrollPane(area);
                scroll.setPreferredSize(new Dimension(620, buttons == null ? 100 : 340));
                return scroll;
            }

            @Override protected Action[] createActions() {
                if (buttons == null) return new Action[] {getOKAction()};
                Action[] actions = new Action[buttons.length + 1];
                for (int i = 0; i < buttons.length; i++) {
                    String label = buttons[i];
                    actions[i] = new AbstractAction(label) {
                        @Override public void actionPerformed(ActionEvent event) {
                            pressed[0] = label;
                            close(OK_EXIT_CODE);
                        }
                    };
                }
                Action cancel = getCancelAction();
                cancel.putValue(DEFAULT_ACTION, Boolean.TRUE);
                cancel.putValue(FOCUSED_ACTION, Boolean.TRUE);
                actions[buttons.length] = cancel;
                return actions;
            }
        };
        dialog.show();
        return pressed[0];
    }

    private static JLabel plainLabel(String text) {
        JLabel label = new JLabel();
        label.putClientProperty("html.disable", Boolean.TRUE);
        label.setText(text);
        return label;
    }
}
