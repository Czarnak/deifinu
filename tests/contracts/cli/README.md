# Windows CLI compatibility checks

`commands.json` describes the command surface, including refusals. The process runner only executes
`offline` entries. Entries requiring a worker double, desktop, Live Link or installed prerequisites are
pending until their dedicated tests run. Do not point the suite at a running TIA project.

Use Node 24 and PowerShell 7 from the repository root. Start with a fresh, **private** output directory
for each invocation. Each CLI should be in a separate, stable directory with its complete matching
runtime. For the managed reference, use the Release app and CLI publish settings in
`scripts/pack.ps1`, merge the two into a fresh `current` directory with
`scripts/merge-published-hosts.ps1` and place an empty `.portable` file in the parent directory.
This keeps logs and installation activity outside the immutable payload. For a self-contained Rust
candidate, copy the release executable into its own fresh `current` directory and create
another empty `.portable` file in the parent of that directory. Use separate roots for
the two hosts so settings, logs, workspace cleanup and update coordination stay isolated.

```powershell
node --test tests/contracts/cli/contract.test.mjs tests/contracts/cli/faceplates.test.mjs
node tests/contracts/cli/run.mjs --reference $reference --out $capture
node tests/contracts/cli/run.mjs --reference $reference --candidate $candidate --out $comparison
node tests/contracts/cli/run.mjs --reference $reference --candidate $candidate --case help --case invalid-command --out $focused
node tests/contracts/cli/run.mjs --reference $reference --candidate $candidate --faceplates --out $faceplates
node tests/contracts/cli/run.mjs --reference $reference --candidate $candidate --samples 20 --out $measurements
```

Specify the actual executable paths. The runner invokes a managed DLL through `dotnet` and an EXE directly.
With no candidate it checks the reference twice. Each invocation gets a clean copy of the exact same
inputs at the same absolute path. A failure leaves its working directory and raw evidence in place.
Keep these local because output includes machine paths.

The report records installation, fixture and final file hashes. JSON responses are compared by value
including field presence, types and array order. Plain output and stderr must match exactly.
The only file normalization is the generation time in the new VCI bundle manifest.
The raw redirected streams are retained. The separate web producer and project suites exercise ZIP
contents and reopening across clients. Set `DEIFINU_REQUIRE_PRODUCER_CONTRACT=1` and
`DEIFINU_CONTRACT_CLI` to an explicit DLL or EXE for those suites.

The separate `--faceplates` workflow requires both portable installations and a new output directory
outside them. Use the managed `current/deifinu-cli.exe` with its matching `deifinu-cli.dll` or the DLL
itself as the reference. Use the Rust `current/deifinu-cli.exe` alone as the candidate. The runner checks
the portable markers, host roles and installation hashes. Omit `--case` and `--samples` in this mode.

It copies only the synthetic `tests/fixtures/producer-rdf/project` into the private workspace. One CLI
inspects the capture, the other registers with that exact token, then the first reopens the registry.
The runner reverses roles at the same absolute path because the registry path contributes to the token.
It compares inspection JSON, tokens, diagnostics, exit codes and file hashes in both directions. Cases
cover nested and full inspection, replay, changes to either the registry or capture, two conflicts
requiring explicit selections and a missing dependency. Incomplete captures must retain the parent
in the inspection report. A refusal must leave the entire working tree unchanged.

Benchmark mode measures the five marked commands at three sizes. The first run of each is kept
separate. Subsequent rounds alternate execution order and report the median, nearest-rank p95
and peak working set. Timing excludes staging, comparison and the PowerShell startup. Check
the output before interpreting timings. A short reference-only run is a baseline, not evidence
of a speedup.
