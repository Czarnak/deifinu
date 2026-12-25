# Unified script editor acceptance

## Editing and drafts

Run from the repository root with Node 24, the Web and visual packages installed, and Playwright's Chromium available.

```powershell
npm --prefix web run build
node web/visual/script-editing.mjs --output web/visual/test-results/script-editing
```

The runner starts a temporary Vite preview of `web/dist` on loopback port 4861. Add `--theme light` or `--theme dark` to investigate one theme. Each case produces screenshots and a JSON report. A failed check exits nonzero and writes a failure screenshot when possible.

## Desktop

On Windows with WebView2, PowerShell 7.3 or later and .NET 10, use the same Web build and run the following command.

```powershell
pwsh -NoProfile -File web/visual/run-editor-lab-desktop.ps1 -Workspace -OutputDirectory web/visual/test-results/script-editing
```

Use `-SkipBuild` only with an up-to-date Release build. The launcher checks the embedded viewer against the Web inventory. It creates a temporary portable copy with a fresh WebView2 profile, disables update checks and attaches over a local debugging port. The Windows helper checks the process ID and path before selecting the synthetic folder in that app's native picker. It uses UI Automation to read and cancel the close prompts. The automation needs an interactive Windows session. Both hosts exercise the regular viewer with its production content security policy. No TIA project or credentials are required.

## Try the same project

1. Open **Screen editor** and then **Open project ZIP**. Select `Script-editing.deifinu.zip` from the web output directory. For desktop, extract this ZIP into a new folder named `Script-editing.deifinu` and use **Open project**.
2. Select **Screens & Objects**, then **Start** and **Events**. Choose **Tapped**, import **MotorControl** and type `module_MotorControl.drive1();`. Expand the event and try Ctrl+F, Escape and Ctrl+Enter.
3. Choose **Pump**, **Events**, then the **Visible** script property. Try `return true;`. Entering a body keeps it in memory. Apply puts it in the current project changes.
4. Open **Global scripts**. The project includes two linked 240-function modules. Edit each, start a new module, switch between the drafts and check where the caret returns. Ctrl+S opens the draft choices before saving or downloading.

## Coverage

- Compact and expanded editing, action switching, pending imports, search dismissal, comment and undo shortcuts, resizing the dialog, keyboard access and focus across the 960 CSS pixel threshold. Synthetic Ctrl+C and Ctrl+V events check canvas isolation without accessing the system clipboard.
- Property validation, editing and creating modules, failed Create, independent text, scroll, selection and undo history, and promotion to an existing module after successful Create.
- Cancelled save and project close, applying unresolved drafts to a ZIP or native project, then checking bindings, JavaScript, CRLF and UTF-8 byte order marks in the result.
- Native close cancellation with both a draft alone and a draft alongside applied edits. Check the warning, script name and recovery limits, then return to the editor.
- A desktop source change while the editor has focus. This check appends text only to the generated test project. The conflict screenshot shows the retained local draft.
- Browser-side error, policy violation, worker and download counts. Update restart behavior requires separate checks.

## Language assistance

Use the same production Web build as above. Run these commands one at a time. For the hosted checks, build the site from that same viewer first and install the matching Playwright browsers.

```powershell
node web/visual/script-editing.mjs --language --output web/visual/test-results/language
foreach ($engine in 'chromium', 'firefox', 'webkit') {
    node web/visual/script-editing.mjs --language --site --browser $engine --output web/visual/test-results/language-site
    if ($LASTEXITCODE -ne 0) { throw "Hosted check failed in $engine" }
}
pwsh -NoProfile -File web/visual/run-editor-lab-desktop.ps1 -Workspace -Language -OutputDirectory web/visual/test-results/language
```

The hosted test serves the built application at `/deifinu/app/`. The suite generates a separate project with tagged data, linked modules on two devices and inert markup in JSDoc. Browser checks interrupt the assistance download in a fresh page and simulate a failed editor mount. Normal runs disconnect the page after the language assets are ready, before opening the project. They monitor requests, navigation, history, CSP violations and worker commands while exercising the following paths.

