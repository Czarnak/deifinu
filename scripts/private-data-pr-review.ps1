#Requires -Version 7

function Assert-PrReviewAuditObject([Text.Json.JsonElement]$Item, [string[]]$Fields) {
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($property in $Item.EnumerateObject()) {
        if ($property.Name -cnotin $Fields -or -not $seen.Add($property.Name)) { throw 'invalid-object-shape' }
    }
    if ($seen.Count -ne $Fields.Count) { throw 'missing-field' }
}

function Get-PrReviewAuditText([Text.Json.JsonElement]$Item, [string]$Field, [switch]$Nullable) {
    $value = $Item.GetProperty($Field)
    if ($Nullable -and $value.ValueKind -eq [Text.Json.JsonValueKind]::Null) { return $null }
    if ($value.ValueKind -ne [Text.Json.JsonValueKind]::String) { throw 'invalid-text' }
    return $value.GetString()
}

function Get-PrReviewAuditNumber([Text.Json.JsonElement]$Item, [string]$Field, [switch]$Nullable, [switch]$AllowZero) {
    $value = $Item.GetProperty($Field)
    if ($Nullable -and $value.ValueKind -eq [Text.Json.JsonValueKind]::Null) { return $null }
    $number = $value.GetInt64()
    if ($number -lt 0 -or ($number -eq 0 -and -not $AllowZero)) { throw 'invalid-number' }
    return $number
}

function Add-PrReviewAuditFindings(
    [Text.Json.JsonElement]$Item,
    [string]$Location,
    [string[]]$Fields,
    [Collections.Generic.List[string]]$Findings
) {
    foreach ($field in $Fields) {
        $text = Get-PrReviewAuditText $Item $field -Nullable:($field -cin 'author', 'body', 'diffHunk')
        if ($null -eq $text) { continue }
        $safeLocation = Format-Location "$Location $field"
        foreach ($finding in Get-TextFindings $safeLocation ([Text.Encoding]::UTF8.GetBytes($text))) {
            $Findings.Add($finding)
        }
    }
}

