# Native stages have one worker source, the desktop publish. Validate it
# against the repository lock without starting any staged binary.
function Assert-AppWorker([string]$Directory) {
    $repositoryLock = Join-Path (Split-Path -Parent $PSScriptRoot) 'worker.lock'
    $publishedLock = Join-Path $Directory 'worker.lock'
    if ((Get-FileHash -LiteralPath $publishedLock -Algorithm SHA256).Hash -cne
        (Get-FileHash -LiteralPath $repositoryLock -Algorithm SHA256).Hash) {
        throw 'Published worker manifest does not match worker.lock.'
    }

    $lock = Get-Content -LiteralPath $repositoryLock -Raw | ConvertFrom-Json -AsHashtable
    $expected = [Collections.Generic.Dictionary[string, string]]::new([StringComparer]::Ordinal)
    foreach ($file in $lock.files) {
        $expected.Add($file.path, $file.sha256)
    }

    $worker = Get-Item -LiteralPath (Join-Path $Directory 'worker') -Force
    if (-not $worker.PSIsContainer -or ($worker.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The worker folder must be an ordinary directory.'
    }
    foreach ($item in Get-ChildItem -LiteralPath $worker.FullName -Recurse -Force) {
        $path = [IO.Path]::GetRelativePath($worker.FullName, $item.FullName).Replace('\', '/')
        if ($item.Attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device)) {
            throw "Unexpected worker entry '$path'."
        }
        if ($item.PSIsContainer) {
            if ($lock.files.Where({ $_.path.StartsWith("$path/", [StringComparison]::Ordinal) }, 'First').Count -eq 0) {
                throw "Unexpected worker entry '$path'."
            }
            continue
        }
        if (-not $expected.ContainsKey($path)) { throw "Unexpected worker entry '$path'." }
        if ((Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash -ine $expected[$path]) {
            throw "Worker SHA-256 mismatch for '$path'."
        }
        $null = $expected.Remove($path)
    }
    foreach ($path in $expected.Keys) { throw "Missing worker file '$path'." }
}

function Assert-NativeAppPublish([string]$Directory, [string[]]$Files) {
    foreach ($name in 'Deifinu.exe', 'Deifinu.dll', 'Deifinu.deps.json', 'Deifinu.runtimeconfig.json',
            'worker.lock', 'worker/Deifinu.Worker.exe') {
        if ($name -cnotin $Files) { throw "App publish is missing required file '$name'." }
    }
    foreach ($file in $Files) {
        if ($file -match '(?:^|/)(?:deifinu[-.]cli(?:\.|$)|[^/]*ClearScript|native-cli\.json$)') {
            throw "App publish conflicts with the native CLI: '$file'."
        }
    }
    Assert-AppWorker $Directory
}
