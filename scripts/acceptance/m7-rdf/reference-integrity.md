# M7 private reference integrity

The frozen S1a manifest assigns each assertion to field comparison, complete offline behavior, or parse-only observation. Its artifact records carry SHA-256 digests, snapshot provenance, and relative paths under private acceptance and project roots. Historical metadata that could not be established is marked unavailable. An S8–S16 supplement must identify the frozen manifest by digest and link new evidence to its stable case IDs.

| Cohort | Frozen result |
| --- | --- |
| Historical industrial faceplates | All 57 archived XML files matched distinct registry XML files by SHA-256. The matching registry entries retain 57 definitions, 57 selections, and 163 adjacent graphics. |
| Current industrial faceplates | 49 of the 57 archived RDF files matched by SHA-256 among the 59 current RDF files. The current identification and image libraries differ from the archive and cannot supply its missing inputs. |
| Lab faceplates | All ten current faceplate RDF files matched their earlier capture inputs by SHA-256. Archived XML and legacy JSON remain paired with those inputs. |
| Field evidence | 67 faceplate assertions plus six graphics or list assertions are eligible for independent field comparisons. |
| Offline behavior | All 67 archived faceplate behavior assertions have evidence gaps. Historical capture manifests or resource libraries and independent traces are missing. |
| Parse-only | Seven saved snapshot inventories retain inputs for replay. Four panel inventories lack independent graphics and list references. |

The manifest tracks all 12 unresolved references in six lab captures and all 42 diagnostics in ten industrial definitions. The industrial cohort includes 30 tag, six ID, and six converter diagnostics. S16 must give each diagnostic an expected disposition, compare it with new evidence where available, and record its impact on completeness. List modes, signed bounds, genuinely differing lower-bound candidates, localization, and independent offline traces remain in the private comparison queue. The held-out type stays reserved for acceptance.

## Verify the reference evidence

Run the independently authored integrity tests from the repository root.

```powershell
python -B -m unittest discover -s scripts/acceptance/m7-rdf -p test_reference_manifest.py
```

In the private evidence workspace, recheck the frozen cohort and verify the field evidence before running an output comparison.

```powershell
python -B priv/acceptance/m7-stage-0/freeze_references.py --check
python -B scripts/acceptance/m7-rdf/reference_manifest.py `
  priv/acceptance/m7-stage-0/reference-manifest.json `
  --acceptance priv/acceptance --projects ../TIA_Projects `
  --classification field-comparison
```

An eligible assertion has the indexed inputs needed to attempt its check. Equality or behavioral acceptance comes from running the corresponding comparison. A field assertion can use an older independent reference when the paired source is verified. Complete offline behavior requires verified artifacts from the same snapshot, including an independently authored expectation whose digest differs from its inputs. Swapping two resource libraries triggers digest differences while the faceplate source stays identical. A removed expectation reports an explicit gap. The behavior-only preflight currently exits with a failure status and counts all 67 blocked assertions.
