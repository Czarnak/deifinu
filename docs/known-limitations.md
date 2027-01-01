# Known limitations

## What has been checked

| Area | Evidence and limits |
| --- | --- |
| Offline reading | Archived Saved compiles include Unified PC Runtime targets 21.0.1.0 and 21.1.0.0 and Unified Basic panel target 21.0.1.0. Comparisons cover selected graphics, list entries and faceplate fields. Synthetic fixtures exercise additional cases. |
| Live engineering | Checks in TIA Portal V21.1 cover attachment, selected reads and reviewed imports on test projects. The editor targets Unified PC Runtime V21.1. Some objects or properties remain locked. |
| Simulation | Selected screen exports have been replayed in Deifinu and compared with WinCC Unified V21.1 simulation. Differences are listed below. Script diagnostics check the captured code and available definitions. |
| Target hardware | Full Runtime behavior remains unverified for both PC target versions. No physical Unified Basic or Comfort panel model has independent qualification for this release. Check each intended device, software version and workflow before commissioning. |

## Saved compiled resources

- **Supported layouts.** The reader accepts the observed layouts for device identity, neutral graphics, text and graphic lists, and mapped faceplate records. A recording that establishes field correctness still needs matching dependencies and a trace to establish Runtime behavior. Device qualification is tracked per Unified PC target version or panel model and version. [RDF catalog coverage](architecture.md#rdf-catalog-coverage)
- **Graphics.** The reader projects validated neutral PNG and SVG images. Image variants stored in language-specific libraries and other image formats are unsupported. Missing graphics required by the selection appear in the export or preview diagnostics.
- **Active projects.** Inspection requires a stable, readable saved compile. TIA Portal may keep its project file open for writing. An exclusive lock or changed input requires a new read. Unsaved engineering changes are outside the capture.
- **Compiled faceplates.** Registration can succeed with simulation warnings. The viewer displays values without propagating compiled tag quality and cannot write back through compiled bidirectional bindings. Affected process values are read-only. The simulator cannot verify WinCC authorizations, so it disables interaction with protected objects and their contents. Successful registration alone establishes neither Runtime behavior nor panel compatibility.
- **Partial preview.** A required dependency gap blocks bundle export. The desktop can open a marked incomplete preview after you review the omissions and opt in. A mismatched device or an unreadable root catalog blocks this option.
- **Record and input limits.** The reader enforces bounded file sizes, table counts, nesting depth and elapsed time. Variant layouts and records without a mapping can result in missing or unavailable behavior. [Reader and bundle boundaries](architecture.md#reader-and-bundle-boundaries)

## Dynamizations and rendering

- **Screen boundaries.** Advice uses the authored geometry that Deifinu can resolve. A script or binding
  can change the visible result during simulation. Missing dimensions or unresolved transforms can prevent
  a reliable repair. An overlap reported after moving an imported object compares bounding boxes, so the
  painted shapes may still be separate.
- **Simulation inspection.** The diagnostic view covers one additional screen on each side. Runtime
  coordinates can go farther. The outlier list uses authored positions. Deifinu's regression tests
  cover clipping and off-screen monitoring with synthetic projects. Input and trigger behavior across
  Unified panels remains unverified.

- **Doubled quotes in string expressions.** In the tested expression, Deifinu matched a tag value of `q"q`, while WinCC left the match inactive.
- **Dashed borders.** At a border width of 3, the tested rectangle used a dash length of 4 and a gap of 3 in Deifinu. WinCC used a dash length of 9 and a gap of 3. Comparisons at other widths and for other closed shapes and border styles remain open.
- **Unmatched ranges.** Deifinu uses the configured default when a non-empty range table has no matching row. The WinCC fixture used the same color for that default and the item's static fill, so the observed color could come from either source. WinCC behavior in this case still needs a fixture with distinct colors.
- **Bad tag quality.** Deifinu displays these items without the hatching WinCC uses to signal bad tag quality.
- **PC Runtime defaults.** The inspector has measured defaults for Basic and Comfort panels. PC Runtime defaults remain unverified.

## Scripts and tag simulation

- **Tag set errors.** Deifinu scripts can write through a tag set. Reading `TagSet.LastError` raises an unsupported property error, even when the writes have already succeeded. `TagSet.WriteAsync` is deferred.
- **Tag operation status codes.** In the extended tag operation probes, WinCC returned `2148545517` for range errors, `2148545518` for missing tags, and `2148545551` for failed system-function conversions. Scripts in Deifinu can receive different status codes for those cases.
- **Trigger scheduling.** Deifinu coalesces pending runs of each tag trigger, so several writes within a batch can yield only the final value in a trigger run. WinCC can schedule a run for each write, which can change trace counts and ordering. Automatic scripts in Deifinu also track reads through helpers and computed tag names. The isolated changes to those tags reran the observed Deifinu calculations and left the observed WinCC calculations idle.
