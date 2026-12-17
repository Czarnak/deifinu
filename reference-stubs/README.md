# Source-owned Openness compile references

<!-- Adapted from tia-portal-mcp (MIT, same author): reference-stubs/README.md -->
<!-- Upstream: https://github.com/Czarnak/tia-portal-mcp -->

These net48 projects contain Deifinu's declarations for the TIA Portal V21.1 Openness surface that its worker
compiles against. They let CI and contributors without TIA Portal build the worker. The generated reference
assemblies contain no Siemens implementation code and are excluded from distributions. Placeholder members
throw `NotSupportedException`. Live integration loads the Openness assemblies installed with TIA Portal.

Every declared member was checked against the installed V21.1 assemblies
(`C:\Program Files\Siemens\Automation\Portal V21.1\PublicAPI\V21.1\net48`): by their API documentation
(`Siemens.Engineering.*.xml`), by building the worker against the real assemblies, and, for a property type, by a
scratch compile whose error message names the type. Add a member only after checking it the same way; never guess a
name or a signature.

| Assembly                           | Declared surface                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Siemens.Engineering.Base`         | `TiaPortal` (`GetProcesses()`, `Projects`), `TiaPortalProcess` (`Id`, `Mode`, `ProjectPath`, `InstalledSoftware`, `Attach()`), `TiaPortalProduct`, `TiaPortalMode`, `Project`/`ProjectBase` (devices, device groups, `IsModified`, `Name`, `Path`), `HW` devices, device items and groups, `SoftwareContainer`, and the exceptions the live session maps (`EngineeringSecurityException`, `EngineeringObjectDisposedException`, `NonRecoverableException`) |
| `Siemens.Engineering.WinCCUnified` | `HmiSoftware` (`Screens`, `ScreenGroups`, `TagTables`, `TagTableGroups`, `Scripts`), `HmiScreen` (`Export`), `HmiScreenGroup`, `HmiTagTable`, `HmiTagTableGroup`, `HmiTagComposition` (`Export`), `HmiScriptModuleComposition` (`Export`) and their compositions                                                                                                                                                                                           |

Assembly identity is `Siemens.Engineering.Base` / `Siemens.Engineering.WinCCUnified`, version 21.1.0.0,
public-key token `29bfe5fdf4ba5d3b`. `Siemens.Engineering.PublicKey.snk` contains the public-only strong-name key
extracted from installed V21.1 assembly metadata. It establishes assembly identity only and cannot sign any code.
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

Use `/p:UseTiaPortalReferenceStubs=true` to build the worker against `ref/`. To build against the installed V21.1
assemblies, use `/p:UseTiaPortalReferenceStubs=false`. Set `TiaPortalV21_1Dir` if the installation's net48 API
directory differs from `C:\Program Files\Siemens\Automation\Portal V21.1\PublicAPI\V21.1\net48`.
