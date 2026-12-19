# Audit extracted asset directories without exposing their absolute locations.
function Get-PlainDistributionImageRoot([string]$Top, [string]$Path) {
    $full = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($Path, $Top))
    $root = [IO.DirectoryInfo]::new($full)
    $ancestors = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    for ($parent = $root; $null -ne $parent; $parent = $parent.Parent) {
        $ancestors.Push($parent)
    }

    while ($ancestors.Count -gt 0) {
        $attributes = [IO.File]::GetAttributes($ancestors.Pop().FullName)
        if (-not ($attributes -band [IO.FileAttributes]::Directory) -or
            ($attributes -band ([IO.FileAttributes]::Device -bor [IO.FileAttributes]::ReparsePoint))) {
            throw 'The distribution root must use ordinary directories without links.'
        }
    }
    return $root
}

function Test-RegularDistributionImage([IO.FileSystemInfo]$Entry) {
    if ($Entry -isnot [IO.FileInfo]) { return $false }
    if ($IsWindows) {
        return @(Get-Item -LiteralPath $Entry.FullName -Stream '*' | Where-Object Stream -ne ':$DATA').Count -eq 0
    }

    # FileAttributes alone may not distinguish FIFOs and sockets on Linux.
    # Read the file type without opening the asset's content stream.
    if ($IsLinux) {
        $mode = & stat -c '%f' -- $Entry.FullName 2>$null
        if ($LASTEXITCODE -eq 0 -and $mode -cmatch '^[0-9a-f]{1,8}$') {
            return ([Convert]::ToUInt32($mode, 16) -band 0xf000) -eq 0x8000
        }
    }
    return $false
}

function Get-DistributionImageAudit {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Top,
        [Parameter(Mandatory)][string[]]$Roots
    )

    $findings = [Collections.Generic.List[string]]::new()
    $gaps = [Collections.Generic.List[string]]::new()
    $rootCount = 0
    $imageCount = 0
    for ($index = 0; $index -lt $Roots.Count; $index++) {
        $rootLabel = "distribution #$($index + 1)"
        try {
            $root = Get-PlainDistributionImageRoot $Top $Roots[$index]
        } catch {
            $gaps.Add("$($rootLabel): cannot inspect an ordinary distribution root.")
            continue
        }
        $rootCount++

        $directories = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
        $directories.Push($root)
        while ($directories.Count -gt 0) {
            $directory = $directories.Pop()
            try {
                if ([IO.File]::GetAttributes($directory.FullName) -band [IO.FileAttributes]::ReparsePoint) {
                    throw 'A linked directory cannot be inspected.'
                }
                $entries = $directory.GetFileSystemInfos()
            } catch {
                $gaps.Add("$($rootLabel): cannot enumerate a distribution directory.")
                continue
            }

            foreach ($entry in $entries) {
                $relative = [IO.Path]::GetRelativePath($root.FullName, $entry.FullName)
                $relative = $relative.Replace([IO.Path]::DirectorySeparatorChar, [char]'/')
                if ([IO.Path]::IsPathRooted($relative) -or $relative -in '.', '..' -or
                    $relative.StartsWith('../', [StringComparison]::Ordinal) -or $relative.Contains('\')) {
                    $gaps.Add("$($rootLabel): cannot inspect an unsafe relative asset path.")
                    continue
                }

                $path = if ($entry -is [IO.DirectoryInfo]) { "$relative/" } else { $relative }
                $location = "$rootLabel $(Format-PathLocation $path)"
                foreach ($finding in Get-PathFindings $path $location 'path under priv/ is in the distribution') {
                    $findings.Add($finding)
                }
                try {
                    $attributes = [IO.File]::GetAttributes($entry.FullName)
                    if ($attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device)) {
                        $gaps.Add("$($location): cannot inspect a linked or special distribution entry.")
                        continue
                    }
                    if ($entry -is [IO.DirectoryInfo]) {
                        $directories.Push($entry)
                        continue
                    }
                    if ([IO.Path]::GetExtension($relative) -notin '.png', '.svg') { continue }
                    if (-not (Test-RegularDistributionImage $entry)) {
                        $gaps.Add("$($location): cannot inspect a non-regular distribution image.")
                        continue
                    }

                    $bytes = [IO.File]::ReadAllBytes($entry.FullName)
                    foreach ($finding in Get-ContentFindings $relative $location $bytes) {
                        $findings.Add($finding)
                    }
                    $imageCount++
                } catch {
                    $gaps.Add("$($location): cannot inspect a distribution entry.")
                }
            }
        }
    }

    return [pscustomobject]@{
        Findings = $findings
        Gaps = $gaps
        RootCount = $rootCount
        ImageCount = $imageCount
    }
}
