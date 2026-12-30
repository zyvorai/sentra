# Sentra Local Workspace for JetBrains IDEs

Launch verified agents, watch runtime sessions, decide pending approvals, and open, compare and edit files in a local Sentra machine from IntelliJ Platform IDEs. It has the same flows as the [VS Code extension](../vscode/README.md) and runs the same Python bridge, so both authenticate and check writes identically. It is not published to JetBrains Marketplace.

## Install from source

Use a trusted checkout, JDK 21, Gradle 8.13 or later, Python 3.10+ and an IDE based on build 242 (2024.2) or later. The first build downloads the IntelliJ Platform. From integrations/jetbrains run

```sh
python3 -m venv "$HOME/.sentra-editor"
"$HOME/.sentra-editor/bin/python" -m pip install ../../sdk/agent-runtime-python
gradle buildPlugin
```

In the IDE choose **Settings › Plugins › ⚙ › Install Plugin from Disk** and select build/distributions/sentra-jetbrains-0.1.0.zip. Under **Settings › Tools › Sentra** set **Python path** to the absolute path of the virtual environment's bin/python. The setting applies to the whole IDE, never to one project. The bridge uses isolated Python, so user site packages and PYTHONPATH are ignored. Reinstall the SDK when updating the plugin.

All commands are under **Tools › Sentra** and in Find Action. They require a trusted project.

## Runtime sessions

**Launch Verified Agent** prompts for the runtime URL, token, deployed agent, full deployment SHA-256 and task text. Confirm the displayed request and keep its request ID. A failed or timed-out write requires inspecting the runtime before retry.

**Watch Runtime Session** reads status and event sequence every two seconds for up to 60 reads, as a cancellable background task. Cancelling leaves the agent running.

**Review Pending Approval** lists records for one session. Read the whole record before choosing Approve Once or Deny. Cancel is the default button. The bridge reads the record again and refuses a changed digest. Large previews and device signature requirements still need the runtime console or phone.

The URL and token are entered per command, are not stored, and are sent to the local bridge on standard input. Use HTTPS or an explicit loopback IP.

## Guest files

1. Start a trusted local Sentra machine with Python 3 and QGA running, and populate /var/lib/sentra-workspace using [project sync](../../sdk/agent-runtime-python/README.md).
2. **Open Guest File**, select the private host machine directory containing Sentrafile, then choose a file.
3. Edit, then run **Save to Guest** and confirm. Unlike VS Code, the IDE's own save and auto-save never write to the guest, and closing the editor discards edits that were not saved to the guest. Only existing single-link regular files owned by the guest agent with mode 0600 can be replaced. Custom metadata such as ACLs and extended attributes is not preserved.
4. **Compare with Current Guest File** puts a fresh read-only snapshot on the left and your editor on the right. If the guest changed, copy your edits aside, reopen the file and reapply them. Comparing never advances the revision used to save.
5. **Checkpoint Local Machine** captures RAM and disk after confirmation. Treat checkpoints as sensitive.

The limits of the [VS Code extension](../vscode/README.md#boundaries) apply. In addition, files with mixed or CR-only line endings are refused. Uniform CRLF files keep CRLF. Other IDE plugins may see text opened in an editor.

## Verify

```sh
SENTRA_TEST_PYTHON="$HOME/.sentra-editor/bin/python" gradle test buildPlugin verifyPlugin
```

Without SENTRA_TEST_PYTHON the launch, watch and approve test through the real bridge is skipped.

For a live smoke test, launch a disposable agent, watch it, and approve one pending action. Then open a disposable synced file, cancel a Save to Guest and check that the guest bytes are unchanged. Save again with confirmation, change the file in the guest, and check that the next save is rejected and Compare shows both versions. Create a checkpoint and find it in machine history.
