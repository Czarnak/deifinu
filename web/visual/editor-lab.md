# Unified JavaScript editor comparison · S0

**CodeMirror 6 was selected for web and desktop.** It displayed the correct diagnostic range and hover on both hosts, passed the offline checks under the shipping content security policy (CSP), and met the measured timing targets. Monaco 0.58.0 failed the CSP and feedback checks. It remains available in the isolated comparison build.

## Try both editors

From the repository root with Node 24 and the locked Web dependencies installed, run

```powershell
npm --prefix web run build:editor-lab
npm --prefix web run preview:editor-lab
```

Open the loopback address printed by Vite. Choose an editor, wait for **Assets ready**, then open it. For the larger fixture, append `?tags=50000` to the address. The size is fixed per page load. To switch candidates offline, first load each online. A fresh comparison can load only the selected candidate before disconnecting. For the WPF desktop host on Windows with .NET 10 and WebView2, use the same Web build and run

```powershell
pwsh -NoProfile -File web/visual/run-editor-lab-desktop.ps1 -Interactive
```

The desktop harness creates a temporary portable copy with a separate profile, updates off and Siemens reference stubs. The comparison lives in `web/dist-editor-lab`. Ordinary builds still use `web/dist`.

1. In **Property**, expand the editor, type a comment, restore it and undo. Compare caret behavior, line numbers and readability.
2. Use **Ctrl + Space** inside `PumpRunning`. Delete `Read();` and the preceding dot. Type the dot, then accept `Read` with Enter. Hover over the method.
3. Choose **Broken example**. Both analyzers report TS2339 at line 2, column 16. Look for an underline under `toFixed`. Open the offline explanation.
4. Type in **Event**. In **MotorControl.js**, rename the export to `changed` and switch to **ProcessControl.js**. Inspect the caller and the count of other affected modules. Restore the valid examples.
5. Switch candidates to compare the same source. Restart the worker after disconnecting. Reloading clears all changes. The example buttons replace only the current sample.

The fixture uses 22 global modules, a rectangle and a button. Apply runs existing edit planners on in-memory entries. It excludes project storage, the full inspector, simulation and TIA Portal. No user project is opened. The TypeScript 6.0.3 worker checks JavaScript against a small PC Runtime V21.1 profile selected by the analysis caller. Actual device builds and broader API coverage remain unverified.

## Evidence from 22 December 2026

Baseline `cd18a3f`. Local fields used seven-row textareas and wrapped Acorn checks on edits. Global creation and editing used 14 and 18 rows, with validation on submission. Neither had expansion, typed completion or hover.

**F17** · The retained [rename test](../test/scriptEditorBaseline.test.ts) compares exact bytes, including Polish text, mixed line endings, JSDoc and the Siemens separator. A rename without BOM changed JavaScript from 238 to 238 bytes, YAML from 133 to 135 and the caller from 100 to 101. With BOM the same files changed from 241 to 238, 136 to 135 and 103 to 104. Only the moved JS and YAML lost the three-byte prefix. The S1 fix must change the characterization to require preservation.

**F10** · Each case disconnected after asset readiness and before opening the editor. Both candidates initialized, answered tag and method queries, accepted completion by keyboard, opened bundled help, restarted the worker and rechecked callers with zero subsequent HTTP requests observed. Interrupting the Web worker asset download disabled Open and showed a recovery message. The fresh desktop profile used local assets with external name resolution disabled. Both distribution notice sets and the copied viewer file hashes were checked.

| Behavior | CodeMirror 6 | Monaco 0.58.0 |
| --- | --- | --- |
| Compact and expanded editing | Highlighting, retained text, undo and restore passed | Same basic actions passed. Misplaced line geometry reduced readability |
| Incorrect Boolean call | Visible underline at the exact token and typed hover | Problems entry correct. Error span had zero width and height. Boolean hover failed |
| Shipping CSP | Zero reported violations in all four cases | 276–279 blocked inline style attributes per case, including text and overlay geometry |
| Integration | Shadow root for generated CSS. Plain-text transaction for replacing selected spans | Even a version-pinned adaptation of the stylesheet factory left inline geometry blocked. Further changes would require maintaining a renderer fork |

The unadapted Monaco stylesheet control also triggered five blocked style elements in the Web smoke run. The comparison keeps the existing CSP. Both Monaco builds use the audited npm copies of DOMPurify and marked to avoid unmanaged embedded versions. The audit includes the bundled diff implementation, icon font, TypeScript worker and raw standard library declarations.

### F12 · Responsiveness

Windows build 26300, Ryzen 7 4800H, 16 logical CPUs, 31.4 GiB RAM. Headless Chromium 156.0.8078.4 at 1360 × 840 and desktop WebView2 159.0.4402.72 at 1264 × 711. Both measured about 60 frames/s. Each row used a fresh document and worker. Web cases used fresh browser contexts. Desktop cases reused one isolated host. Times are milliseconds.