function Get-PrivatePrReviewAudit([string]$Path) {
    $findings = [Collections.Generic.List[string]]::new()
    $gaps = [Collections.Generic.List[string]]::new()
    $counts = [ordered]@{ open = 0; closed = 0; merged = 0; discussionComments = 0; reviews = 0; inlineComments = 0; replies = 0 }
    $resources = [ordered]@{
        discussionComments = @{
            label = 'discussion comment'; text = @('author', 'body'); metadata = @('createdAt', 'updatedAt')
        }
        reviews = @{ label = 'review'; text = @('author', 'body'); metadata = @('state') }
        inlineComments = @{
            label = 'inline comment'; text = @('author', 'body', 'path', 'diffHunk'); metadata = @()
        }
    }
    try {
        $file = [IO.File]::OpenRead($Path)
        try { $document = [Text.Json.JsonDocument]::Parse($file) }
        finally { $file.Dispose() }
        try {
            $export = $document.RootElement
            Assert-PrReviewAuditObject $export @('schemaVersion', 'repository', 'startedAt', 'finishedAt', 'complete',
                'counts', 'pages', 'gaps', 'pullRequests')
            if ((Get-PrReviewAuditNumber $export 'schemaVersion') -ne 1) { throw 'unsupported-schema' }
            foreach ($field in 'repository', 'startedAt', 'finishedAt') { $null = Get-PrReviewAuditText $export $field }

            $complete = $export.GetProperty('complete').GetBoolean()
            if (-not $complete) { $gaps.Add('export is marked incomplete') }
            $reportedGaps = $export.GetProperty('gaps')
            if ($complete -ne ($reportedGaps.GetArrayLength() -eq 0)) {
                $gaps.Add('completeness does not agree with the reported gaps')
            }
            foreach ($gap in $reportedGaps.EnumerateArray()) {
                Assert-PrReviewAuditObject $gap @('resource', 'pullNumber', 'page', 'reason', 'httpStatus')
                $resource = Get-PrReviewAuditText $gap 'resource'
                $number = Get-PrReviewAuditNumber $gap 'pullNumber' -Nullable
                $page = Get-PrReviewAuditNumber $gap 'page'
                $reason = Get-PrReviewAuditText $gap 'reason'
                $status = Get-PrReviewAuditNumber $gap 'httpStatus' -Nullable
                if ($resource -cnotin @('pullRequests', 'discussionComments', 'reviews', 'inlineComments') -or
                    (($resource -ceq 'pullRequests') -ne ($null -eq $number)) -or
                    $reason -cnotin @('request-failed', 'http-error', 'invalid-pagination', 'page-too-large',
                        'response-read-failed', 'invalid-page-data') -or
                    ($null -ne $status -and ($status -lt 100 -or $status -gt 599))) { throw 'invalid-gap' }
                $scope = if ($null -eq $number) { 'pull request list' } else { "PR #$number $($resources[$resource].label) list" }
                $gaps.Add((Format-Location "$scope page $page incomplete"))
            }
            $pullIds = [Collections.Generic.HashSet[long]]::new()
            $pullNumbers = [Collections.Generic.HashSet[long]]::new()
            foreach ($pull in $export.GetProperty('pullRequests').EnumerateArray()) {
                Assert-PrReviewAuditObject $pull @('id', 'number', 'author', 'title', 'body', 'mergedAt', 'updatedAt',
                    'state', 'discussionComments', 'reviews', 'inlineComments')
                $id = Get-PrReviewAuditNumber $pull 'id'
                $number = Get-PrReviewAuditNumber $pull 'number'
                $state = Get-PrReviewAuditText $pull 'state'
                $mergedAt = Get-PrReviewAuditText $pull 'mergedAt' -Nullable
                $null = Get-PrReviewAuditText $pull 'updatedAt'
                if ($state -cnotin @('open', 'closed', 'merged') -or (($state -ceq 'merged') -ne ($null -ne $mergedAt)) -or
                    -not $pullIds.Add($id) -or -not $pullNumbers.Add($number)) { throw 'invalid-pull-record' }
                $counts[$state]++
                $location = "GitHub PR #$number"
                Add-PrReviewAuditFindings $pull $location @('title', 'body', 'author') $findings

                foreach ($resource in $resources.Keys) {
                    $shape = $resources[$resource]
                    $fields = @('id') + $shape.text + $shape.metadata
                    if ($resource -ceq 'inlineComments') { $fields += @('line', 'originalLine', 'reviewId', 'inReplyTo') }
                    $recordIds = [Collections.Generic.HashSet[long]]::new()
                    foreach ($record in $pull.GetProperty($resource).EnumerateArray()) {
                        Assert-PrReviewAuditObject $record $fields
                        $recordId = Get-PrReviewAuditNumber $record 'id'
                        if (-not $recordIds.Add($recordId)) { throw 'duplicate-record' }
                        foreach ($field in $shape.metadata) { $null = Get-PrReviewAuditText $record $field }
                        if ($resource -ceq 'inlineComments') {
                            foreach ($field in 'line', 'originalLine', 'reviewId') {
                                $null = Get-PrReviewAuditNumber $record $field -Nullable
                            }
                            if ($null -ne (Get-PrReviewAuditNumber $record 'inReplyTo' -Nullable)) { $counts.replies++ }
                        }
                        $counts[$resource]++
                        Add-PrReviewAuditFindings $record "$location $($shape.label) #$recordId" $shape.text $findings
                    }
                }
            }

            $declared = $export.GetProperty('counts')
            Assert-PrReviewAuditObject $declared @($counts.Keys)
            foreach ($name in $counts.Keys) {
                if ((Get-PrReviewAuditNumber $declared $name -AllowZero) -ne $counts[$name]) {
                    $gaps.Add('exported records do not agree with the declared counts')
                    break
                }
            }
            $pages = $export.GetProperty('pages')
            Assert-PrReviewAuditObject $pages @('pullRequests', 'discussionComments', 'reviews', 'inlineComments')
            $pullPages = Get-PrReviewAuditNumber $pages 'pullRequests' -AllowZero
            $insufficientPages = $pullPages -lt 1 -or $pullPages * 100 -lt $pullNumbers.Count
            foreach ($resource in $resources.Keys) {
                $pageCount = Get-PrReviewAuditNumber $pages $resource -AllowZero
                $insufficientPages = $insufficientPages -or $pageCount -lt $pullNumbers.Count -or $pageCount * 100 -lt $counts[$resource]
            }
            if ($complete -and $insufficientPages) { $gaps.Add('page counts do not account for the exported records') }
        } finally { $document.Dispose() }
    } catch { $gaps.Add('export is unreadable, malformed or unsupported') }

    return [pscustomobject]@{
        Findings = $findings
        Gaps = $gaps
        PullRequestCount = $counts.open + $counts.closed + $counts.merged
        DiscussionCommentCount = $counts.discussionComments
        ReviewCount = $counts.reviews
        InlineCommentCount = $counts.inlineComments
    }
}
