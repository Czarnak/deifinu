# Deifinu schemas (v0)

JSON Schemas (draft 2020-12) for the Deifinu bundle format. These files are the single source of
truth: the web app generates its TypeScript types and its validators from them
(`web/scripts/generate.mjs`, output in `web/src/generated/`, not committed).

`$id` base: `https://deifinu.dev/schema/v0/`. Cross-file references are relative
(`common.schema.json#/$defs/...`) so they resolve both against the `$id` and on disk.

| File                      | Describes |
| ------------------------- | --------- |
| `common.schema.json`      | Shared versions, culture names, relative paths, and dotted versions |
| `bundle.schema.json`      | The `bundle.json` manifest at the root of a `.deifinu` bundle folder |
| `scenario.schema.json`    | A scenario containing named simulated tag values |
| `screen-view.schema.json` | Hierarchy, properties, and wireframe geometry for a 0.2 screen |

Version 0.2 bundles record TIA Portal V21.1 as their source and list verbatim inputs
under `contents.sources`. Each screen view points to its original workspace-relative
path. The bundle includes that file at `source/<workspace-relative-path>`.
Screen coordinate values are measured in pixels. Geometry coordinates and points
are relative to the screen. Child array order records the order encountered in the
source.

Version 0.1 manifests and scenario files remain supported. The screen view schema
applies to version 0.2 manifests.

An example bundle that validates against these schemas lives in `examples/minimal.deifinu/`.
