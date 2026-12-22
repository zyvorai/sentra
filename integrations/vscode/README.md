# Sentra Local Workspace

Open individual UTF-8 files from a running local Linux Sentra machine in desktop VS Code. The extension uses the Sentra Python SDK and QEMU guest agent. It needs no SSH listener or editor server in the guest.

## Install from source

Use a trusted checkout, Python 3.10+, Node.js with the VS Code packaging CLI (vsce), and desktop VS Code 1.85 or later. From integrations/vscode run

```sh
python3 -m venv "$HOME/.sentra-editor"
"$HOME/.sentra-editor/bin/python" -m pip install ../../sdk/agent-runtime-python
sh package.sh
code --install-extension sentra-local-workspace.vsix
```

In user settings set **Sentra › Python Path** to the absolute path of the virtual environment's bin/python. The bridge uses isolated Python, so user site packages and PYTHONPATH are ignored. Reinstall the SDK when updating the extension.

## Use

1. Start a trusted local Sentra machine with Python 3 and QGA running. Populate /var/lib/sentra-workspace using [project sync](../../sdk/agent-runtime-python/README.md).
2. In a trusted local window run **Sentra: Open Guest File**. Select the private host machine directory containing Sentrafile, then choose a file. Only selected documents are available through the virtual filesystem.
3. Edit and save. Confirm the guest path and machine directory. Auto Save can also trigger this prompt. Only existing single-link regular files owned by the guest agent with mode 0600 can be replaced. The replacement is a new private file. Custom metadata such as ACLs and extended attributes is not preserved.
4. **Sentra: Compare with Current Guest File** puts a fresh read-only snapshot on the left and your editor on the right. If the guest changed, copy your edits aside, reopen the guest file and reapply them. Comparing never advances the revision used to save.
5. **Sentra: Checkpoint Local Machine** captures RAM and disk for the active machine after confirmation. Save edits first. Treat checkpoints as sensitive. VirGL machines and duplicate names are unsupported.

## Boundaries

- Text only, up to 64 KiB, with no NUL bytes. Hidden names, symlinks, hard links and special files are omitted. Each directory is limited to 4,096 scanned entries and 256 eligible entries.
- Saves check the content digest again inside the guest before replacement. Keep other writers idle. The check and replacement cannot exclude a concurrent external write. Verify guest state after a timeout before retrying.
- Sessions last until document close or extension reload. No live watching, restore, creation, deletion, rename or terminal. VS Code, local history, backups and other extensions may retain opened text. Use trusted environments and avoid opening secrets.

## Verify

```sh
npm test
PYTHONPATH=../../sdk/agent-runtime-python python3 -m unittest discover -s test
```

For a live smoke test open a disposable synced file, cancel a save and check that guest bytes are unchanged. Save again with confirmation. Change the file independently in the guest, then verify a subsequent save is rejected and Compare shows both versions. Create a checkpoint and verify it in machine history.
