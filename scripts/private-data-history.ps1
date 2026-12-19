# Dot-sourced by the private-data guard. Raw fields are for the scanner and must not be logged.

function Read-PrivateHistoryGit([string]$Top, [string[]]$Arguments) {
    # Follow the actual object graph, including replace refs, without applying replacements
    # or letting a partial clone fetch missing objects during a local audit.
    return , (Read-GitBytes $Top (@('--no-replace-objects', '--no-lazy-fetch') + $Arguments))
}

function Get-PrivateHistoryRefs([string]$Top) {
    try {
        return [pscustomobject]@{
            Bytes = Read-PrivateHistoryGit $Top @('show-ref', '--head')
            UsedFallback = $false
        }
    } catch {
        # A broken ref can cause show-ref to stop early. Keep auditing the refs that remain readable.
        $refs = [Text.Encoding]::Latin1.GetString((Read-PrivateHistoryGit $Top @(
            'for-each-ref', '--format=%(objectname) %(refname)'
        )))
        try {
            $head = [Text.Encoding]::ASCII.GetString((Read-PrivateHistoryGit $Top @(
                'rev-parse', '--verify', 'HEAD'
            ))).Trim()
            $refs = "$head HEAD`n$refs"
        } catch { }
        return [pscustomobject]@{
            Bytes = [Text.Encoding]::Latin1.GetBytes($refs)
            UsedFallback = $true
        }
    }
}

function Get-PrivateHistoryWorktrees([string]$Top, [Text.Encoding]$Utf8) {
    $comparer = if ($IsWindows) { [StringComparer]::OrdinalIgnoreCase } else { [StringComparer]::Ordinal }
    $directories = [Collections.Generic.List[string]]::new()
    $seen = [Collections.Generic.HashSet[string]]::new($comparer)
    $directories.Add([IO.Path]::GetFullPath($Top))
    [void]$seen.Add($directories[0])
    $registry = [Text.Encoding]::Latin1.GetString((Read-PrivateHistoryGit $Top @(
        'worktree', 'list', '--porcelain', '-z'
    )))
    $unreadable = 0
    foreach ($row in $registry.Split([char]0, [StringSplitOptions]::RemoveEmptyEntries)) {
        if (-not $row.StartsWith('worktree ', [StringComparison]::Ordinal)) { continue }
        try {
            $path = $Utf8.GetString([Text.Encoding]::Latin1.GetBytes($row.Substring(9)))
            if (-not [IO.Path]::IsPathFullyQualified($path)) { throw 'Worktree path is not absolute.' }
            $directory = [IO.Path]::GetFullPath($path)
            if ($seen.Add($directory)) { $directories.Add($directory) }
        } catch {
            $unreadable++
        }
    }
    return [pscustomobject]@{ Registry = $registry; Directories = $directories; Unreadable = $unreadable }
}

function Get-PrivateHistoryCommonDirectory([string]$Top, [Text.Encoding]$Utf8) {
    $bytes = Read-PrivateHistoryGit $Top @('rev-parse', '--path-format=absolute', '--git-common-dir')
    return [IO.Path]::GetFullPath($Utf8.GetString($bytes).TrimEnd([char]10, [char]13))
}

function New-PrivateHistoryGap([hashtable]$Counts, [string]$Reason) {
    $Counts.Gaps++
    [pscustomobject]@{ Kind = 'Gap'; Reason = $Reason }
}

function Read-PrivateHistoryHeader([byte[]]$Bytes) {
    # Latin-1 maps one character to each original byte, so this offset bounds the raw message.
    $objectText = [Text.Encoding]::Latin1.GetString($Bytes)
    $end = $objectText.IndexOf("`n`n", [StringComparison]::Ordinal)
    if ($end -lt 0) { throw 'Malformed Git object header.' }
    $start = $end + 2
    $message = [byte[]]::new($Bytes.Length - $start)
    [Array]::Copy($Bytes, $start, $message, 0, $message.Length)
    return [pscustomobject]@{
        Lines = $objectText.Substring(0, $end).Split("`n")
        Message = $message
    }
}

