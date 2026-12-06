# Deifinu schemas (v0)

JSON Schemas (draft 2020-12) for the Deifinu bundle format. These files are the single source of
truth: the web app generates its TypeScript types and its validators from them
(`web/scripts/generate.mjs`, output in `web/src/generated/`, not committed).

`$id` base: `https://deifinu.dev/schema/v0/`. Cross-file references are relative
(`common.schema.json#/$defs/...`) so they resolve both against the `$id` and on disk.

| File                                | Describes |
| ----------------------------------- | --------- |
| `common.schema.json`                | Shared versions, culture names, relative paths, and dotted versions |
| `bundle.schema.json`                | The `bundle.json` manifest at the root of a `.deifinu` bundle folder |
| `scenario.schema.json`              | A scenario containing named simulated tag values |
| `screen-view.schema.json`           | Hierarchy, properties, and wireframe geometry for a 0.2 screen |
| `graphics.schema.json`              | Project graphic names, assets, source details and diagnostics for a 0.3 bundle |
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

Version 0.1 manifests remain supported. Bundles without a compiled graphics source
continue to use schema 0.2. A scenario file may state any version the manifest accepts;
the scenario format is the same in all of them.

An example bundle that validates against these schemas lives in `examples/minimal.deifinu/`.
`examples/render-demo.deifinu/` includes two synthetic project graphics and the schema 0.3 index.
