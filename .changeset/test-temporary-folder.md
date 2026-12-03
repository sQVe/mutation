---
'@sqve/mutation': patch
---

Give each Stryker run its own temporary folder as `TMPDIR`, `TMP`, and `TEMP`, and remove it after
the run, whether Stryker succeeds or fails. Folders that tests create in `os.tmpdir()` no longer
stay behind when Stryker kills a test that hangs. If the command cannot remove the folder, it names
the folder on stderr and still writes the report.
