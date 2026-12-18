function Read-PackageIdentity([IO.Compression.ZipArchiveEntry]$Entry) {
    if ($null -eq $Entry -or $Entry.Length -eq 0 -or $Entry.Length -gt 1MB) {
        throw 'The predecessor manifest is missing or oversized.'
    }
    $stream = $Entry.Open()
    try {
        $settings = [Xml.XmlReaderSettings]::new()
        $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
        $settings.MaxCharactersInDocument = 1MB
        $reader = [Xml.XmlReader]::Create($stream, $settings)
        try {
            $document = [Xml.XmlDocument]::new()
            $document.XmlResolver = $null
            $document.Load($reader)
            return ,$document
        } finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
}

function Confirm-PredecessorPackage([string]$Package, [string]$Version, [string]$Channel) {
    $archive = [IO.Compression.ZipFile]::OpenRead($Package)
    try {
        $entries = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        foreach ($entry in $archive.Entries) {
            $path = $entry.FullName.TrimEnd('/')
            $mode = ($entry.ExternalAttributes -shr 16) -band 0xF000
            if ($path -match '(^|/)(?:\.{1,2}|)(?:/|$)|[<>:"\\|?*\p{Cc}\p{Cf}]|[ .](?:/|$)' -or
                $path -match '(?i)(?:^|/)(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:[./]|$)' -or
                $mode -eq 0xA000 -or ($entry.ExternalAttributes -band 0x400) -or -not $entries.Add($path)) {
                throw 'The predecessor full package has an unsafe or duplicate entry.'
            }
        }
        $nuspec = $archive.GetEntry('DeifinuDesktop.nuspec')
        $payloadManifest = $archive.GetEntry('lib/app/sq.version')
        $document = Read-PackageIdentity $nuspec
        $appDocument = Read-PackageIdentity $payloadManifest
        foreach ($item in $document, $appDocument) {
            $metadata = $item.SelectSingleNode("/*[local-name()='package']/*[local-name()='metadata']")
            if ($null -eq $metadata) { throw 'The predecessor has no package metadata.' }
            $fields = @{}
            foreach ($node in $metadata.ChildNodes) {
                if ($node.NodeType -ne [Xml.XmlNodeType]::Element) { continue }
                if ($fields.ContainsKey($node.LocalName)) { throw 'The predecessor has duplicate manifest fields.' }
                $fields.Add($node.LocalName, $node.InnerText)
            }
            if ($fields['id'] -cne 'DeifinuDesktop' -or $fields['channel'] -cne $Channel -or
                $fields['rid'] -cne 'win-x64' -or $fields['machineArchitecture'] -cne 'x64' -or
                $fields['mainExe'] -cne 'Deifinu.exe' -or $fields['os'] -cne 'win') {
                throw 'The predecessor must target the same Deifinu product, channel and Windows x64 runtime.'
            }
            try { $prior = [System.Management.Automation.SemanticVersion]::new($fields['version']) }
            catch { throw 'The predecessor has an invalid package version.' }
            $priorChannel = if ($prior.PreReleaseLabel) { 'beta' } else { 'stable' }
            if ($priorChannel -cne $Channel -or $prior.BuildLabel -or
                $prior -ge [System.Management.Automation.SemanticVersion]::new($Version) -or
                $fields['version'] -cne $prior.ToString() -or
                [IO.Path]::GetFileName($Package) -cne "DeifinuDesktop-$prior-$Channel-full.nupkg") {
                throw 'The predecessor must be an older full package with the canonical filename.'
            }
        }
        if ($null -eq $archive.GetEntry('lib/app/Deifinu.exe') -or $null -eq $archive.GetEntry('lib/app/Deifinu.dll')) {
            throw 'The predecessor is missing a full package executable or managed entry point.'
        }
    } finally { $archive.Dispose() }
}
