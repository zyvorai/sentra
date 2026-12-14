# Plan a watched folder

An administrator can open **Triggers → Watch a folder** to start a use case from incoming files. The runtime needs a configured `ZYVOR_AGENT_WATCH_ROOT`. Use a single folder name such as `invoices`. Sentra resolves it under the configured root and creates the directory if needed.

## Before activation

1. Select a use case. Check its file extensions, file size limit and model destination.
2. Choose an interval of 5 to 86,400 seconds or enter five UTC cron fields. For example, `0 9 * * 1-5` schedules subsequent scans for 09:00 UTC on weekdays.
3. Optionally choose local samples to estimate eligibility and scan order. The console uses names, sizes and modification times locally. It never sends the samples to the watched directory.
4. Review the folder, schedule and other watches. **The first scan is due immediately**, even for cron schedules. Existing files can start runs as soon as the scanner reaches this watch.
5. Activate once. Check the next scan and successful run count on Triggers. If the response is uncertain, refresh the list before trying again.

## Interpreting a preview

The preview models a new watch over regular files. The runtime ignores hidden files, symlinks, unsupported extensions and files less than two seconds old. It sorts pending files by filename and handles at most five per scan. Empty and oversized files occupy a slot and are marked seen. The runtime remembers up to 1,000 file keys per watch using name, size and modification time in seconds. A new watch has its own history.

The preview cannot inspect host permissions, symlinks, existing file history or changes after selection. The scanner checks watches in turn and waits five seconds between passes. Work already in progress can delay later scans.

The planner rechecks the use case and active watches before creating a trigger. Another client can still create a watch between the final check and the create request. If you see two watches for one directory, check their use cases before removing either one.
