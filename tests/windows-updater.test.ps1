$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts/windows-updater/Update-ChatGPT-Tweaks.ps1')
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Join-Path ([IO.Path]::GetTempPath()) ('gpt-tweaks-updater-fixtures-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null

function Assert-True([bool]$Condition, [string]$Message) {
    if (!$Condition) { throw $Message }
}
function Assert-Throws([scriptblock]$Action, [string]$Expected) {
    $failure = $null
    try { & $Action | Out-Null } catch { $failure = $_.Exception.Message }
    if (!$failure -or $failure -notlike "*$Expected*") { throw "Expected '$Expected', got '$failure'." }
}
function Initialize-Fixture([string]$RootPath, [string]$Version, [string]$Flavor, [string]$Key = '') {
    New-Item -ItemType Directory -Path $RootPath | Out-Null
    foreach ($relative in $script:ManagedFiles) {
        $dest = Get-ManagedPath $RootPath $relative
        New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
        if ($relative -eq 'manifest.json') {
            $manifest = @{name='ChatGPT Tweaks';manifest_version=3;version=$Version}
            if ($Key) { $manifest.key = $Key }
            Set-Content -LiteralPath $dest -Value ($manifest | ConvertTo-Json) -Encoding UTF8
        } else {
            Set-Content -LiteralPath $dest -Value "$Flavor/${relative}" -Encoding UTF8
        }
    }
}
function New-TargetFixture([string]$Name, [string]$Version = '0.9.0', [string]$Key = '') {
    $parent = Join-Path $root $Name
    New-Item -ItemType Directory -Path $parent | Out-Null
    $path = Join-Path $parent 'chatgpt-tweaks'
    Initialize-Fixture $path $Version 'original' $Key
    return (Get-VerifiedTarget $path)
}
function Get-FixtureHashes([string]$Path) {
    $value = [ordered]@{}
    foreach ($relative in $script:ManagedFiles) { $value[$relative] = Get-Sha256 (Get-ManagedPath $Path $relative) }
    return $value
}

try {
    $source = Join-Path $root 'zip-input'
    $zip = Join-Path $root 'valid.zip'
    $stage = Join-Path $root 'stage'
    Initialize-Fixture $source '0.10.0' 'updated'
    New-Item -ItemType Directory -Path $stage | Out-Null
    [IO.Compression.ZipFile]::CreateFromDirectory($source, $zip)
    $release = [pscustomobject]@{Version='0.10.0'; Bytes=(Get-Item -LiteralPath $zip).Length; Sha=(Get-Sha256 $zip)}
    $new = Initialize-VerifiedStage $zip $stage $release

    $first = New-TargetFixture 'forward'
    $sidecar = Join-Path $first 'local-settings.json'
    Set-Content -LiteralPath $sidecar -Value 'must remain'
    $sidecarSha = Get-Sha256 $sidecar
    $initialHashes = Get-FixtureHashes $first
    Assert-True ((Complete-OrRecoverPublicUpdate $first $stage $new) -eq 'Updated') 'Version update not applied.'
    Assert-True (Test-InstalledFiles $first $new.Hashes) 'Installed integrity mismatch.'
    Assert-True ((Get-Sha256 $sidecar) -eq $sidecarSha) 'Unmanaged data changed.'
    Assert-True ((Complete-OrRecoverPublicUpdate $first $stage $new) -eq 'Current') 'Verified current version changed unexpectedly.'
    $saved = @(Get-ChildItem -Directory (Split-Path -Parent $first) -Filter 'chatgpt-tweaks-backup-public-*')
    Assert-True ($saved.Count -eq 1) 'Unexpected backup count.'
    $backup = Read-BackupRecord $first $saved[0].FullName
    Assert-True ($backup.Version -eq '0.9.0' -and (Test-InstalledFiles $saved[0].FullName $initialHashes)) 'Backup integrity mismatch.'
    Write-Host 'PASS update, manifest revision, unmanaged file preservation, fully verified no-op'

    Set-Content -LiteralPath (Get-ManagedPath $first 'src/content.js') -Value 'damaged same-version'
    Assert-True ((Complete-OrRecoverPublicUpdate $first $stage $new) -eq 'Updated') 'Same-version repair was skipped.'
    Assert-True (Test-InstalledFiles $first $new.Hashes) 'Same-version repair mismatch.'
    Write-Host 'PASS same-version hash-based repair'

    $key = New-TargetFixture 'key' '0.9.0' 'different-key'
    Assert-Throws { Complete-OrRecoverPublicUpdate $key $stage $new } 'manifest key mismatch'
    $ahead = New-TargetFixture 'ahead' '0.11.0'
    Assert-Throws { Complete-OrRecoverPublicUpdate $ahead $stage $new } 'Downgrade blocked'
    Write-Host 'PASS extension identity and downgrade gates'

    $broken = New-TargetFixture 'rollback'
    $old = Get-FixtureHashes $broken
    $originalCopy = ${function:Copy-ManagedFile}
    $script:copyOrder = @()
    $script:failRestore = $false
    function Copy-ManagedFile([string]$Root, [string]$Relative, [string]$Source) {
        $script:copyOrder += $Relative
        & $originalCopy $Root $Relative $Source
        if ($Relative -eq 'src/content.js' -and $Source.StartsWith($stage, [StringComparison]::Ordinal)) {
            throw 'Injected error after writing file'
        }
    }
    Assert-Throws { Complete-OrRecoverPublicUpdate $broken $stage $new } 'Original files were restored and verified'
    Assert-True (Test-InstalledFiles $broken $old) 'Post-write rollback did not restore the current file.'
    Assert-True (!(Test-Path -LiteralPath (Join-Path (Split-Path -Parent $broken) '.chatgpt-tweaks-pending'))) 'Successful rollback left marker.'
    Assert-True ($script:copyOrder -cnotcontains 'manifest.json') 'Manifest committed before failing content file.'
    Write-Host 'PASS post-write failure restores every managed file; manifest remains last'

    function Copy-ManagedFile([string]$Root, [string]$Relative, [string]$Source) {
        if ($Source -like '*chatgpt-tweaks-backup-public-*') { throw 'Simulated rollback copy failure' }
        & $originalCopy $Root $Relative $Source
        if ($Relative -eq 'src/content.js') { throw 'Simulated interruption after write' }
    }
    $recover = New-TargetFixture 'interrupted'
    $old = Get-FixtureHashes $recover
    $marker = Join-Path (Split-Path -Parent $recover) '.chatgpt-tweaks-pending'
    Assert-Throws { Complete-OrRecoverPublicUpdate $recover $stage $new } 'Rollback not verified'
    Assert-True (Test-Path -LiteralPath $marker) 'Failed rollback lost its marker.'
    Assert-Throws { Complete-OrRecoverPublicUpdate $recover $stage $new } 'Another update is pending'
    Set-Item -Path Function:Copy-ManagedFile -Value $originalCopy
    Assert-True ((Complete-OrRecoverPublicUpdate $recover '' $null -Recover) -eq 'Restored') 'Explicit recovery did not finish.'
    Assert-True ((Test-InstalledFiles $recover $old) -and !(Test-Path -LiteralPath $marker)) 'Recovery did not verify and clear marker.'
    Write-Host 'PASS interrupted update blocks new runs; verified explicit recovery clears marker'

    $legacy = New-TargetFixture 'legacy'
    $legacyMarker = Join-Path (Split-Path -Parent $legacy) '.chatgpt-tweaks-pending'
    Set-Content -LiteralPath $legacyMarker -Value '{"Schema":"unknown"}'
    Assert-Throws { Complete-OrRecoverPublicUpdate $legacy '' $null -Recover } 'Unknown pending format'
    Assert-True (Test-Path -LiteralPath $legacyMarker) 'Legacy marker was removed.'
    Write-Host 'PASS unrecognized recovery marker preserved without modification'

    $modifiedRelease = [pscustomobject]@{Version='0.10.0'; Bytes=$release.Bytes; Sha=('0'*64)}
    Assert-Throws { Initialize-VerifiedStage $zip $stage $modifiedRelease } 'SHA-256 mismatch'
    $extraZip = Join-Path $root 'wrong.zip'
    [IO.File]::Copy($zip, $extraZip)
    $archive = [IO.Compression.ZipFile]::Open($extraZip, [IO.Compression.ZipArchiveMode]::Update)
    try { $archive.CreateEntry('../foreign.txt') | Out-Null } finally { $archive.Dispose() }
    $extra = [pscustomobject]@{Version='0.10.0'; Bytes=(Get-Item -LiteralPath $extraZip).Length; Sha=(Get-Sha256 $extraZip)}
    Assert-Throws { Initialize-VerifiedStage $extraZip $stage $extra } 'Unexpected or duplicate entry'
    Write-Host 'PASS release SHA-256 and ZIP path allowlist'

    if ($env:OS -ne 'Windows_NT') {
        $links = New-TargetFixture 'link'
        $from = Get-ManagedPath $links 'src/content.js'
        $external = Join-Path $root 'outside.txt'
        Set-Content -LiteralPath $external -Value 'must not change'
        $outsideSha = Get-Sha256 $external
        Remove-Item -LiteralPath $from -Force
        New-Item -ItemType SymbolicLink -Path $from -Target $external | Out-Null
        Assert-Throws { Complete-OrRecoverPublicUpdate $links $stage $new } 'Link or junction is not allowed'
        Assert-True ((Get-Sha256 $external) -ceq $outsideSha) 'Disallowed link target was altered.'
        Write-Host 'PASS linked managed file rejected'
    }
} finally { Remove-Item -LiteralPath $root -Recurse -Force }
