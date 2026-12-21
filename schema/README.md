# Deifinu schemas (v0)

JSON Schemas (draft 2020-12) for the Deifinu bundle format. These files are the single source of
truth: the web app generates its TypeScript types and its validators from them
(`web/scripts/generate.mjs`, output in `web/src/generated/`, not committed).

Schema IDs start with `https://czarnak.github.io/deifinu/schema/v0/`. Cross-file references are relative
(`common.schema.json#/$defs/...`) so they resolve both against the `$id` and on disk.

| File                                | Describes |
| ----------------------------------- | --------- |
| `common.schema.json`                | Shared versions, culture names, relative paths, and dotted versions |
| `bundle.schema.json`                | The `bundle.json` manifest at the root of a `.deifinu` bundle folder |
| `scenario.schema.json`              | A scenario containing named simulated tag values |
| `screen-view.schema.json`           | Hierarchy, properties, and wireframe geometry for a 0.2 screen |
| `graphics.schema.json`              | Project graphic names, assets, source details and diagnostics |
| `lists.schema.json`                 | Text and graphic lists with ordered entries and optional defaults |
| `faceplate-definition.schema.json`  | A decoded faceplate definition, copied verbatim from the registry into a VCI session bundle |
| `inventory-report.schema.json`      | The `reports/inventory.json` selection, diagnostics and resource coverage of a VCI session |

Version 0.2 bundles record TIA Portal V21.1 as their source and list verbatim inputs
under `contents.sources`. Each screen view points to its original workspace-relative
path. The bundle includes that file at `source/<workspace-relative-path>`.
Screen coordinate values are measured in pixels. Geometry coordinates and points
are relative to the screen. Child array order records the order encountered in the
source.

Version 0.3 uses the same screen view and adds `contents.graphics`, which points to
`graphics/index.json`. Every entry references a PNG or SVG in `graphics/` and carries
the exact project name when available, the compile-local ID, dimensions when known,
byte count and SHA-256 digest. The index's `source` records how the assets were obtained.
Entries with a null name remain in the bundle and can be inspected by ID. The optional
inventory report records written, named, unnamed and skipped image counts.

Version 0.4 adds `contents.lists` pointing to `lists/index.json`. The two maps in the
index hold text and graphic lists by project name when available, or a compile-local
key. Compiled lists record their collection and element IDs as `objectId` and `id`.
Unqualified fallback keys use `list-<id>`, and keys for elements whose IDs repeat
use `list-<objectId>-<id>`. Values and inclusive ranges are evaluated in entry order.
The format also represents bit and bit-number lists. Default entries have the same
text or graphic payload as regular entries. Text payloads hold translations by
culture, and graphic payloads use the project name or a compile-local `graphic-<id>`.

CLI and desktop exports ordinarily use bundle format 0.5. The manifest includes V21.1
source information, a source inventory, and `producer` with the Deifinu product
name and version. Graphics and lists are independently optional. The lists
index uses format 0.4. Legacy bundle formats 0.1–0.4 remain readable. Archive
script authorization still requires user consent or a verified desktop receipt.

The opt-in native RDF path uses bundle format 0.6 when packaging nested faceplates
or verified list remappings. A faceplate reference's optional `children` entries
identify canonical container element IDs and pin each child by type, exact version,
content hash and bundle-relative definition path. Optional `listRemappings`
associate the definition's text or graphic list references with verified equivalent
references in the bundle's list index. The manifest carries these per-export links
while the packaged definition keeps its original bytes. The viewer resolves every
nested link from the bundle.

Scenarios have their own format versions. A tag-only save from bundle formats
0.1–0.4 retains its legacy version. A tag-only save from bundle formats 0.5–0.6 uses
scenario format 0.4. Guarded faceplate overrides use scenario format 0.5. An
explicit simulated user or logout uses scenario format 0.6, including guarded
overrides when present. The `instances` list identifies each placement by the
root screen source path and the ordered container item IDs and target paths
through embedded screens and faceplates.
`contentHashes` holds the SHA-256 digest of each corresponding projection or
faceplate definition file, keyed by its bundle-relative path. This makes replay
specific to the original definitions even when a later export reuses item IDs.
Saving a scenario reports any faceplate-local overrides it omits from windows
that target another HMI device. Device and supported faceplate values are saved.
Existing scenario files can continue to use their original version.

An example bundle that validates against these schemas lives in `examples/minimal.deifinu/`.
`examples/render-demo.deifinu/` includes synthetic project graphics and lists.
