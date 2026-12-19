# Image inputs have already been read by the caller. Return only rule IDs.
$PrivateImagePngSignature = [byte[]](137, 80, 78, 71, 13, 10, 26, 10)
$PrivateImagePngCrcTable = & {
    $table = [uint32[]]::new(256)
    for ($index = 0; $index -lt $table.Length; $index++) {
        [uint32]$crc = $index
        for ($bit = 0; $bit -lt 8; $bit++) {
            if ($crc -band 1) {
                $crc = ($crc -shr 1) -bxor [uint32]3988292384
            } else {
                $crc = $crc -shr 1
            }
        }
        $table[$index] = $crc
    }
    return , $table
}

$PrivateImageSvgPath = [regex]::new(@'
(?ix)
    (?<![\p{L}\p{N}_]) (?:file|smb|nfs|afp): [^\s<>"']
  | (?<![\p{L}\p{N}_]) (?:https?|ftps?|sftp): [\\/]{2}
  | (?<![\p{L}\p{N}_]) [a-z]:[\\/]
  | (?<![\p{L}\p{N}_.:\\/]) [\\/]{1,2} [^\\/:\s<>"',;)]
'@, [Text.RegularExpressions.RegexOptions]::CultureInvariant)

$PrivateImageSvgCssUrl = [regex]::new(@'
(?ix)
    /\* [\s\S]*? (?: \*/ | $ )
  | " (?: [^"\\] | \\[\s\S] )* "
  | ' (?: [^'\\] | \\[\s\S] )* '
  | (?<fragment>
        (?<![\p{L}\p{N}_-]) url\( \s*
        (?: "\#[^"#\\<>\s\p{Cc}]*" | '\#[^'#\\<>\s\p{Cc}]*' | \#[^"'#\\()<>\s\p{Cc}]* )
        \s* \)
    )
'@, [Text.RegularExpressions.RegexOptions]::CultureInvariant)
$PrivateImageSvgCssAttributes = 'style', 'clip-path', 'cursor', 'fill', 'filter', 'marker',
    'marker-end', 'marker-mid', 'marker-start', 'mask', 'mask-image', 'stroke'

function Read-PrivateImagePngInteger([byte[]]$Bytes, [int]$Offset) {
    return ([uint32]$Bytes[$Offset] -shl 24) -bor
        ([uint32]$Bytes[$Offset + 1] -shl 16) -bor
        ([uint32]$Bytes[$Offset + 2] -shl 8) -bor
        [uint32]$Bytes[$Offset + 3]
}

function Test-PrivateImagePngCrc([byte[]]$Bytes, [int]$DataStart, [int]$CrcStart) {
    [uint32]$crc = [uint32]::MaxValue
    for ($index = $DataStart; $index -lt $CrcStart; $index++) {
        $tableIndex = ($crc -bxor $Bytes[$index]) -band 255
        $crc = ($crc -shr 8) -bxor $PrivateImagePngCrcTable[$tableIndex]
    }
    return ($crc -bxor [uint32]::MaxValue) -eq (Read-PrivateImagePngInteger $Bytes $CrcStart)
}

function Test-PrivateImagePngSignature([byte[]]$Bytes) {
    if ($Bytes.Length -lt $PrivateImagePngSignature.Length) { return $false }
    for ($index = 0; $index -lt $PrivateImagePngSignature.Length; $index++) {
        if ($Bytes[$index] -ne $PrivateImagePngSignature[$index]) { return $false }
    }
    return $true
}

function Get-PrivateImagePngFindings([byte[]]$Bytes) {
    if (-not (Test-PrivateImagePngSignature $Bytes)) { return 'png-invalid' }
    $offset = $PrivateImagePngSignature.Length
    $colorType = -1
    $depth = 0
    $hasPalette = $false
    $hasData = $false
    $hasDataBytes = $false
    $hasMetadata = $false
    $previousType = ''
    while ($offset -le $Bytes.Length - 12) {
        $length = Read-PrivateImagePngInteger $Bytes $offset
        if ($length -gt [uint32]($Bytes.Length - $offset - 12)) { return 'png-invalid' }

        $typeStart = $offset + 4
        $dataStart = $offset + 8
        $crcStart = $dataStart + [int]$length
        $next = $crcStart + 4
        $type = [Text.Encoding]::ASCII.GetString($Bytes, $typeStart, 4)
        if ($type -cnotmatch '^[A-Za-z]{2}[A-Z][A-Za-z]$' -or
            ($previousType -eq '' -and $type -cne 'IHDR') -or
            -not (Test-PrivateImagePngCrc $Bytes $typeStart $crcStart)) {
            return 'png-invalid'
        }

        switch -CaseSensitive ($type) {
            'IHDR' {
                if ($previousType -ne '' -or $length -ne 13) { return 'png-invalid' }
                $width = Read-PrivateImagePngInteger $Bytes $dataStart
                $height = Read-PrivateImagePngInteger $Bytes ($dataStart + 4)
                $depth = $Bytes[$dataStart + 8]
                $colorType = $Bytes[$dataStart + 9]
                $depths = switch ($colorType) {
                    0 { 1, 2, 4, 8, 16 }
                    2 { 8, 16 }
                    3 { 1, 2, 4, 8 }
                    4 { 8, 16 }
                    6 { 8, 16 }
                }
                if ($width -eq 0 -or $width -gt [int]::MaxValue -or $height -eq 0 -or
                    $height -gt [int]::MaxValue -or $depth -notin $depths -or
                    $Bytes[$dataStart + 10] -ne 0 -or $Bytes[$dataStart + 11] -ne 0 -or
                    $Bytes[$dataStart + 12] -gt 1) {
                    return 'png-invalid'
                }
            }
            'PLTE' {
                if ($hasPalette -or $hasData -or $colorType -in 0, 4 -or
                    $length -eq 0 -or $length -gt 768 -or $length % 3 -ne 0 -or
                    ($colorType -eq 3 -and $length / 3 -gt (1 -shl $depth))) {
                    return 'png-invalid'
                }
                $hasPalette = $true
            }
            'IDAT' {
                if (($colorType -eq 3 -and -not $hasPalette) -or
                    ($hasData -and $previousType -cne 'IDAT')) {
                    return 'png-invalid'
                }
                $hasData = $true
                $hasDataBytes = $hasDataBytes -or $length -gt 0
            }
            'IEND' {
                if ($length -ne 0 -or -not $hasDataBytes -or $next -ne $Bytes.Length) {
                    return 'png-invalid'
                }
                if ($hasMetadata) { return 'png-excluded-metadata' }
                return
            }
            { $_ -cin 'tEXt', 'zTXt', 'iTXt', 'eXIf' } { $hasMetadata = $true }
            default {
                # Unknown critical chunks make the image uninterpretable.
                if ([char]::IsUpper($type[0])) { return 'png-invalid' }
            }
        }
        $previousType = $type
        $offset = $next
    }
    return 'png-invalid'
}

function Add-PrivateImageSvgFindings(
    [string]$Value,
    [bool]$NamespaceDeclaration,
    [scriptblock]$FindPrivateTerm,
    [Collections.Generic.HashSet[string]]$Findings,
    [string]$ReferenceKind = ''
) {
    $decoded = if ($Value.Contains('%')) { [uri]::UnescapeDataString($Value) } else { $Value }
    if ((& $FindPrivateTerm $Value) -or ($decoded -cne $Value -and (& $FindPrivateTerm $decoded))) {
        [void]$Findings.Add('svg-private-term')
    }

    # A URI in an xmlns declaration identifies a vocabulary. The XML reader never follows it.
    if ($NamespaceDeclaration -and $decoded -match '^https?://[^\s\\]+$') { return }
    if ($ReferenceKind -eq 'href' -and $Value.Trim() -match '^#[^#\\<>"\s\p{Cc}]*$') { return }
    if ($ReferenceKind -eq 'css') {
        # Remove only internal URL references. Keep text in CSS strings and comments available for path checks.
        $Value = $PrivateImageSvgCssUrl.Replace($Value, [Text.RegularExpressions.MatchEvaluator]{
            param($Match)
            if ($Match.Groups['fragment'].Success) { return ' ' }
            return $Match.Value
        })
        $decoded = if ($Value.Contains('%')) { [uri]::UnescapeDataString($Value) } else { $Value }
    }
    if ($PrivateImageSvgPath.IsMatch($Value) -or $PrivateImageSvgPath.IsMatch($decoded)) {
        [void]$Findings.Add('svg-external-path')
    }
}

function Get-PrivateImageSvgFindings([byte[]]$Bytes, [scriptblock]$FindPrivateTerm, [bool]$ProbeRoot = $false) {
    $settings = [Xml.XmlReaderSettings]::new()
    $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
    $settings.XmlResolver = $null
    $settings.MaxCharactersInDocument = $Bytes.LongLength + 1
    $stream = [IO.MemoryStream]::new($Bytes, $false)
    $reader = $null
    $findings = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $hasRoot = $false
    $cssDepth = -1
    try {
        $reader = [Xml.XmlReader]::Create($stream, $settings)
        while ($reader.Read()) {
            if ($reader.NodeType -eq [Xml.XmlNodeType]::Element) {
                if ($reader.Depth -eq 0) {
                    if ($reader.LocalName -cne 'svg' -or
                        $reader.NamespaceURI -cnotin '', 'http://www.w3.org/2000/svg') {
                        if ($ProbeRoot) { return }
                        return 'svg-invalid'
                    }
                    $hasRoot = $true
                }
                $isSvgElement = $reader.NamespaceURI -cin '', 'http://www.w3.org/2000/svg'
                if ($isSvgElement -and $reader.LocalName -ceq 'style' -and -not $reader.IsEmptyElement) {
                    if ($reader.GetAttribute('type') -in $null, '', 'text/css') { $cssDepth = $reader.Depth }
                }
                Add-PrivateImageSvgFindings $reader.Name $false $FindPrivateTerm $findings
                if ($reader.MoveToFirstAttribute()) {
                    do {
                        $isNamespace = $reader.NamespaceURI -ceq 'http://www.w3.org/2000/xmlns/'
                        $referenceKind = if ($isSvgElement -and $reader.LocalName -ceq 'href' -and
                            $reader.NamespaceURI -cin '', 'http://www.w3.org/1999/xlink') {
                            'href'
                        } elseif ($isSvgElement -and $reader.NamespaceURI -eq '' -and
                            $reader.LocalName -cin $PrivateImageSvgCssAttributes) {
                            'css'
                        } else { '' }
                        Add-PrivateImageSvgFindings $reader.Name $false $FindPrivateTerm $findings
                        Add-PrivateImageSvgFindings $reader.Value $isNamespace $FindPrivateTerm $findings $referenceKind
                    } while ($reader.MoveToNextAttribute())
                    [void]$reader.MoveToElement()
                }
            } elseif ($reader.NodeType -eq [Xml.XmlNodeType]::EndElement -and $reader.Depth -eq $cssDepth) {
                $cssDepth = -1
            } elseif ($reader.NodeType -in [Xml.XmlNodeType]::Text, [Xml.XmlNodeType]::CDATA,
                [Xml.XmlNodeType]::Comment, [Xml.XmlNodeType]::ProcessingInstruction) {
                if ($reader.NodeType -eq [Xml.XmlNodeType]::ProcessingInstruction) {
                    Add-PrivateImageSvgFindings $reader.Name $false $FindPrivateTerm $findings
                }
                $referenceKind = if ($cssDepth -ge 0 -and $reader.Depth -eq $cssDepth + 1 -and
                    $reader.NodeType -in [Xml.XmlNodeType]::Text, [Xml.XmlNodeType]::CDATA) {
                    'css'
                } else { '' }
                Add-PrivateImageSvgFindings $reader.Value $false $FindPrivateTerm $findings $referenceKind
            }
        }
    } catch [Xml.XmlException] {
        if ($ProbeRoot -and -not $hasRoot) { return }
        return 'svg-invalid'
    } finally {
        if ($null -ne $reader) { $reader.Dispose() }
        $stream.Dispose()
    }
    if (-not $hasRoot) {
        if (-not $ProbeRoot) { return 'svg-invalid' }
        return
    }
    return $findings | Sort-Object
}

function Get-ImageAuditFindings {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][AllowEmptyString()][string]$RelativePath,
        [Parameter(Mandatory)][AllowEmptyCollection()][byte[]]$Bytes,
        [Parameter(Mandatory)][scriptblock]$FindPrivateTerm
    )

    switch ([IO.Path]::GetExtension($RelativePath)) {
        '.png' { Get-PrivateImagePngFindings $Bytes }
        '.svg' { Get-PrivateImageSvgFindings $Bytes $FindPrivateTerm }
        default {
            # A tag can point directly at an image blob without a filename.
            if (Test-PrivateImagePngSignature $Bytes) { Get-PrivateImagePngFindings $Bytes }
            elseif ($RelativePath.Length -eq 0) { Get-PrivateImageSvgFindings $Bytes $FindPrivateTerm $true }
        }
    }
}