function Get-PrivateAuditHistory {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$Top)

    $counts = @{ Gaps = 0 }
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $oid = '^(?:[0-9a-f]{40}|[0-9a-f]{64})$'
    $head = $null
    $refs = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $commits = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $trees = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $blobs = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $tags = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $paths = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $entriesSeen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $types = [Collections.Generic.Dictionary[string, string]]::new([StringComparer]::Ordinal)
    $objects = [Collections.Generic.Queue[object]]::new()

    try {
        $objectFormat = [Text.Encoding]::ASCII.GetString((Read-PrivateHistoryGit $Top @(
            'rev-parse', '--show-object-format'
        ))).Trim()
        switch -CaseSensitive ($objectFormat) {
            'sha1' { $oid = '^[0-9a-f]{40}$' }
            'sha256' { $oid = '^[0-9a-f]{64}$' }
            default { New-PrivateHistoryGap $counts 'object-format-unsupported' }
        }
    } catch {
        New-PrivateHistoryGap $counts 'object-format-unreadable'
    }

    try {
        $shallow = [Text.Encoding]::ASCII.GetString((Read-PrivateHistoryGit $Top @(
            'rev-parse', '--is-shallow-repository'
        ))).Trim()
        if ($shallow -ceq 'true') {
            New-PrivateHistoryGap $counts 'shallow-history'
        } elseif ($shallow -cne 'false') {
            New-PrivateHistoryGap $counts 'shallow-status-unreadable'
        }
    } catch {
        New-PrivateHistoryGap $counts 'shallow-status-unreadable'
    }

    $snapshots = [Collections.Generic.List[object]]::new()
    $worktrees = $null
    $directories = @($Top)
    try {
        $worktrees = Get-PrivateHistoryWorktrees $Top $utf8
        $directories = $worktrees.Directories
        if ($worktrees.Unreadable -gt 0) { New-PrivateHistoryGap $counts 'worktree-path-unreadable' }
    } catch {
        New-PrivateHistoryGap $counts 'worktrees-unreadable'
    }
    $worktreeOrdinal = 0
    $commonDirectory = $null
    foreach ($directory in $directories) {
        $worktreeOrdinal++
        try {
            if ($worktreeOrdinal -gt 1) {
                if ($null -eq $commonDirectory) { $commonDirectory = Get-PrivateHistoryCommonDirectory $Top $utf8 }
                $linkedCommon = Get-PrivateHistoryCommonDirectory $directory $utf8
                $comparison = if ($IsWindows) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
                if (-not [string]::Equals($commonDirectory, $linkedCommon, $comparison)) {
                    New-PrivateHistoryGap $counts 'worktree-repository-mismatch'
                    continue
                }
            }
            $snapshot = Get-PrivateHistoryRefs $directory
        } catch {
            New-PrivateHistoryGap $counts 'refs-unreadable'
            continue
        }
        if ($snapshot.UsedFallback) { New-PrivateHistoryGap $counts 'refs-partially-readable' }
        $snapshotText = [Text.Encoding]::Latin1.GetString($snapshot.Bytes)
        $snapshots.Add(@{ Directory = $directory; Text = $snapshotText; UsedFallback = $snapshot.UsedFallback })
        $worktreeRefs = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        foreach ($row in $snapshotText.Split("`n", [StringSplitOptions]::RemoveEmptyEntries)) {
            $objectId, $rawName = $row.TrimEnd([char]13).Split(' ', 2)
            if ($objectId -cnotmatch $oid -or [string]::IsNullOrEmpty($rawName) -or -not $worktreeRefs.Add($rawName)) {
                New-PrivateHistoryGap $counts 'ref-record-invalid'
                continue
            }
            if ($rawName -ceq 'HEAD' -and $worktreeOrdinal -eq 1) { $head = $objectId }
            $scope = if ($rawName -ceq 'HEAD' -or $rawName -cmatch '^refs/(?:bisect|rewritten|worktree)/') {
                $worktreeOrdinal
            } else { 0 }
            if (-not $refs.Add("$scope`0$rawName`0$objectId")) { continue }
            $name = $rawName
            try {
                $name = $utf8.GetString([Text.Encoding]::Latin1.GetBytes($rawName))
            } catch {
                New-PrivateHistoryGap $counts 'ref-name-encoding'
            }
            [pscustomobject]@{ Kind = 'Ref'; Name = $name; ObjectId = $objectId; WorktreeOrdinal = $scope }
            $objects.Enqueue(@{ Id = $objectId; Type = $null })
        }
    }
    if ($null -eq $head) { New-PrivateHistoryGap $counts 'head-unreadable' }

    while ($objects.Count -gt 0) {
        $item = $objects.Dequeue()
        $objectId = $item.Id
        if ($types.ContainsKey($objectId)) {
            $knownType = $types[$objectId]
            if ($knownType -and $null -ne $item.Type -and $knownType -cne $item.Type) {
                New-PrivateHistoryGap $counts 'object-type-mismatch'
            }
            continue
        }
        try {
            $type = [Text.Encoding]::ASCII.GetString((Read-PrivateHistoryGit $Top @(
                'cat-file', '-t', $objectId
            ))).Trim()
        } catch {
            $types.Add($objectId, '')
            New-PrivateHistoryGap $counts 'object-unreadable'
            continue
        }
        $types.Add($objectId, $type)
        if ($null -ne $item.Type -and $type -cne $item.Type) {
            New-PrivateHistoryGap $counts 'object-type-mismatch'
        }

        switch -CaseSensitive ($type) {
            'commit' {
                [void]$commits.Add($objectId)
                try {
                    $data = Read-PrivateHistoryHeader (Read-PrivateHistoryGit $Top @('cat-file', 'commit', $objectId))
                    $lines = $data.Lines
                    if (-not $lines[0].StartsWith('tree ', [StringComparison]::Ordinal)) {
                        throw 'Malformed commit tree header.'
                    }
                    $treeId = $lines[0].Substring(5)
                    if ($treeId -cnotmatch $oid) { throw 'Malformed commit tree header.' }
                    $objects.Enqueue(@{ Id = $treeId; Type = 'tree' })
                    foreach ($line in $lines) {
                        if (-not $line.StartsWith('parent ', [StringComparison]::Ordinal)) { continue }
                        $parentId = $line.Substring(7)
                        if ($parentId -cnotmatch $oid) {
                            New-PrivateHistoryGap $counts 'commit-parent-invalid'
                            continue
                        }
                        $objects.Enqueue(@{ Id = $parentId; Type = 'commit' })
                    }
                    [pscustomobject]@{ Kind = 'Commit'; ObjectId = $objectId; MessageBytes = $data.Message }
                } catch {
                    New-PrivateHistoryGap $counts 'commit-unreadable'
                }
            }
            'tag' {
                [void]$tags.Add($objectId)
                try {
                    $data = Read-PrivateHistoryHeader (Read-PrivateHistoryGit $Top @('cat-file', 'tag', $objectId))
                    $lines = $data.Lines
                    if ($lines.Count -lt 3 -or -not $lines[0].StartsWith('object ', [StringComparison]::Ordinal) -or
                        -not $lines[1].StartsWith('type ', [StringComparison]::Ordinal) -or
                        -not $lines[2].StartsWith('tag ', [StringComparison]::Ordinal)) {
                        throw 'Malformed annotated tag header.'
                    }
                    $target = $lines[0].Substring(7)
                    $targetType = $lines[1].Substring(5)
                    $name = $lines[2].Substring(4)
                    if ($target -cnotmatch $oid -or $targetType -cnotin @('commit', 'tree', 'blob', 'tag')) {
                        New-PrivateHistoryGap $counts 'tag-target-invalid'
                    } else {
                        $objects.Enqueue(@{ Id = $target; Type = $targetType })
                    }
                    try {
                        $name = $utf8.GetString([Text.Encoding]::Latin1.GetBytes($name))
                    } catch {
                        New-PrivateHistoryGap $counts 'tag-name-encoding'
                    }
                    [pscustomobject]@{ Kind = 'Tag'; ObjectId = $objectId; Name = $name; MessageBytes = $data.Message }
                } catch {
                    New-PrivateHistoryGap $counts 'tag-unreadable'
                }
            }
            'tree' {
                [void]$trees.Add($objectId)
                try {
                    $treeText = [Text.Encoding]::Latin1.GetString((Read-PrivateHistoryGit $Top @(
                        'ls-tree', '--full-tree', '-r', '-t', '-z', $objectId
                    )))
                } catch {
                    New-PrivateHistoryGap $counts 'tree-unreadable'
                    continue
                }
                [pscustomobject]@{ Kind = 'Tree'; ObjectId = $objectId }
                foreach ($entry in $treeText.Split([char]0, [StringSplitOptions]::RemoveEmptyEntries)) {
                    $descriptor, $rawPath = $entry.Split("`t", 2)
                    if ($descriptor -cnotmatch '^([0-7]{6}) (tree|blob|commit) ([0-9a-f]+)$' -or
                        [string]::IsNullOrEmpty($rawPath)) {
                        New-PrivateHistoryGap $counts 'tree-entry-invalid'
                        continue
                    }
                    $mode, $entryType, $entryId = $Matches[1], $Matches[2], $Matches[3]
                    if ($entryId -cnotmatch $oid -or ($entryType -ceq 'commit') -ne ($mode -ceq '160000')) {
                        New-PrivateHistoryGap $counts 'tree-entry-invalid'
                        continue
                    }

                    [void]$paths.Add($rawPath)
                    if (-not $entriesSeen.Add("$rawPath`0$mode`0$entryId")) { continue }
                    $path = $rawPath
                    try {
                        $path = $utf8.GetString([Text.Encoding]::Latin1.GetBytes($rawPath))
                    } catch {
                        New-PrivateHistoryGap $counts 'tree-path-encoding'
                    }
                    if ($mode -ceq '160000') {
                        $entryType = 'gitlink'
                        New-PrivateHistoryGap $counts 'gitlink-target-not-audited'
                    } elseif ($entryType -ceq 'blob') {
                        [void]$blobs.Add($entryId)
                    } else {
                        [void]$trees.Add($entryId)
                    }
                    [pscustomobject]@{
                        Kind = 'TreeEntry'; Path = $path; ObjectId = $entryId; ObjectType = $entryType; Mode = $mode
                    }
                }
            }
            'blob' {
                [void]$blobs.Add($objectId)
                [pscustomobject]@{ Kind = 'DirectBlob'; ObjectId = $objectId }
            }
            default { New-PrivateHistoryGap $counts 'object-type-unsupported' }
        }
    }

    # A quiet connectivity pass also checks the ref store and catches missing tree/blob links.
    try {
        $null = Read-PrivateHistoryGit $Top @('fsck', '--connectivity-only', '--no-reflogs', '--no-dangling', '--no-progress')
    } catch {
        New-PrivateHistoryGap $counts 'connectivity-check-failed'
    }
    foreach ($snapshot in $snapshots) {
        try {
            $current = Get-PrivateHistoryRefs $snapshot.Directory
            if ($current.UsedFallback -ne $snapshot.UsedFallback -or
                [Text.Encoding]::Latin1.GetString($current.Bytes) -cne $snapshot.Text) {
                New-PrivateHistoryGap $counts 'refs-changed-during-audit'
            }
        } catch {
            New-PrivateHistoryGap $counts 'refs-recheck-failed'
        }
    }
    if ($null -ne $worktrees) {
        try {
            $currentWorktrees = Get-PrivateHistoryWorktrees $Top $utf8
            if ($currentWorktrees.Registry -cne $worktrees.Registry) {
                New-PrivateHistoryGap $counts 'worktrees-changed-during-audit'
            }
        } catch {
            New-PrivateHistoryGap $counts 'worktrees-recheck-failed'
        }
    }

    [pscustomobject]@{
        Kind = 'Summary'
        Head = $head
        WorktreeCount = $snapshots.Count
        RefCount = $refs.Count
        CommitCount = $commits.Count
        TreeCount = $trees.Count
        BlobCount = $blobs.Count
        TagCount = $tags.Count
        DistinctPathCount = $paths.Count
        GapCount = $counts.Gaps
        RemoteCoverage = 'unverified'
    }
}

