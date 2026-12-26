# Deifinu guide

Choose **Open example** and select the **Dynamics** screen. Change **Scenario** from **All OK** to
**Faulted** to see how tag values change the display. The desktop example works offline without
Siemens software or project files.

**Save scenario** keeps values you enter explicitly, including `false` and `0` on device and
faceplate tags. When a scenario omits a tag, Deifinu restores its start value. A configured
start or an explicit value can run a tag trigger on load. A tag with only an implicit default
waits for input. **Reset to start values** clears the scenario inputs.

- [Install, update and remove Deifinu](installation.md)
- [Try the built-in example](installation.md#try-the-built-in-example)
- [Open bundles and compiled captures offline](installation.md#open-a-bundle-offline)
- [Review and register compiled faceplates](troubleshooting.md#review-and-register-compiled-faceplates)
- [Edit WinCC Unified projects in the desktop app](screen-editor.md)
- [Write and check Unified JavaScript](scripts.md)
- [Unified API reference](script-reference.md)
- [Script diagnostic reference](script-diagnostics.md)
- [Edit WinCC Unified screens with the CLI](screen-editor-cli.md)
- [Troubleshooting](troubleshooting.md)
