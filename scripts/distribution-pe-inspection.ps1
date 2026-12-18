function Get-DistributionAttributeType {
    param([Reflection.Metadata.MetadataReader]$Reader, [Reflection.Metadata.EntityHandle]$Constructor)

    switch ($Constructor.Kind) {
        MemberReference {
            $member = $Reader.GetMemberReference([Reflection.Metadata.MemberReferenceHandle]$Constructor)
            $declaringType = $member.Parent
        }
        MethodDefinition {
            $method = $Reader.GetMethodDefinition([Reflection.Metadata.MethodDefinitionHandle]$Constructor)
            $declaringType = [Reflection.Metadata.EntityHandle]$method.GetDeclaringType()
        }
        default { return }
    }

    switch ($declaringType.Kind) {
        TypeReference { $type = $Reader.GetTypeReference([Reflection.Metadata.TypeReferenceHandle]$declaringType) }
        TypeDefinition { $type = $Reader.GetTypeDefinition([Reflection.Metadata.TypeDefinitionHandle]$declaringType) }
        default { return }
    }
    return $Reader.GetString($type.Namespace) + '.' + $Reader.GetString($type.Name)
}

function Assert-DistributionBinary {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$RelativePath
    )

    $rejection = $null
    try {
        $stream = [IO.File]::OpenRead($Path)
        try {
            # Inspect PE files by signature so changing an extension cannot hide an assembly.
            if ($stream.ReadByte() -ne 0x4d -or $stream.ReadByte() -ne 0x5a) { return }
            $stream.Position = 0
            $pe = [Reflection.PortableExecutable.PEReader]::new(
                $stream, [Reflection.PortableExecutable.PEStreamOptions]::LeaveOpen)
            try {
                # PowerShell can suppress exceptions from a property getter. Invoke it explicitly to reject invalid PE files.
                if (-not $pe.get_HasMetadata()) { return }
                $reader = [Reflection.Metadata.PEReaderExtensions]::GetMetadataReader($pe)
                if (-not $reader.IsAssembly) { return }
                $assembly = $reader.GetAssemblyDefinition()
                foreach ($handle in $assembly.GetCustomAttributes()) {
                    $attribute = $reader.GetCustomAttribute($handle)
                    $attributeType = Get-DistributionAttributeType $reader $attribute.Constructor
                    if ($attributeType -ceq 'System.Runtime.CompilerServices.ReferenceAssemblyAttribute') {
                        $rejection = 'compile-only reference assembly'
                        break
                    }
                    if ($attributeType -cne 'System.Reflection.AssemblyMetadataAttribute') { continue }
                    $blob = $reader.GetBlobReader($attribute.Value)
                    if ($blob.ReadUInt16() -ne 1) { throw 'Invalid AssemblyMetadata attribute.' }
                if ($blob.ReadSerializedString() -cin @('StubOrigin', 'StubSourceHash')) {
                        $rejection = 'reference stub metadata'
                        break
                    }
                }

                $name = $reader.GetString($assembly.Name)
                if ($null -eq $rejection -and $name.StartsWith('Siemens.', [StringComparison]::OrdinalIgnoreCase)) {
                    $rejection = 'Siemens assembly identity'
                }
            } finally {
                $pe.Dispose()
            }
        } finally {
            $stream.Dispose()
        }
    } catch {
        throw "Could not inspect distribution file '$RelativePath' for PE metadata."
    }

    if ($null -ne $rejection) { throw "Forbidden $rejection in distribution file '$RelativePath'." }
}