function Get-PrivateAuditRemoteCoverage {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Top,
        [Parameter(Mandatory)][AllowEmptyString()][string]$Remote,
        [Parameter(Mandatory)][AllowEmptyCollection()][Collections.Generic.HashSet[string]]$AuditedObjectIds
    )

    $counts = @{ Gaps = 0 }
    if ([string]::IsNullOrWhiteSpace($Remote) -or $Remote.StartsWith('-') -or [IO.Path]::IsPathRooted($Remote)) {
        New-PrivateHistoryGap $counts 'remote-name-invalid'
        return
    }
    try {
        # A named remote must also be a valid Git ref namespace. This excludes URLs and path traversal.
        $null = Read-PrivateHistoryGit $Top @('check-ref-format', "refs/remotes/$Remote/audit")
    } catch {
        New-PrivateHistoryGap $counts 'remote-name-invalid'
        return
    }

    $urlKey = "remote.$Remote.url"
    try {
        $configuration = [Text.Encoding]::Latin1.GetString((Read-PrivateHistoryGit $Top @(
            'config', '--null', '--get-all', $urlKey
        )))
        if ([string]::IsNullOrWhiteSpace($configuration.Split([char]0)[0])) {
            throw 'The configured remote has no fetch address.'
        }
    } catch {
        New-PrivateHistoryGap $counts 'remote-configuration-unreadable'
        return
    }

    # Git's protocol allowlist environment variable overrides protocol configuration.
    $allowed = [Environment]::GetEnvironmentVariable('GIT_ALLOW_PROTOCOL')
    if ($null -ne $allowed -and $allowed.Split(':') -ccontains 'ext') {
        New-PrivateHistoryGap $counts 'remote-ext-protocol-override'
        return
    }

    try {
        $listing = [Text.Encoding]::Latin1.GetString((Read-PrivateHistoryGit $Top @(
            '-c', 'protocol.ext.allow=never', 'ls-remote', '--refs', '--', $Remote,
            'refs/heads/*', 'refs/tags/*', 'refs/pull/*'
        )))
    } catch {
        New-PrivateHistoryGap $counts 'remote-refs-unreadable'
        return
    }
    if ($listing.Length -gt 0 -and -not $listing.EndsWith("`n", [StringComparison]::Ordinal)) {
        New-PrivateHistoryGap $counts 'remote-ref-list-truncated'
    }

    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $localPresence = [Collections.Generic.Dictionary[string, bool]]::new([StringComparer]::Ordinal)
    $localWidth = 0
    try {
        $localFormat = [Text.Encoding]::ASCII.GetString((Read-PrivateHistoryGit $Top @(
            'rev-parse', '--show-object-format'
        ))).Trim()
        switch -CaseSensitive ($localFormat) {
            'sha1' { $localWidth = 40 }
            'sha256' { $localWidth = 64 }
        }
    } catch { }
    $width = 0
    $refs = @{ BranchCount = 0; TagCount = 0; PullRefCount = 0 }
    $uncovered = 0
    $present = 0
    $rows = $listing.Split("`n")
    for ($i = 0; $i -lt $rows.Length - 1; $i++) {
        $fields = $rows[$i].TrimEnd([char]13).Split("`t")
        if ($fields.Length -ne 2 -or $fields[0] -cnotmatch '^(?:[0-9a-f]{40}|[0-9a-f]{64})$') {
            New-PrivateHistoryGap $counts 'remote-ref-record-invalid'
            continue
        }
        $objectId = $fields[0]
        if ($width -eq 0) { $width = $objectId.Length }
        if ($objectId.Length -ne $width) {
            New-PrivateHistoryGap $counts 'remote-ref-object-format-mismatch'
            continue
        }
        try {
            $name = $utf8.GetString([Text.Encoding]::Latin1.GetBytes($fields[1]))
        } catch {
            New-PrivateHistoryGap $counts 'remote-ref-name-encoding'
            continue
        }
        $category = switch -CaseSensitive -Regex ($name) {
            '^refs/heads/.+$' { 'BranchCount'; break }
            '^refs/tags/.+$' { 'TagCount'; break }
            '^refs/pull/.+$' { 'PullRefCount'; break }
        }
        if ($null -eq $category -or $name -cmatch '[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{|/\.|//|\.lock(?:/|$)|[./]$') {
            New-PrivateHistoryGap $counts 'remote-ref-name-invalid'
            continue
        }
        if (-not $seen.Add($name)) {
            New-PrivateHistoryGap $counts 'remote-ref-duplicate'
            continue
        }
        $refs[$category]++

        $covered = $AuditedObjectIds.Contains($objectId)
        if (-not $covered) {
            $uncovered++
            if ($width -eq $localWidth -and -not $localPresence.ContainsKey($objectId)) {
                try {
                    $type = [Text.Encoding]::ASCII.GetString((Read-PrivateHistoryGit $Top @(
                        'cat-file', '-t', $objectId
                    ))).Trim()
                    $localPresence[$objectId] = $type -cin @('commit', 'tree', 'blob', 'tag')
                } catch {
                    $localPresence[$objectId] = $false
                }
            }
            if ($localPresence.ContainsKey($objectId) -and $localPresence[$objectId]) { $present++ }
        }
        [pscustomobject]@{ Kind = 'RemoteRef'; Name = $name; ObjectId = $objectId; Covered = $covered }
    }

    try {
        $current = [Text.Encoding]::Latin1.GetString((Read-PrivateHistoryGit $Top @(
            'config', '--null', '--get-all', $urlKey
        )))
        if ($current -cne $configuration) { New-PrivateHistoryGap $counts 'remote-changed-during-audit' }
    } catch {
        New-PrivateHistoryGap $counts 'remote-configuration-recheck-failed'
    }
    [pscustomobject]@{
        Kind = 'RemoteSummary'
        BranchCount = $refs.BranchCount
        TagCount = $refs.TagCount
        PullRefCount = $refs.PullRefCount
        UncoveredCount = $uncovered
        PresentButUnauditedCount = $present
        UnverifiedLocallyCount = $uncovered - $present
        Complete = $counts.Gaps -eq 0
    }
}
