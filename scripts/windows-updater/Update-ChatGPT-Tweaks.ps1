# Compatible with Windows PowerShell 5.1. This updater changes only the
# managed public Web extension assets; it does not automate the browser.
[CmdletBinding()]
param(
    [string]$Target,
    [switch]$Check,
    [switch]$Rollback
)
$ErrorActionPreference = 'Stop'
$script:ManagedFiles = @(
    'icons/icon-16.png','icons/icon-32.png','icons/icon-48.png','icons/icon-128.png',
    'popup/popup.css','popup/popup.html','popup/popup.js','src/content.js','src/tweaks.js',
    'src/vendor-fflate-LICENSE.txt','src/vendor-fflate.js','src/zip-bridge.html',
    'src/zip-bridge.js','src/zip-worker.js','manifest.json'
)
$script:ReleasePrefix = 'https://github.com/NAEGYEIN/GPT-Tweaks/releases/download/'
$script:MaxZipBytes = 20MB
$script:JournalSchema = 'gpt-tweaks/public-updater/1'

function Get-ManagedPath([string]$Root, [string]$Relative) {
    if ($script:ManagedFiles -cnotcontains $Relative) { throw 'Unexpected managed file.' }
    $current = $Root
    foreach ($part in $Relative.Split('/')) {
        $current = Join-Path $current $part
        Assert-NoReparse $current
    }
    return $current
}

