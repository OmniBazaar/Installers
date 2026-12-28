# Windows VM acceptance (P0-1, P1-11, packaging)

**Status 2026-12-28 continuation session: UNVERIFIED — no Windows 10/11 VM or Windows
runner is available on this Linux host.** Checked: no `.qcow2`/`.vmdk`/`.vhdx`/`.vdi`/
`.iso`/`.ova`/`.ovf` images under `/home/omnirick`, `/opt`, `/var/lib`, `/tmp`; no
`/etc/libvirt` or `/var/lib/libvirt`; the GitHub self-hosted runner is Linux (Ubuntu
22.04); Wine 9.0 amd64 is installed with no 32-bit package and no `.wine` prefix. Do
not report Windows acceptance as passed until a real Windows 10 22H2 or Windows 11 VM
runs the harness below.

## Runnable harness

On a clean Windows 10 22H2 or Windows 11 user profile (no administrator rights), copy
`vm-acceptance.ps1` and the signed installer, open a normal PowerShell window, and run
(content is committed in this folder; if copied from another machine, keep the two files
together):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\vm-acceptance.ps1 -Installer C:\path\to\omnibazaar-listing-node-1.0.23-win-x64-setup.exe
```

Expected: a sequence of `PASS:` lines and final `VM ACCEPTANCE PASSED`, exit code 0.
Any failure throws with the failing check. The harness installs silently (`/S`),
verifies `app\node.exe`, manager, Windows `pgsql\bin\{initdb,pg_ctl,postgres}.exe`,
wrapper, Start Menu/Startup shortcuts and Add/Remove Programs publisher (`Omni
Administration Ltd`), then proves:

1. `start` leaves a numeric live node-written PID in `listing-node.pid`; `status` shows
   it; the PID's command line is `listing-node.js` (not the `.cmd` launcher).
2. `stop` stops the node and the bundled PostgreSQL, removes the PID file, and exits
   before PostgreSQL is left holding the directory.
3. `start` gives a new PID and healthy `/health`; `restart` gives another new PID.
4. Silent uninstall (`uninstall.exe /S`) leaves no node process, removes `app\` and
   `pgsql\`, removes `start-node.bat`/`start-hidden.vbs`, Start Menu/Startup shortcuts
   and the uninstall registry key, and keeps `data\` and `config\listing-node.env`
   unchanged.

## Manual checklist (record the output with the date and VM image)

- [ ] Clean Windows 10 22H2 x64 and clean Windows 11 x64, each a non-admin user, install
      the signed `listing-node` installer. Record installer filename, SHA-256, and
      `Get-AuthenticodeSignature` status (`Valid`, subject `Omni Administration Ltd`,
      timestamp present).
- [ ] `%LOCALAPPDATA%\OmniBazaar\ListingNode\app\node.exe` exists; `pgsql\bin\initdb.exe`,
      `pg_ctl.exe`, `postgres.exe` exist; `pgsql\bin\initdb.exe --version` prints PostgreSQL 16.
- [ ] Start menu folder has Open dashboard, Start the node, Stop the node, Register this
      node, Status, View the log, Diagnose; Startup folder has the Start shortcut.
- [ ] `start` -> numeric PID in `listing-node.pid` matches `Get-CimInstance Win32_Process`
      CommandLine containing `listing-node.js`; `status` shows the same PID; `/health`
      returns 200 with `component: "omnibazaar-listing-node"` and `status: "ok"`.
- [ ] `stop` -> node process gone, PostgreSQL process under the install root gone, PID
      file removed; no orphan launcher process.
- [ ] `restart` -> new numeric PID and healthy `/health`; repeat once.
- [ ] `uninstall.exe /S` -> node stopped, `app\` and `pgsql\` removed, launcher files
      removed, Start Menu/Startup shortcuts removed, uninstall registry entry removed,
      `data\` and `config\listing-node.env` still present and identity unchanged.
- [ ] Reinstall with the same `config\listing-node.env` (or restore it) -> same node
      address, healthy `/health`, `data\` listings still present.
- [ ] Add/Remove Programs publisher shows `Omni Administration Ltd`, not `OmniBazaar`.
- [ ] Record verdict: PASS only if every item above passed; otherwise FAIL with the exact
      failing item and PowerShell output.
