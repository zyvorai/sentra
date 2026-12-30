// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra;

import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Deque;
import java.util.List;

/** Scripted dialogs. Each answer is consumed once. */
final class FakeUi implements Flows.Ui {
    final Deque<String> inputs = new ArrayDeque<>();
    final List<String> infos = new ArrayList<>();
    final List<String> details = new ArrayList<>();
    String token = "";
    String button;
    Path directory;

    FakeUi answers(String... values) {
        inputs.addAll(Arrays.asList(values));
        return this;
    }

    @Override public String input(String prompt, String initial) {
        return inputs.poll();
    }

    @Override public String secret(String prompt) {
        return token;
    }

    @Override public int choose(String title, List<String> choices) {
        return choices.size() - 1;
    }

    @Override public String confirm(String title, String detail, String... buttons) {
        details.add(detail);
        return button;
    }

    @Override public void info(String message) {
        infos.add(message);
    }

    @Override public Path chooseDirectory() {
        return directory;
    }
}
