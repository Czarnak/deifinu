# Windows upgrade results for rc.5 and rc.6

The verified 0.1.0-rc.5 to 0.1.0-rc.6 update passed all three
package-route tests on the designated Windows test profile. Each run started
with a fresh rc.5 Setup installation. The installed version stayed on rc.5
after Download and changed to rc.6 only after the separate Restart action.
All 441 expected installed distribution files verified in each run.

| Route | Package evidence | User PATH after uninstall |
| --- | --- | --- |
| Delta | One delta attempt. All 448 reconstructed package file entries matched the canonical rc.6 payload. | Exact match, verified by a separate uninstall receipt. |
| Fallback | One attempt against the deliberately corrupted test delta. The staged full package matched the verified rc.6 archive hash. | Exact match, verified by the test harness. |
| Full | Zero delta attempts on the full-only feed. The staged full package matched the verified rc.6 archive hash. | Exact match, verified by the test harness. |

The package watcher reported no errors. The update preserved the installed
user PATH in every run. Each uninstall preserved the original unexpanded PATH
text and registry value type. The Delta run retained the installation at the
end of the harness and verified PATH after a separate uninstall.

These results cover the three package routes and basic PATH behavior during
installation, update and removal for this version pair. Repeat the relevant
checks for each new candidate, including the [worker identity](worker.md)
and [recovery](recovery.md) procedures when applicable.
