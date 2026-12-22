# Unified script editor acceptance · S1

Run from the repository root with Node 24, the Web and visual packages installed, and Playwright's Chromium available.

```powershell
npm --prefix web run build
node web/visual/script-editing.mjs --output priv/acceptance/js-s1
```

The runner starts a temporary Vite preview of `web/dist` on loopback port 4861. Add `--theme light` or `--theme dark` to investigate one theme. Each case produces screenshots and a JSON report. A failed check exits nonzero and writes a failure screenshot when possible.

## Desktop

On Windows with WebView2, PowerShell 7.3 or later and .NET 10, use the same Web build and run the following command.

```powershell
pwsh -NoProfile -File web/visual/run-editor-lab-desktop.ps1 -Workspace -OutputDirectory priv/acceptance/js-s1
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
