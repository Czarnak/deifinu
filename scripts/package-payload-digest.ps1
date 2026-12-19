function Get-CanonicalPackagePayloadDigest([string]$Path) {
    $files = [Collections.Generic.Dictionary[string, IO.Compression.ZipArchiveEntry]]::new([StringComparer]::OrdinalIgnoreCase)
    $archive = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        foreach ($entry in $archive.Entries) {
            $name = $entry.FullName
            $unixType = ($entry.ExternalAttributes -shr 16) -band 0xF000
            if ($name -match '(^|/)(?:\.{1,2}|)(?:/|$)|[<>:"\\|?*\p{Cc}\p{Cf}]|[ .](?:/|$)' -or
                $name -match '(?i)(?:^|/)(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:[./]|$)' -or
                $unixType -notin 0, 0x8000 -or ($entry.ExternalAttributes -band 0x450) -or
                -not $files.TryAdd($name, $entry)) {
                throw 'The full package has an unsafe, non-file or duplicate archive entry.'
            }
        }
        if ($files.Count -eq 0) { throw 'The full package has no file entries.' }

        [string[]]$names = $files.Keys
        [Array]::Sort($names, [StringComparer]::Ordinal)
        $digest = [Security.Cryptography.IncrementalHash]::CreateHash([Security.Cryptography.HashAlgorithmName]::SHA256)
        try {
            foreach ($name in $names) {
                $separator = $name.IndexOf('/')
                while ($separator -ge 0) {
                    if ($files.ContainsKey($name.Substring(0, $separator))) {
                        throw 'The full package contains a file where a directory is expected.'
                    }
                    $separator = $name.IndexOf('/', $separator + 1)
                }

                $entry = $files[$name]
                $length = $entry.Length.ToString([Globalization.CultureInfo]::InvariantCulture)
                $stream = $entry.Open()
                try { $fileHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)) }
                finally { $stream.Dispose() }

                # Bind all file names and contents without depending on ZIP writer metadata.
                $digest.AppendData([Text.Encoding]::UTF8.GetBytes("$name`0$length`0$fileHash`n"))
            }
            return [pscustomobject]@{
                Sha256 = [Convert]::ToHexString($digest.GetHashAndReset()).ToLowerInvariant()
                EntryCount = $files.Count
            }
        } finally { $digest.Dispose() }
    } finally { $archive.Dispose() }
}