function Assert-NoReparse([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($null -ne $item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Link or junction is not allowed: $Path"
    }
}

function Get-VerifiedTarget([string]$Path) {
    $Path = $Path.Trim().Trim('"')
    if (!(Test-Path -LiteralPath $Path -PathType Container)) { throw 'The existing installation directory was not found.' }
    $resolved = (Resolve-Path -LiteralPath $Path).ProviderPath
    if ((Split-Path -Leaf $resolved) -ine 'chatgpt-tweaks') { throw 'Select the existing chatgpt-tweaks directory, not its parent.' }
    for ($p = $resolved; $p; $p = Split-Path -Parent $p) {
        Assert-NoReparse $p
    }
    return $resolved
}

function Get-Sha256([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Read-PublicRelease {
    # The fixed repository, exact asset URL and GitHub SHA-256 bind downloaded
    # bytes to a single published public release.
    $record = Invoke-RestMethod -Uri 'https://api.github.com/repos/NAEGYEIN/GPT-Tweaks/releases/latest' `
        -UserAgent 'GPT-Tweaks-Windows-Updater' -TimeoutSec 30
    $tag = [regex]::Match([string]$record.tag_name, '^v([0-9]+\.[0-9]+\.[0-9]+)$')
    if ($record.draft -or $record.prerelease -or !$tag.Success) { throw 'Unsupported release tag.' }
    $version = $tag.Groups[1].Value
    if ([version]$version -lt [version]'0.8.2') { throw 'Release is below the public updater baseline.' }
    $name = "GPT-Tweaks-v$version.zip"
    $assets = @($record.assets | Where-Object { $_.name -ceq $name })
    if ($assets.Count -ne 1) { throw "Missing or ambiguous release asset: $name" }
    $asset = $assets[0]
    $expectedUrl = $script:ReleasePrefix + "v$version/$name"
    $digest = [regex]::Match([string]$asset.digest, '^sha256:([a-fA-F0-9]{64})$')
    if ($asset.browser_download_url -cne $expectedUrl -or !$digest.Success) { throw 'Unexpected asset URL or missing GitHub SHA-256.' }
    if ($asset.size -lt 1 -or $asset.size -gt $script:MaxZipBytes) { throw 'Unexpected release asset size.' }
    return [pscustomobject]@{ Version=$version; Url=$expectedUrl; Bytes=[long]$asset.size; Sha=$digest.Groups[1].Value.ToLowerInvariant() }
}

function Read-ExtensionManifest([string]$Path) {
    $object = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($object.name -cne 'ChatGPT Tweaks' -or $object.manifest_version -ne 3 -or
        $object.version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') { throw 'Unexpected manifest identity or version.' }
    return $object
}

function Initialize-VerifiedStage([string]$Zip, [string]$Stage, $Release) {
    if ((Get-Item -LiteralPath $Zip).Length -ne $Release.Bytes -or (Get-Sha256 $Zip) -cne $Release.Sha) {
        throw 'Release ZIP size or SHA-256 mismatch; no installation file was changed.'
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($Zip)
    try {
        $entries = @{}
        $expanded = 0L
        foreach ($entry in $archive.Entries) {
            $name = $entry.FullName
            if ($name -cin @('icons/','popup/','src/') -and $entry.Length -eq 0) { continue }
            if ($script:ManagedFiles -cnotcontains $name -or $entries.ContainsKey($name)) {
                throw "Unexpected or duplicate entry in ZIP: $name"
            }
            $expanded += $entry.Length
            if ($entry.Length -le 0 -or $expanded -gt $script:MaxZipBytes) { throw 'Unexpected extracted asset size.' }
            $entries[$name] = $entry
        }
        if ($entries.Count -ne $script:ManagedFiles.Count) { throw 'Required files are missing from the release ZIP.' }
        $hashes = [ordered]@{}
        foreach ($relative in $script:ManagedFiles) {
            $dest = Get-ManagedPath $Stage $relative
            New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
            $from = $entries[$relative].Open()
            try { $hashes[$relative] = (Get-FileHash -InputStream $from -Algorithm SHA256).Hash.ToLowerInvariant() }
            finally { $from.Dispose() }
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[$relative], $dest, $false)
            if ((Get-Sha256 $dest) -cne $hashes[$relative]) { throw 'Staged file integrity error.' }
        }
        $manifest = Read-ExtensionManifest (Get-ManagedPath $Stage 'manifest.json')
        if ($manifest.version -cne $Release.Version) { throw 'ZIP manifest version differs from the release tag.' }
        return [pscustomobject]@{ Version=$Release.Version; Manifest=$manifest; Hashes=$hashes }
    } finally { $archive.Dispose() }
}

function New-BackupRecord([string]$Target, [string]$Backup, $Current) {
    $hashes = [ordered]@{}
    foreach ($relative in $script:ManagedFiles) {
        $from = Get-ManagedPath $Target $relative
        if (!(Test-Path -LiteralPath $from)) { $hashes[$relative] = $null; continue }
        if (!(Test-Path -LiteralPath $from -PathType Leaf)) { throw "Not a managed file: $from" }
        $to = Get-ManagedPath $Backup $relative
        New-Item -ItemType Directory -Path (Split-Path -Parent $to) -Force | Out-Null
        $hashes[$relative] = Get-Sha256 $from
        [IO.File]::Copy($from, $to, $false)
        if ((Get-Sha256 $to) -cne $hashes[$relative]) { throw 'Backup integrity check failed.' }
    }
    $record = [ordered]@{ Schema=$script:JournalSchema; Target=$Target; Version=$Current.version; Hashes=$hashes }
    Write-UpdateRecord (Join-Path $Backup 'gpt-tweaks-backup.json') $record
    return $record
}

function Write-UpdateRecord([string]$Path, $Record) {
    $temp = $Path + '.tmp-' + [Guid]::NewGuid().ToString('N')
    Assert-NoReparse $Path
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes(($Record | ConvertTo-Json -Depth 5))
        $file = [IO.File]::Open($temp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try { $file.Write($bytes, 0, $bytes.Length); $file.Flush($true) } finally { $file.Dispose() }
        [IO.File]::Move($temp, $Path)
    } finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
    }
}

function Test-InstalledFiles([string]$Target, $Hashes) {
    foreach ($relative in $script:ManagedFiles) {
        $path = Get-ManagedPath $Target $relative
        if ($null -eq $Hashes[$relative]) {
            if (Test-Path -LiteralPath $path) { return $false }
        } elseif (!(Test-Path -LiteralPath $path -PathType Leaf) -or (Get-Sha256 $path) -cne $Hashes[$relative]) {
            return $false
        }
    }
    return $true
}

function Read-BackupRecord([string]$Target, [string]$Backup) {
    Assert-NoReparse $Backup
    $path = Join-Path $Backup 'gpt-tweaks-backup.json'
    Assert-NoReparse $path
    $record = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($record.Schema -cne $script:JournalSchema -or $record.Target -cne $Target -or
        $record.Version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') { throw 'Backup is not verified for this installation.' }
    $hashes = [ordered]@{}
    foreach ($relative in $script:ManagedFiles) {
        $property = $record.Hashes.PSObject.Properties[$relative]
        if ($null -eq $property) { throw 'Backup hashes are incomplete.' }
        $hash = $property.Value
        if ($null -ne $hash -and $hash -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid backup SHA-256.' }
        $hashes[$relative] = $hash
    }
    if ($null -eq $hashes['manifest.json'] -or !(Test-InstalledFiles $Backup $hashes)) { throw 'Backup integrity check failed; recovery marker retained.' }
    return [pscustomobject]@{ Version=$record.Version; Hashes=$hashes }
}

function Copy-ManagedFile([string]$Root, [string]$Relative, [string]$Source) {
    $dest = Get-ManagedPath $Root $Relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
    [IO.File]::Copy($Source, $dest, $true)
}

function Restore-VerifiedBackup([string]$Target, [string]$Backup) {
    $record = Read-BackupRecord $Target $Backup
    foreach ($relative in $script:ManagedFiles) {
        $path = Get-ManagedPath $Target $relative
        $hash = $record.Hashes[$relative]
        if ($null -eq $hash) {
            if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path -Force }
            elseif (Test-Path -LiteralPath $path) { throw "Unexpected directory instead of a managed file: $path" }
        } elseif (!(Test-Path -LiteralPath $path -PathType Leaf) -or (Get-Sha256 $path) -cne $hash) {
            Copy-ManagedFile $Target $relative (Get-ManagedPath $Backup $relative)
        }
    }
    if (!(Test-InstalledFiles $Target $record.Hashes) -or
        (Read-ExtensionManifest (Get-ManagedPath $Target 'manifest.json')).version -cne $record.Version) {
        throw 'Rollback did not restore all verified files.'
    }
}

function Complete-OrRecoverPublicUpdate([string]$Target, [string]$Stage, $New, [switch]$Recover) {
    $parent = Split-Path -Parent $Target
    $lockPath = Join-Path $parent '.chatgpt-tweaks-update.lock'
    $marker = Join-Path $parent '.chatgpt-tweaks-pending'
    $oldRecovery = Join-Path $parent '.chatgpt-tweaks-recovery'
    Assert-NoReparse $lockPath
    $lock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    try {
        if (Test-Path -LiteralPath $oldRecovery) { throw "Existing recovery marker requires review and was left untouched: $oldRecovery" }
        if ($Recover) {
            Assert-NoReparse $marker
            if (!(Test-Path -LiteralPath $marker -PathType Leaf)) { throw 'No recoverable pending update for this installation.' }
            $pending = Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($pending.Schema -cne $script:JournalSchema -or $pending.Target -cne $Target -or
                $pending.Backup -cnotmatch '^chatgpt-tweaks-backup-public-[a-f0-9]{32}$') { throw 'Unknown pending format; left untouched.' }
            $backup = Join-Path $parent $pending.Backup
            Restore-VerifiedBackup $Target $backup
            Remove-Item -LiteralPath $marker -Force
            Write-Host "Rollback verified. Backup kept at $backup"
            return 'Restored'
        }
        if (Test-Path -LiteralPath $marker) { throw "Another update is pending; left untouched: $marker" }
        $current = Read-ExtensionManifest (Get-ManagedPath $Target 'manifest.json')
        if ([version]$current.version -gt [version]$New.Version) { throw 'Downgrade blocked.' }
        $oldKey = $current.PSObject.Properties['key']
        $newKey = $New.Manifest.PSObject.Properties['key']
        if (($null -eq $oldKey) -ne ($null -eq $newKey) -or ($null -ne $oldKey -and $oldKey.Value -cne $newKey.Value)) {
            throw 'Extension ID continuity could not be verified: manifest key mismatch.'
        }
        if (Test-InstalledFiles $Target $New.Hashes) { Write-Host "Already installed and verified: v$($New.Version)"; return 'Current' }
        $leaf = 'chatgpt-tweaks-backup-public-' + [Guid]::NewGuid().ToString('N')
        $backup = Join-Path $parent $leaf
        New-Item -ItemType Directory -Path $backup | Out-Null
        $save = New-BackupRecord $Target $backup $current
        if (!(Test-InstalledFiles $Target $save.Hashes)) { throw 'Existing extension changed during backup; no installation file was changed.' }
        Write-UpdateRecord $marker ([ordered]@{ Schema=$script:JournalSchema; Target=$Target; Backup=$leaf })
        try {
            foreach ($relative in $script:ManagedFiles) {
                $dest = Get-ManagedPath $Target $relative
                if ((Test-Path -LiteralPath $dest -PathType Leaf) -and (Get-Sha256 $dest) -ceq $New.Hashes[$relative]) { continue }
                Copy-ManagedFile $Target $relative (Get-ManagedPath $Stage $relative)
                if ((Get-Sha256 $dest) -cne $New.Hashes[$relative]) { throw "Copy verification failed: $relative" }
            }
            if (!(Test-InstalledFiles $Target $New.Hashes)) { throw 'Final install verification failed.' }
        } catch {
            $updateFailure = $_.Exception.Message
            try {
                Restore-VerifiedBackup $Target $backup
                Remove-Item -LiteralPath $marker -Force
            } catch {
                throw "Update failed: $updateFailure. Rollback not verified: $($_.Exception.Message). Do not remove '$marker' or '$backup'."
            }
            throw "Update failed: $updateFailure. Original files were restored and verified. Backup kept at '$backup'."
        }
        Remove-Item -LiteralPath $marker -Force
        Write-Host "Installed and verified v$($New.Version). Backup kept at $backup"
        return 'Updated'
    } finally { $lock.Dispose() }
}

function Confirm-InstallAction([string]$Target, [string]$Token) {
    if ($env:OS -eq 'Windows_NT' -and @(Get-Process -Name chrome,brave,msedge,chromium -ErrorAction SilentlyContinue).Count) {
        throw 'Close Chrome, Brave, Edge and Chromium before moving installation files.'
    }
    Write-Host "Existing extension: $Target"
    Write-Host 'Pause synchronization on both PCs if this directory is synced. Keep the existing browser profile and extension entry.'
    if ((Read-Host "Type $Token to confirm, or press Enter to cancel") -cne $Token) { return $false }
    return $true
}

function Invoke-Updater {
    if ($Check -and $Rollback) { throw '-Check and -Rollback cannot be combined.' }
    if ($Rollback) {
        if (!$Target) { $Target = Read-Host 'Existing chatgpt-tweaks directory' }
        $path = Get-VerifiedTarget $Target
        if (Confirm-InstallAction $path 'ROLLBACK') { Complete-OrRecoverPublicUpdate $path '' $null -Recover | Out-Null }
        else { Write-Host 'Canceled. Nothing changed.' }
        return
    }
    if ($env:OS -eq 'Windows_NT') { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 }
    $release = Read-PublicRelease
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('gpt-tweaks-updater-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $temp | Out-Null
    try {
        $zip = Join-Path $temp 'extension.zip'
        $stage = Join-Path $temp 'extension'
        New-Item -ItemType Directory -Path $stage | Out-Null
        Invoke-WebRequest -Uri $release.Url -UseBasicParsing -TimeoutSec 60 -OutFile $zip
        $new = Initialize-VerifiedStage $zip $stage $release
        if ($Check) { Write-Host "Verified official v$($new.Version) Web ZIP; no installation files changed."; return }
        if (!$Target) { $Target = Read-Host 'Existing chatgpt-tweaks directory' }
        $path = Get-VerifiedTarget $Target
        if (Confirm-InstallAction $path ("PUBLIC-" + $new.Version)) { Complete-OrRecoverPublicUpdate $path $stage $new | Out-Null }
        else { Write-Host 'Canceled. Nothing changed.' }
    } finally { Remove-Item -LiteralPath $temp -Recurse -Force }
}

if ($MyInvocation.InvocationName -ne '.') {
    try { Invoke-Updater; exit 0 }
    catch { Write-Error -ErrorAction Continue $_.Exception.Message; exit 1 }
}