| Host | Editor | Tags | Mount | Cold answer | Input p95 | Frame p95 | Suggest p95 | Checks p95 | Queued | Restart |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Chromium | CodeMirror | 10k | 21.9 | 258.5 | 1.7 | 14.9 | 78.6 | 205.6 | 221.2 | 213.0 |
| Chromium | Monaco | 10k | 74.6 | 310.7 | 1.0 | 31.5 | 129.8 | 203.7 | 220.6 | 212.7 |
| WebView2 | CodeMirror | 10k | 18.6 | 254.7 | 1.6 | 12.6 | 75.0 | 213.0 | 210.4 | 227.3 |
| WebView2 | Monaco | 10k | 56.7 | 275.3 | 0.9 | 29.9 | 125.4 | 213.4 | 209.7 | 209.2 |
| Chromium | CodeMirror | 50k | 24.2 | 311.0 | 2.1 | 15.2 | 77.3 | 230.7 | 271.0 | 279.6 |
| Chromium | Monaco | 50k | 74.7 | 362.2 | 1.4 | 31.6 | 128.8 | 230.4 | 270.8 | 278.5 |
| WebView2 | CodeMirror | 50k | 14.3 | 275.4 | 1.4 | 13.3 | 59.4 | 229.9 | 261.6 | 277.6 |
| WebView2 | Monaco | 50k | 24.9 | 292.5 | 0.7 | 30.1 | 125.4 | 230.5 | 258.8 | 276.9 |

A second full run after a TypeScript narrowing fix reproduced the outcome on all eight cases. CodeMirror frame p95 ranged from 12.9 to 15.0 ms and warm completion p95 from 58.5 to 78.4 ms. Monaco frame p95 ranged from 29.8 to 31.6 ms and warm completion p95 from 125.1 to 131.1 ms. The same Monaco policy, underline and hover failures persisted.

#### Measurement boundaries

- Mount runs from the Open click to a focused editor. Cold answer ends on the first frame with the initial analysis ready. Prior asset preparation took 143–405 ms for CodeMirror and 346–564 ms for Monaco on local connections.
- Each p95 uses the 19th sorted result of 20 trials. Input starts at keydown and ends when the change handler updates the draft. Frame ends at the first animation callback observing the changed text. This estimates visible feedback and excludes physical display latency. No CodeMirror sample exceeded 16 ms. Monaco exceeded it in 78 of 80 trials.
- Warm suggestions measure Ctrl + Space to the first visible matching method. Checks measure the last property edit through the 180 ms debounce to Ready. Both met 150 ms warm completion, 500 ms checks and 2 s cold initialization. No timed queries were missed or timed out. Queued is one additional request issued during worker restart diagnostics. Its longer wait supports prioritizing completions during later indexing. Keep the agreed targets.
- Other values are single observations per case. The runner also records tag and dot completion, worker computation, event input with an empty tag lookup, switches, Apply and the 20 extra callers. Global switches to first results took 24–31 ms for CodeMirror and 41–47 ms for Monaco. All sample Apply actions took under 14 ms. Replacing the export flagged all 20 additional callers and the visible caller. Confirm interactive comfort manually.

### Bundle and memory

| Asset | Installed bytes | Gzip bytes |
| --- | ---: | ---: |
| CodeMirror editor | 462,163 | 156,086 |
| Monaco JS, CSS and codicon font | 3,987,587 | 1,052,687 |
| Shared inline TypeScript worker wrapper, libraries and logic | 3,784,566 | 1,018,010 |

Sizes are emitted files and summed per-file gzip at level 9. The shared sample app, React, planners and notices are excluded. Both engines use the same worker. Monaco’s editor worker is included in its JS.

| Host | Editor | Main JS heap at 10k, MiB | Main JS heap at 50k, MiB |
| --- | --- | --- | --- |
| Chromium | CodeMirror | 14.6 / 14.8 / 20.3 | 17.1 / 18.3 / 24.4 |
| Chromium | Monaco | 21.6 / 24.3 / 19.7 | 23.5 / 27.1 / 21.8 |
| WebView2 | CodeMirror | 19.0 / 20.3 / 23.2 | 27.2 / 27.8 / 28.8 |
| WebView2 | Monaco | 24.3 / 23.3 / 32.4 | 35.9 / 38.4 / 27.8 |

Snapshots are before Open, after initial analysis and after the editing sequence. CDP measured the main JS heap only. Worker heaps, native allocations and GPU memory are excluded. Garbage collection can change between snapshots.

## Reproduce the comparison

Use the repository’s `web/visual` Playwright installation with its matching Chromium. After the lab build, run each command separately.

```powershell
node web/visual/editor-lab.mjs --output web/visual/test-results/editor-lab
pwsh -NoProfile -File web/visual/run-editor-lab-desktop.ps1 -OutputDirectory web/visual/test-results/editor-lab
```

The runner writes screenshots, individual timing samples, errors, policy violations, browser versions and machine details locally. **Both comparison commands return nonzero when either editor fails a gate.** Inspect the candidate JSON files individually. Use `--smoke` on the Web command for a short diagnostic run. For the upstream stylesheet control, set `DEIFINU_MONACO_STOCK=1` for one lab build, then clear it and rebuild to restore the comparison.
