# Deifinu schemas (v0)

JSON Schemas (draft 2020-12) for the Deifinu bundle format. These files are the single source of
truth: the web app generates its TypeScript types and its validators from them
(`web/scripts/generate.mjs`, output in `web/src/generated/`, not committed).

`$id` base: `https://deifinu.dev/schema/v0/`. Cross-file references are relative
(`common.schema.json#/$defs/...`) so they resolve both against the `$id` and on disk.

| File                   | Describes                                                                    |
| ---------------------- | ---------------------------------------------------------------------------- |
| `common.schema.json`   | Shared `$defs`: `schemaVersion`, `cultureName`, `relativePath`, `semverLike` |
| `bundle.schema.json`   | The `bundle.json` manifest at the root of a `.deifinu` bundle folder         |
| `scenario.schema.json` | A scenario: a named set of simulated tag values                              |

Schemas for screens, faceplates and faceplate registry entries are added in milestone M1.

An example bundle that validates against these schemas lives in `examples/minimal.deifinu/`.
