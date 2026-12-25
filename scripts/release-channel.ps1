# Product versions select a single feed and the matching GitHub prerelease flag.
function Get-ReleaseChannel([string]$Version) {
    $number = '(?:0|[1-9][0-9]*)'
    if ($Version -cnotmatch "\A$number\.$number\.$number(?:-rc\.$number)?\z") {
        throw 'Releases require a canonical major.minor.patch or major.minor.patch-rc.N product version.'
    }
    try { $parsed = [System.Management.Automation.SemanticVersion]::new($Version) }
    catch { throw 'The release version exceeds the supported range.' }
    if ($parsed.PreReleaseLabel) { return 'beta' }
    return 'stable'
}
