# Native desktop parity with Deifinu Web

The native desktop opens the same bundles as the web viewer and keeps edits in
retained SIMATIC SD sources. The browser build remains a supported React client.
The native preview uses egui, Rust and an isolated QuickJS process for approved
project scripts. It can run without Node.js, a webview or a Siemens installation.

## What the offline tests cover

| Workflow | Native behavior and evidence |
| --- | --- |
| Open and export | Folder and ZIP bundles, VCI selections, dependencies, reviewed registry captures, explicit offline Saved pairing and [automatic live matching](src/rdf/live.rs). The [producer contract](../web/test/producerBundle.contract.test.ts) reopens native output in the web loader. It checks localized lists, image identities, missing resources and exact nested versions. |
| Inspect a screen | Screen and object search, wireframe, hidden outlines, view overrides, localized properties, issue lists, references, local screenshot overlay, PNG and scene export. The [scene comparison](../web/test/nativeScene.ts) checks both demo scenarios across five screens. It compares paint order, visibility, operability, untransformed root bounds, group offsets and selected binding results. |
| Simulate input | Device-specific tag trees, arrays, structure leaves, start values and explicit inputs, simulated users, scenarios, write history and local faceplate inputs. See [tag tests](src/bundle/tags.rs) and [input tests](src/desktop/scripts/tests/input_events.rs). |
| Run scripts | Explicit approval per run, bounded calls, callbacks, traces, event lists, properties, tag triggers, mounted window navigation and popup lifecycle. The [API inventory](src/desktop/scripts/inventory.rs) inspects retained modules without running code. The [executable test](tests/scripts.rs) exercises the actual child-process pipe, including unavailable host APIs. |
| Edit objects | Direct draft gestures, single-placement faceplate and window selection, toolbox and layers, multi-selection, geometry, reusable object series, supported common and localized fields, direct bindings and converters. The [editor contract](../web/test/nativeEditor.contract.test.ts) compares the item catalogue and representative edit results. |
| Edit scripts | Local drafts, read-only comparisons of applied and kept exports, conditional property checks, symbol navigation, API help, signature hints, scoped completion, check profiles and proposed fixes. Editing cannot run project JavaScript. See the [editor tests](src/desktop/script_edit/assist_tests.rs). |
| Review and save | Draft undo and redo, guarded recovery and save, reviewed disk conflict choices, opt-in local CLI edits, ZIP export and editable project restoration. See [external change tests](src/desktop/disk.rs) and [link tests](src/link/tests.rs). |
| Prepare for TIA | Compare saved packages to a fresh folder export. Review individual changes, prepare a manual handoff and compare a readback. The [handoff tests](src/editor/handoff/tests.rs) use synthetic inputs. |
| Local help | Offline guide search, local system checks, copied diagnostics, theme preference, license and packaged dependency notices. See the [support tests](src/desktop/support.rs). |

## Differences to keep in mind

- Scene tests compare the evaluated model. [Raster tests](tests/browser_snapshots.rs)
  compare flat areas in four browser snapshots and straight arrow strokes in
  a fifth. Slider tests cover held keys, stationary clicks and separate values
  for repeated placements. Desktop and browser fonts, line
  breaking, device scaling, animations and anti-aliasing can differ. The browser
  screenshot jobs exercise the web renderer. Check native rendering on the
  actual operating systems and target displays.
- Native JavaScript assistance is advisory. Full TypeScript language-service
  inference, arbitrary computed names and cross-draft refactoring remain gaps.
  Project scripts must be approved again for each run. There is no stored trust.
- Popup switching and background processing are separate choices for a run.
  At most four popups can open. Each script call runs to completion before the
  next. Inactive screens cannot navigate, change language or request login.
  Scheduling and input focus can differ from a browser or panel.
- A decoded structure can be available for inspection even when no compatible
  writable scalar or assignable internal structure exists. Unsupported raw RDF
  layouts, standalone scripted dynamization and unresolved dependencies can
  prevent capture. Verify new encodings with representative exports.
- The object comparison supports property and geometry edits on uniquely named
  items, including children of one stable group. It preserves sibling reorders
  made only on disk. Changed parents, types, names, shared companions or
  truncated history can require package review or a separate draft export.
- The native package is an unsigned, offline preview. Browser storage and
  downloads are browser features. The Windows host still owns its updater,
  signed distribution and direct import workflow. No automatic uploads or
  update checks are part of the native preview.

## Verification requiring Siemens software

Follow the [live verification checklist](VERIFY-TIA.md) on Windows with the
pinned worker and a disposable project. Check Openness discovery, permissions,
project and device matching, cancellation, detach and complete VCI capture.
Compare a known compile and a new export. Have a person review any import,
then verify readback, compile results and behavior in Unified Runtime or on
a panel. Keep private captures out of source control.

Native live capture is read-only. A draft, a successful comparison and a
manual handoff cannot authorize a Portal write. [Synthetic captures](src/worker/capture/tests.rs)
exercise Saved discovery, identity checks and input changes. Verify matching
with real project layouts, Windows file sharing and representative faceplates
on the target machine. Direct import remains in the Windows host.

## Reproduce the offline checks

Run the following from the repository root with Rust, Node.js 24 and the
prerequisites in the [build guide](README.md#build-and-launch). On Windows
use the corresponding PowerShell environment assignment and executable suffix.

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo build --locked --workspace
cargo test --locked --workspace
cargo test --locked --no-default-features
python3 scripts/test-rust-package.py --profile debug
npm --prefix web ci
DEIFINU_RUST_CLI="$PWD/target/debug/deifinu-cli" npm --prefix web test
npm --prefix web run typecheck
npm --prefix web run lint
npm --prefix web run build
```

The Windows reference-stub job separately exercises the .NET producer. A
passing stub build does not verify a live installation.
