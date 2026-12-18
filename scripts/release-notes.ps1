function Get-ReleaseNotes([string]$Path, [string]$Version) {
    $changelog = [IO.File]::ReadAllText($Path).Replace("`r`n", "`n").Replace("`r", "`n")
    # Mask comments and fenced examples for heading discovery, keeping their original offsets.
    $ignored = '(?ms)<!--.*?(?:-->|\z)|^ {0,3}(?<fence>(?<mark>[`~])\k<mark>{2,})[^\n]*\n.*?(?:^ {0,3}\k<fence>\k<mark>*[ \t]*$|\z)'
    $headingText = [regex]::Replace($changelog, $ignored, [Text.RegularExpressions.MatchEvaluator]{
        param($match)
        return [regex]::Replace($match.Value, '[^\n]', ' ')
    })
    $sections = [regex]::Matches($headingText, '(?m)^##[ \t]+[^\n]+$')
    $title = '^##[ \t]+\[' + [regex]::Escape($Version) + '\](?:[ \t].*)?$'
    $matchingSections = @($sections | Where-Object { $_.Value -cmatch $title })
    if ($matchingSections.Count -ne 1) { throw "CHANGELOG.md must have exactly one section for [$Version]." }

    $heading = $matchingSections[0]
    $bodyStart = $heading.Index + $heading.Length
    $next = $sections | Where-Object Index -gt $heading.Index | Select-Object -First 1
    $bodyEnd = if ($null -eq $next) { $changelog.Length } else { $next.Index }
    $notes = $changelog.Substring($bodyStart, $bodyEnd - $bodyStart).Trim()
    $withoutComments = $notes -replace '(?s)<!--.*?-->', ''
    if ($withoutComments -notmatch '(?m)^(?![ \t]*#)[ \t]*\S') {
        throw "The CHANGELOG.md section for [$Version] must contain release notes."
    }
    return $notes
}
