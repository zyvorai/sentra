// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra.ide;

import com.intellij.diff.DiffContentFactory;
import com.intellij.diff.DiffManager;
import com.intellij.diff.requests.SimpleDiffRequest;
import com.intellij.ide.impl.TrustedProjects;
import com.intellij.openapi.actionSystem.ActionUpdateThread;
import com.intellij.openapi.actionSystem.AnActionEvent;
import com.intellij.openapi.actionSystem.CommonDataKeys;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.fileEditor.FileEditorManager;
import com.intellij.openapi.progress.ProgressIndicator;
import com.intellij.openapi.progress.ProgressManager;
import com.intellij.openapi.progress.Task;
import com.intellij.openapi.project.DumbAwareAction;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.ui.Messages;
import com.intellij.openapi.vfs.VirtualFile;
import dev.zyvor.sentra.Bridge;
import dev.zyvor.sentra.Flows;
import dev.zyvor.sentra.GuestDocument;
import dev.zyvor.sentra.SentraException;
import org.jetbrains.annotations.NotNull;

public final class SentraActions {
    private SentraActions() {}

    static Flows flows(Project project, IdeUi ui) {
        return new Flows(ui, (target, request) -> {
            String python = SentraSettings.pythonPath();
            // Flows run on the UI thread between dialogs; the process itself must not.
            if (!ApplicationManager.getApplication().isDispatchThread())
                return Bridge.invoke(python, target, request);
            return ProgressManager.getInstance().runProcessWithProgressSynchronously(
                    () -> Bridge.invoke(python, target, request), "Sentra", false, project);
        }, () -> TrustedProjects.isTrusted(project));
    }

    private static void fail(Project project, RuntimeException error) {
        // Only messages written for the developer are shown.
        String message = error instanceof SentraException ? error.getMessage()
                : "Sentra operation failed. Verify uncertain writes before retrying.";
        Messages.showErrorDialog(project, message, "Sentra");
    }

    private abstract static class Base extends DumbAwareAction {
        @Override public @NotNull ActionUpdateThread getActionUpdateThread() {
            return ActionUpdateThread.BGT;
        }

        @Override public void update(@NotNull AnActionEvent event) {
            event.getPresentation().setEnabled(event.getProject() != null);
        }

        @Override public void actionPerformed(@NotNull AnActionEvent event) {
            Project project = event.getProject();
            if (project == null) return;
            try {
                if (!TrustedProjects.isTrusted(project)) throw new SentraException("Sentra requires a trusted project.");
                IdeUi ui = new IdeUi(project);
                run(project, ui, flows(project, ui), event);
            } catch (com.intellij.openapi.progress.ProcessCanceledException cancelled) {
                throw cancelled;
            } catch (RuntimeException error) {
                fail(project, error);
            }
        }

        abstract void run(Project project, IdeUi ui, Flows flows, AnActionEvent event);
    }

    private abstract static class OnGuestFile extends Base {
        static VirtualFile file(AnActionEvent event) {
            VirtualFile file = event.getData(CommonDataKeys.VIRTUAL_FILE);
            if (GuestFiles.of(file) != null || event.getProject() == null) return file;
            VirtualFile[] selected = FileEditorManager.getInstance(event.getProject()).getSelectedFiles();
            return selected.length == 0 ? null : selected[0];
        }

        @Override public @NotNull ActionUpdateThread getActionUpdateThread() {
            return ActionUpdateThread.EDT;
        }

        @Override public void update(@NotNull AnActionEvent event) {
            event.getPresentation().setEnabled(event.getProject() != null && GuestFiles.of(file(event)) != null);
        }

        @Override void run(Project project, IdeUi ui, Flows flows, AnActionEvent event) {
            VirtualFile file = file(event);
            GuestDocument document = GuestFiles.of(file);
            if (document == null) throw new SentraException("Select an open Sentra editor.");
            run(project, flows, file, document);
        }

        abstract void run(Project project, Flows flows, VirtualFile file, GuestDocument document);
    }

    public static final class Launch extends Base {
        @Override void run(Project project, IdeUi ui, Flows flows, AnActionEvent event) {
            flows.launch();
        }
    }

    public static final class Watch extends Base {
        @Override void run(Project project, IdeUi ui, Flows flows, AnActionEvent event) {
            Flows.Watch watch = flows.watch();
            if (watch == null) return;
            new Task.Backgroundable(project, "Sentra " + watch.session, true) {
                private String status;

                @Override public void run(@NotNull ProgressIndicator indicator) {
                    status = watch.poll(indicator::setText, indicator::isCanceled, () -> {
                        for (int i = 0; i < 20; i++) {
                            indicator.checkCanceled();
                            try {
                                Thread.sleep(100);
                            } catch (InterruptedException interrupted) {
                                Thread.currentThread().interrupt();
                                throw new SentraException("Watch interrupted.");
                            }
                        }
                    });
                }

                @Override public void onSuccess() {
                    ui.info("Sentra " + watch.session + " · "
                            + (status != null ? status : "still running; watch again to continue"));
                }

                @Override public void onThrowable(@NotNull Throwable error) {
                    fail(project, error instanceof RuntimeException known ? known : new IllegalStateException(error));
                }
            }.queue();
        }
    }

    public static final class Review extends Base {
        @Override void run(Project project, IdeUi ui, Flows flows, AnActionEvent event) {
            flows.review();
        }
    }

    public static final class Open extends Base {
        @Override void run(Project project, IdeUi ui, Flows flows, AnActionEvent event) {
            GuestDocument document = flows.open();
            if (document == null) return;
            FileEditorManager.getInstance(project).openFile(GuestFiles.create(document), true);
        }
    }

    public static final class Compare extends OnGuestFile {
        @Override void run(Project project, Flows flows, VirtualFile file, GuestDocument document) {
            DiffManager.getInstance().showDiff(project, request(project, flows.snapshot(document), file));
        }

        static SimpleDiffRequest request(Project project, GuestDocument guest, VirtualFile editor) {
            DiffContentFactory contents = DiffContentFactory.getInstance();
            return new SimpleDiffRequest(guest.name() + " (guest ↔ editor)",
                    contents.create(project, guest.editorText(), editor.getFileType()),
                    contents.create(project, editor),
                    "Guest now (read-only)", "Editor");
        }
    }

    public static final class Save extends OnGuestFile {
        @Override void run(Project project, Flows flows, VirtualFile file, GuestDocument document) {
            boolean saved = flows.save(document, GuestFiles.editorText(file));
            Messages.showInfoMessage(project, saved ? "Saved to guest." : "No changes to save.", "Sentra");
        }
    }

    public static final class Checkpoint extends OnGuestFile {
        @Override void run(Project project, Flows flows, VirtualFile file, GuestDocument document) {
            flows.checkpoint(document);
        }
    }
}
