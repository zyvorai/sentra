// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
package dev.zyvor.sentra.ide;

import com.intellij.ide.util.PropertiesComponent;
import com.intellij.openapi.options.Configurable;
import com.intellij.util.ui.FormBuilder;
import javax.swing.JComponent;
import javax.swing.JPanel;
import javax.swing.JTextField;

/** Application-level only, so that an opened project cannot choose the interpreter. */
public final class SentraSettings implements Configurable {
    private static final String KEY = "dev.zyvor.sentra.pythonPath";
    private JTextField field;

    static String pythonPath() {
        return PropertiesComponent.getInstance().getValue(KEY, "python3");
    }

    @Override public String getDisplayName() {
        return "Sentra";
    }

    @Override public JComponent createComponent() {
        field = new JTextField(pythonPath(), 40);
        JPanel panel = FormBuilder.createFormBuilder()
                .addLabeledComponent("Python path:", field)
                .addTooltip("Interpreter with the Sentra agent SDK installed. Use an absolute path for a virtual environment.")
                .addComponentFillVertically(new JPanel(), 0)
                .getPanel();
        return panel;
    }

    @Override public boolean isModified() {
        return !field.getText().trim().equals(pythonPath());
    }

    @Override public void apply() {
        PropertiesComponent.getInstance().setValue(KEY, field.getText().trim(), "python3");
    }

    @Override public void reset() {
        field.setText(pythonPath());
    }

    @Override public void disposeUIResources() {
        field = null;
    }
}