- Use the keyboard to jump to a definition and back. Edit an exported function and check the dependent module, switch devices and undo.
- Try broken and valid module creation. Insert an imported function with a conflicting alias, undo and redo the edit, and inspect signature help.
- Complete a property tag, inspect its method warning, choose a quick fix and verify undo and redo. Paste multiline text using a synthetic clipboard event.
- Simulate a crash, stalled replies and a manual restart. Keep editing and verify the resulting ZIP or saved project, including UTF-8 BOM, CRLF, Polish text and JSDoc.
- Run axe on the global workspace and expanded property dialog in the light theme. Check usable editor dimensions at effective viewport sizes for 100%, 125%, 150% and 200% scaling. Capture emulated forced colors in Chromium and WebView2.

The desktop launcher exercises an isolated Release folder with WebView2. Physical display scaling, Windows high contrast, a completely disconnected machine at startup, the installed package, TIA clipboard interoperability and TIA round trips require separate checks. No system clipboard or display settings change during this suite.

Review `policyEvents` for every observed CSP event. On WebKit, `policyBaseline` records a blank page under the same policy with one ordinary select and one Playwright screenshot. If that reproduces a violation, the harness can attribute matching events to WebKit creating a select without a style attribute or to Playwright briefly inserting a `body {}` stylesheet during capture. It also checks the select constructor at the event source location and counts the removed synchronization sheets. Any unattributed violation fails the check.

## Performance

Use one fresh run per scenario. Start with `--smoke` or `-Smoke` to check the flow with reduced sample counts and timing gates disabled. Omit that switch for measurements.

```powershell
node web/visual/script-editing.mjs --scenario large --output web/visual/test-results/language-performance
pwsh -NoProfile -File web/visual/run-editor-lab-desktop.ps1 -Workspace -Scenario large -SkipBuild -OutputDirectory web/visual/test-results/language-performance
```

| Scenario | Tags | Modules | Open drafts |
|---|---:|---:|---:|
| small | 100 | 2 | 1 |
| medium | 2,000 | 20 | 5 |
| large | 10,000 | 100 | 10 |
| stress | 50,000 | 250 | 20 |

Each JSON report records the machine, engine version, observed refresh rate, asset sizes, module sizes and raw samples in milliseconds. Use the large scenario as the normal benchmark. Keep stress results separate.

- Cold time starts at the **Global scripts** click and ends with the first rendered analysis. Input time starts at keydown. The first matching DOM mutation and the first matching animation frame are separate measures. Frame timing approximates display latency.
- Completion starts at Ctrl+Space and ends with the expected option appearing. Diagnostics start at the last edit and include the debounce delay. The report separates delay before worker dispatch and time to receive the response when observed. Module and device switch durations include driver overhead.
- A full run records one cold measurement, the first completion, 20 warm completions, 20 diagnostic edits and 100 additional input samples. Percentiles use nearest rank. Timeouts fail the run. Review any reported deviations from the p95 goals of 16 ms for frame feedback, 150 ms for warm completion and 500 ms for diagnostics, or 2 seconds for cold initialization. A missed goal also returns a nonzero exit code.
- The test also edits a shared export, checks a dependent module, recovers a failed worker, verifies drafts, completes a tag in an event with no selected tag, applies the event, undoes it and closes the project. Heap samples in Chromium and WebView2 report main-page JavaScript bytes without forced collection. They exclude worker and native memory.

## Staged desktop package

Use the complete local staging directory produced by `scripts/pack.ps1 -StageOnly`. Staging runs dependency restores and rebuilds the production viewer. Run it separately from other builds and tests in this checkout. To reuse an existing stage, supply its directory under `artifacts/pack` and keep the matching `web/dist` with its notices.

```powershell
$stage = & ./scripts/pack.ps1 -StageOnly
& ./web/visual/run-editor-lab-desktop.ps1 -Workspace -Language -StageDirectory $stage.StageRoot -OutputDirectory web/visual/test-results/language-package
```

The launcher verifies the self-contained Windows payload against the published hosts, current Web build, freshly rendered offline guide, worker lock and notices. It checks the original inventory, copies the entire payload to an isolated portable directory, then verifies that copy before starting its own Deifinu executable in WebView2. Update checks are disabled and the profile is disposable. The staging directory stays unchanged. The output includes `desktop-viewer.json` and `desktop-distribution.json` with SHA-256 hashes, including the packaged guide files in the distribution inventory.

Omit `-Language` for the editing checks or replace it with `-Scenario large` for the normal performance run. Use separate output directories for each. Installation, update delivery and a physically disconnected machine remain separate checks.
