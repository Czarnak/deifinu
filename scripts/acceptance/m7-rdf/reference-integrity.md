# RDF reference integrity

Use [reference_manifest.py](reference_manifest.py) to check the inputs to an
[RDF comparison](comparison.md). Keep source archives, expectations, traces and reports outside
the tracked tree. Record the manifest's SHA-256 alongside each result so subsequent runs can
identify the same cases and evidence.

| Classification | Evidence required |
| --- | --- |
| `field-comparison` | Verified source and an independent field expectation. An older projection can be used if the paired source is verified. |
| `complete-offline-behavior` | Verified source, all dependencies and an independent expectation from the same snapshot. A matching source file alone cannot establish that the resource libraries match. |
| `parse-only` | Verified source and any other required inputs. This classification establishes no field or behavior comparison. |

The UTF-8 JSON manifest has `format_version` 1 and a `cases` object keyed by case ID.
Each case has a `source` identity with `type`, `version` and `sha256`, a `files` object keyed
by role and an `assertions` array. The source digest must match `files.source.sha256`. Each
file entry records its `root` (`acceptance` or `projects`), a relative `path` with forward slashes
and a lowercase SHA-256 digest. Use an `unavailable` entry for missing evidence.

Each assertion identifies its `classification`, `required_files` roles and, for comparisons,
its `expectation` role. Behavioral assertions also need a common `snapshot` on the assertion and
every referenced file. The [synthetic cases](test_reference_manifest.py) exercise swapped
libraries, missing evidence, mixed snapshots and expectations that duplicate the input.

## Verify the reference evidence

Run the independently authored integrity tests from the repository root.

```powershell
python -B -m unittest discover -s scripts/acceptance/m7-rdf -p test_reference_manifest.py
```

To check your field evidence, specify the manifest and the two local directories used to
resolve relative paths. For a different classification, change the last argument.

```powershell
$manifest = Read-Host 'Path to the reference manifest'
$evidenceRoot = Read-Host 'Path to the acceptance evidence directory'
$projectRoot = Read-Host 'Path to the projects directory'
python -B scripts/acceptance/m7-rdf/reference_manifest.py `
  $manifest --acceptance $evidenceRoot --projects $projectRoot `
  --classification field-comparison
```

Exit 0 means the selected assertions are eligible for their checks. Run the corresponding
comparison to establish equality or behavior. Exit 1 can mean the filter selected no assertions
or the summary contains evidence gaps. Inspect `assertions` and `gaps` before proceeding.
Record each unresolved reference or diagnostic and its impact on the comparison.
