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
function New-ReleaseFixture([string]$Tag, [string]$AssetName) {
    [pscustomobject]@{
        tag_name=$Tag; draft=$false; prerelease=$false
        assets=@([pscustomobject]@{
            name=$AssetName; size=123
            digest=('sha256:' + ('A' * 64))
            browser_download_url=$script:ReleasePrefix + "$Tag/$AssetName"
        })
    }
}
function Get-LocalReleaseFixture([string]$Zip, [string]$Version='0.11') {
    [pscustomobject]@{Version=$Version; Bytes=(Get-Item -LiteralPath $Zip).Length; Sha=(Get-Sha256 $Zip)}
}
function Get-FixtureHashes([string]$Path) {
    $value = [ordered]@{}
    foreach ($relative in $script:ManagedFiles) { $value[$relative] = Get-Sha256 (Get-ManagedPath $Path $relative) }
    return $value
}

try {
    $fixed = New-ReleaseFixture 'v0.11' 'GPT-Tweaks-Web.zip'
    $fixed.assets += (New-ReleaseFixture 'v0.11' 'GPT-Tweaks.zip').assets[0]
    $verified = ConvertTo-VerifiedPublicRelease $fixed
    Assert-True ($verified.Version -ceq '0.11' -and $verified.Url.EndsWith('/v0.11/GPT-Tweaks-Web.zip') -and
        $verified.Sha -ceq ('a' * 64) -and $verified.Bytes -eq 123) 'Wrong fixed Web transport asset.'
    $nextFixed = ConvertTo-VerifiedPublicRelease (New-ReleaseFixture 'v0.12' 'GPT-Tweaks-Web.zip')
    Assert-True ($nextFixed.Version -ceq '0.12' -and $nextFixed.Url.EndsWith('/v0.12/GPT-Tweaks-Web.zip')) '0.12 fixed Web transport asset mismatch.'
    $oldRelease = ConvertTo-VerifiedPublicRelease (New-ReleaseFixture 'v0.10.0' 'GPT-Tweaks-v0.10.0.zip')
    Assert-True ($oldRelease.Version -ceq '0.10.0' -and $oldRelease.Url.EndsWith('/v0.10.0/GPT-Tweaks-v0.10.0.zip')) 'Legacy asset migration failed.'
    Assert-True ((ConvertTo-ExtensionVersion '0.11') -eq (ConvertTo-ExtensionVersion '0.11.0')) 'Equivalent versions do not compare equally.'
    Assert-True ((ConvertTo-ExtensionVersion '0.12') -gt (ConvertTo-ExtensionVersion '0.9')) 'Numeric ordering lost.'
    Assert-True ((ConvertTo-ExtensionVersion '1.65535') -eq [version]'1.65535.0') 'Upper bound rejected.'
    foreach ($bad in @('0.011','0.11.00','v0.11','0.11.0.0','0.11-dev', "0.11`n")) {
        Assert-Throws { ConvertTo-ExtensionVersion $bad } 'Unexpected version format'
    }
    foreach ($bad in @('0.65536','0.0','0.0.0','0.1.65536')) {
        Assert-Throws { ConvertTo-ExtensionVersion $bad } 'Version outside'
    }
    Assert-Throws { ConvertTo-VerifiedPublicRelease (New-ReleaseFixture 'v0.11.0' 'GPT-Tweaks-v0.11.0.zip') } 'Expected a two-part release tag'
    Assert-Throws { ConvertTo-VerifiedPublicRelease (New-ReleaseFixture 'v0.10' 'GPT-Tweaks-Web.zip') } 'Expected a legacy three-part release tag'
    Assert-Throws { ConvertTo-VerifiedPublicRelease (New-ReleaseFixture 'v0.11' 'GPT-Tweaks.zip') } 'Missing or ambiguous'
    $malformedAsset = New-ReleaseFixture 'v0.11' 'GPT-Tweaks-Web.zip'
    $malformedAsset.assets[0].name = @('GPT-Tweaks-Web.zip')
    Assert-Throws { ConvertTo-VerifiedPublicRelease $malformedAsset } 'Missing or ambiguous'
    $fixed.assets += $fixed.assets[0]
    Assert-Throws { ConvertTo-VerifiedPublicRelease $fixed } 'Missing or ambiguous'
    $badRelease = New-ReleaseFixture 'v0.11' 'GPT-Tweaks-Web.zip'
    $officialUrl = $badRelease.assets[0].browser_download_url
    $badRelease.assets[0].browser_download_url = $officialUrl + '?other'
    Assert-Throws { ConvertTo-VerifiedPublicRelease $badRelease } 'Unexpected asset URL'
    $badRelease.assets[0].browser_download_url = $officialUrl
    $badRelease.assets[0].size = '123'
    Assert-Throws { ConvertTo-VerifiedPublicRelease $badRelease } 'Unexpected release asset size'
    $badRelease.assets[0].size = 20MB + 1
    Assert-Throws { ConvertTo-VerifiedPublicRelease $badRelease } 'Unexpected release asset size'
    $badRelease.assets[0].size = 123
    $badRelease.assets[0].digest = $null
    Assert-Throws { ConvertTo-VerifiedPublicRelease $badRelease } 'missing GitHub SHA-256'
    $badRelease.prerelease = $true
    Assert-Throws { ConvertTo-VerifiedPublicRelease $badRelease } 'Unsupported release tag'
    Write-Host 'PASS fixed/legacy release asset, exact URL, numeric version and metadata validation'

    $malformedManifest = Join-Path $root 'malformed-manifest.json'
    foreach ($payload in @(
        '{"name":["ChatGPT Tweaks"],"manifest_version":3,"version":"0.11"}',
        '{"name":"ChatGPT Tweaks","manifest_version":"3","version":"0.11"}',
        '{"name":"ChatGPT Tweaks","manifest_version":3,"version":"0.11","key":["value"]}'
    )) {
        Set-Content -LiteralPath $malformedManifest -Value $payload -Encoding UTF8
        Assert-Throws { Read-ExtensionManifest $malformedManifest } 'Unexpected manifest'
    }
    Write-Host 'PASS malformed manifest identity and key rejected'

    $source = Join-Path $root 'zip-input'
    $zip = Join-Path $root 'valid.zip'
    $stage = Join-Path $root 'stage'
    Initialize-Fixture $source '0.11' 'updated'
    New-Item -ItemType Directory -Path $stage | Out-Null
    [IO.Compression.ZipFile]::CreateFromDirectory($source, $zip)
    $release = Get-LocalReleaseFixture $zip
    $new = Initialize-VerifiedStage $zip $stage $release

    $first = New-TargetFixture 'forward' '0.10.0'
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
    Assert-True ($backup.Version -eq '0.10.0' -and (Test-InstalledFiles $saved[0].FullName $initialHashes)) 'Backup integrity mismatch.'
    Write-Host 'PASS update, manifest revision, unmanaged file preservation, fully verified no-op'

    Set-Content -LiteralPath (Get-ManagedPath $first 'src/content.js') -Value 'damaged same-version'
    Assert-True ((Complete-OrRecoverPublicUpdate $first $stage $new) -eq 'Updated') 'Same-version repair was skipped.'
    Assert-True (Test-InstalledFiles $first $new.Hashes) 'Same-version repair mismatch.'
    $latestSaved = @(Get-ChildItem -Directory (Split-Path -Parent $first) -Filter 'chatgpt-tweaks-backup-public-*' |
        Where-Object { (Read-BackupRecord $first $_.FullName).Version -ceq '0.11' })
    Assert-True ($latestSaved.Count -eq 1) 'Two-part backup version was not preserved.'
    Write-Host 'PASS same-version hash-based repair and two-part backup ledgers'

    # A 0.11 installation already has exactly the same managed paths. Its
    # existing updater must advance to 0.12 without relocation or new files.
    $nextSource = Join-Path $root 'next-zip-input'
    $nextZip = Join-Path $root 'next.zip'
    $nextStage = Join-Path $root 'next-stage'
    Initialize-Fixture $nextSource '0.12' 'next'
    New-Item -ItemType Directory -Path $nextStage | Out-Null
    [IO.Compression.ZipFile]::CreateFromDirectory($nextSource, $nextZip)
    $next = Initialize-VerifiedStage $nextZip $nextStage (Get-LocalReleaseFixture $nextZip '0.12')
    $from011 = New-TargetFixture 'forward-012' '0.11'
    $from011OldHashes = Get-FixtureHashes $from011
    $from011Sidecar = Join-Path $from011 'local-settings.json'
    Set-Content -LiteralPath $from011Sidecar -Value 'preserve user sidecar'
    $from011SidecarHash = Get-Sha256 $from011Sidecar
    Assert-True ((Complete-OrRecoverPublicUpdate $from011 $nextStage $next) -eq 'Updated') '0.11 to 0.12 update failed.'
    Assert-True (Test-InstalledFiles $from011 $next.Hashes) '0.12 installed integrity mismatch.'
    Assert-True ((Get-Sha256 $from011Sidecar) -eq $from011SidecarHash) '0.12 changed unmanaged sidecar.'
    Assert-True ((Complete-OrRecoverPublicUpdate $from011 $nextStage $next) -eq 'Current') '0.12 same version no-op failed.'
    $nextBackup = @(Get-ChildItem -Directory (Split-Path -Parent $from011) -Filter 'chatgpt-tweaks-backup-public-*')
    Assert-True ($nextBackup.Count -eq 1 -and (Read-BackupRecord $from011 $nextBackup[0].FullName).Version -ceq '0.11' -and
        (Test-InstalledFiles $nextBackup[0].FullName $from011OldHashes)) '0.12 did not retain the 0.11 backup.'
    $from010 = New-TargetFixture 'legacy-forward-012' '0.10.0'
    Assert-True ((Complete-OrRecoverPublicUpdate $from010 $nextStage $next) -eq 'Updated') '0.10 to 0.12 update failed.'
    Assert-True (Test-InstalledFiles $from010 $next.Hashes) 'Legacy folder 0.12 integrity mismatch.'
    Write-Host 'PASS fixed asset 0.11 and legacy folder to 0.12 update, verified backup and no-op'

    $key = New-TargetFixture 'key' '0.9.0' 'different-key'
    Assert-Throws { Complete-OrRecoverPublicUpdate $key $stage $new } 'manifest key mismatch'
    $equivalent = New-TargetFixture 'numeric-equivalent' '0.11.0'
    Assert-True ((Complete-OrRecoverPublicUpdate $equivalent $stage $new) -eq 'Updated') 'Equivalent numeric version was treated as a downgrade.'
    $equivalentBackup = @(Get-ChildItem -Directory (Split-Path -Parent $equivalent) -Filter 'chatgpt-tweaks-backup-public-*')[0].FullName
    Assert-True ((Read-BackupRecord $equivalent $equivalentBackup).Version -eq '0.11.0') 'Three-part backup version was not preserved.'
    $ahead = New-TargetFixture 'ahead' '0.12'
    Assert-Throws { Complete-OrRecoverPublicUpdate $ahead $stage $new } 'Downgrade blocked'
    $patchAhead = New-TargetFixture 'patch-ahead' '0.11.1'
    Assert-Throws { Complete-OrRecoverPublicUpdate $patchAhead $stage $new } 'Downgrade blocked'
    Write-Host 'PASS extension identity, equivalent numeric versions and downgrade gates'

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

    $locked = New-TargetFixture 'locked'
    $lockedBefore = Get-FixtureHashes $locked
    $lockPath = Join-Path (Split-Path -Parent $locked) '.chatgpt-tweaks-update.lock'
    $lock = [IO.File]::Open($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    try {
        $lockError = $null
        try { Complete-OrRecoverPublicUpdate $locked $stage $new | Out-Null } catch { $lockError = $_.Exception }
        Assert-True ($null -ne $lockError -and (Test-InstalledFiles $locked $lockedBefore)) 'Concurrent update did not stop before writing.'
    } finally { $lock.Dispose() }
    Assert-True (@(Get-ChildItem -Directory (Split-Path -Parent $locked) -Filter 'chatgpt-tweaks-backup-public-*').Count -eq 0) 'Concurrent update touched the backup area.'
    Write-Host 'PASS concurrent update lock guards against writes'

    $legacy = New-TargetFixture 'legacy'
    $legacyMarker = Join-Path (Split-Path -Parent $legacy) '.chatgpt-tweaks-pending'
    Set-Content -LiteralPath $legacyMarker -Value '{"Schema":"unknown"}'
    Assert-Throws { Complete-OrRecoverPublicUpdate $legacy '' $null -Recover } 'Unknown pending format'
    Assert-True (Test-Path -LiteralPath $legacyMarker) 'Legacy marker was removed.'
    Write-Host 'PASS unrecognized recovery marker preserved without modification'

    $modifiedRelease = [pscustomobject]@{Version='0.11'; Bytes=$release.Bytes; Sha=('0'*64)}
    Assert-Throws { Initialize-VerifiedStage $zip $stage $modifiedRelease } 'SHA-256 mismatch'
    $extraZip = Join-Path $root 'wrong.zip'
    [IO.File]::Copy($zip, $extraZip)
    $archive = [IO.Compression.ZipFile]::Open($extraZip, [IO.Compression.ZipArchiveMode]::Update)
    try { $archive.CreateEntry('../foreign.txt') | Out-Null } finally { $archive.Dispose() }
    Assert-Throws { Initialize-VerifiedStage $extraZip $stage (Get-LocalReleaseFixture $extraZip) } 'Unexpected or duplicate entry'
    $duplicatedZip = Join-Path $root 'duplicate.zip'
    [IO.File]::Copy($zip, $duplicatedZip)
    $archive = [IO.Compression.ZipFile]::Open($duplicatedZip, [IO.Compression.ZipArchiveMode]::Update)
    try { $archive.CreateEntry('manifest.json') | Out-Null } finally { $archive.Dispose() }
    Assert-Throws { Initialize-VerifiedStage $duplicatedZip $stage (Get-LocalReleaseFixture $duplicatedZip) } 'Unexpected or duplicate entry'
    $zipLink = Join-Path $root 'linked.zip'
    [IO.File]::Copy($zip, $zipLink)
    $archive = [IO.Compression.ZipFile]::Open($zipLink, [IO.Compression.ZipArchiveMode]::Update)
    try { $archive.GetEntry('src/content.js').ExternalAttributes = -1610612736 } finally { $archive.Dispose() } # Unix symlink type: 0xA0000000
    Assert-Throws { Initialize-VerifiedStage $zipLink $stage (Get-LocalReleaseFixture $zipLink) } 'Unexpected file type'
    $expandedZip = Join-Path $root 'expanded.zip'
    [IO.File]::Copy($zip, $expandedZip)
    $archive = [IO.Compression.ZipFile]::Open($expandedZip, [IO.Compression.ZipArchiveMode]::Update)
    try {
        $archive.GetEntry('src/content.js').Delete()
        $large = $archive.CreateEntry('src/content.js').Open()
        try {
            $block = [byte[]]::new(1MB)
            for ($i = 0; $i -lt 20; $i++) { $large.Write($block, 0, $block.Length) }
        } finally { $large.Dispose() }
    } finally { $archive.Dispose() }
    Assert-Throws { Initialize-VerifiedStage $expandedZip $stage (Get-LocalReleaseFixture $expandedZip) } 'Unexpected extracted asset size'
    $mismatchStage = Join-Path $root 'mismatch-stage'
    New-Item -ItemType Directory -Path $mismatchStage | Out-Null
    Assert-Throws { Initialize-VerifiedStage $zip $mismatchStage (Get-LocalReleaseFixture $zip '0.11.0') } 'ZIP manifest version differs'
    Write-Host 'PASS release SHA-256, version spelling and ZIP path/type/expanded size limits'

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
