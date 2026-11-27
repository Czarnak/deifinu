# Source-owned Openness compile references

<!-- Adapted from tia-portal-mcp (MIT, same author): reference-stubs/README.md -->

These net48 projects declare only the TIA Portal V21 Openness surface that the Deifinu worker compiles against.
They let CI and contributors without TIA Portal build the worker. The generated reference assemblies are
compile-only: never load them at runtime and never ship them. Placeholder members throw `NotSupportedException`;
they contain no Siemens implementation code and prove nothing about runtime behaviour.

Every declared member was checked by reflection against the installed V21 assemblies
(`C:\Program Files\Siemens\Automation\Portal V21\PublicAPI\V21\net48`). Add a member only after checking it the
same way; never guess a name or a signature.

| Assembly | Declared surface |
| --- | --- |
| `Siemens.Engineering.Base` | `TiaPortal.GetProcesses()`, `TiaPortalProcess.Id`, `.Mode`, `.ProjectPath`, `TiaPortalMode` |
| `Siemens.Engineering.WinCCUnified` | identity only (no types yet; M1 adds the screen surface) |

Assembly identity is `Siemens.Engineering.Base` / `Siemens.Engineering.WinCCUnified`, version 21.0.0.0,
public-key token `29bfe5fdf4ba5d3b`. `Siemens.Engineering.PublicKey.snk` contains the public-only strong-name key
extracted from installed V21 assembly metadata. It establishes assembly identity only and cannot sign any code.
No private signing key is present.

Release builds are deterministic, path-mapped, delay-signed and contain no PDB. Provenance is recorded as
`AssemblyMetadata` `StubOrigin=Deifinu` and `StubSourceHash`. Direct developer builds stamp `unverified`; the
verifier supplies the canonical source hash (SHA-256 over the stub sources with line endings normalised to LF, so
the hash is the same for CRLF and LF checkouts).

```powershell
# Build the stubs
dotnet build reference-stubs/Deifinu.ReferenceStubs.slnx -c Release
# Check that the committed ref/*.dll match the stub sources
pwsh -NoProfile -File scripts/verify-reference-stubs.ps1 -Configuration Release
# After changing a stub source: regenerate and replace ref/*.dll
pwsh -NoProfile -File scripts/verify-reference-stubs.ps1 -Configuration Release -Update
```

The worker uses `ref/` when built with `/p:UseTiaPortalReferenceStubs=true`, and the installed V21 assemblies
otherwise (`TiaPortalV21Dir`, default `C:\Program Files\Siemens\Automation\Portal V21\PublicAPI\V21\net48`).
