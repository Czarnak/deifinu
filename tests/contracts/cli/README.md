# Windows CLI compatibility checks

`commands.json` describes the command surface, including refusals. The process runner only executes
`offline` entries. Entries requiring a worker double, desktop or installed prerequisites are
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

## Required Windows comparison before the switch

Follow the Windows job in `.github/workflows/ci.yml`. Record each host immediately after
its own Release build in a fresh directory, using the same full Git revision. For example,
after installing web dependencies and building the web app and reference stubs, run

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$revision = git rev-parse HEAD
$builds = (New-Item -ItemType Directory priv/cli-builds).FullName
cargo build --locked --workspace --release
node tests/contracts/cli/identity.mjs record --role candidate --revision $revision --exe target/release/deifinu-cli.exe --out "$builds/candidate-build.json"
dotnet build Deifinu.slnx -c Release /p:UseTiaPortalReferenceStubs=true
node tests/contracts/cli/identity.mjs record --role reference --revision $revision --exe src/Deifinu.Cli/bin/Release/net10.0-windows/deifinu-cli.exe --out "$builds/reference-build.json"
node --test tests/contracts/cli/contract.test.mjs tests/contracts/cli/faceplates.test.mjs tests/contracts/cli/identity.test.mjs
./tests/contracts/Test-CliContracts.ps1 -BuildDirectory $builds -ReportDirectory priv/cli-reports
```

The script copies each build to a fresh portable root without a worker. It compares
the runner, .NET process and web invocation paths and SHA-256 digests with both
original builds, including the managed host's sibling assembly. Each faceplate
report identifies the reader and writer. The two desktop RDF tests in each run
are independent desktop baselines. They do not invoke either CLI. Keep the
temporary work directory until verification finishes. It holds the raw evidence.

* `command-inventory.json` covers the command ledger independently of the managed parser.
  `process-cases.json` lists the exact required xUnit cases. Review inventory changes
  with the tests. Both executions must pass every case exactly once.
* Editor operations, screen files, handoffs, the desktop project bridge and the
  faceplate capture now cross the executable boundary. The independent build
  uses `/p:ManagedCliReference=false` and runs the full remaining .NET suite with
  the candidate. The normal build retains managed parser, injected writer,
  single-read and worker tests during migration.
* The Rust worker fixture exercises failed list capture. Rust command and startup
  tests cover parsing, publication and refusal paths. The desktop import tests use
  the web verifier directly. The web suites compare producer bundles, project
  changes and import verification against each explicit CLI.
