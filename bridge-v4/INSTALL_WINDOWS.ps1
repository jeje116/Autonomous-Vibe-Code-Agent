param([Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$')][string]$UserId,[switch]$Execute,[switch]$AutoApproveTools)
$ErrorActionPreference='Stop'
Set-Location $PSScriptRoot
$nodeExe='C:/Program Files/nodejs/node.exe'
if (!(Test-Path $nodeExe)) {throw 'Pasang Node.js 24 di lokasi standar.'}
$nodeVer=(& $nodeExe -v) 2>$null
if ($LASTEXITCODE -ne 0 -or $nodeVer -notmatch '^v24\.') {throw "Pasang Node.js 24 di lokasi standar (ditemukan: $nodeVer)."}
if (!(Test-Path "$env:USERPROFILE/.gemini/bin/agy.exe")) {throw 'Antigravity CLI belum ditemukan.'}
Write-Host "User $UserId | CLI tool auto-approval for authorized plans: $($AutoApproveTools.IsPresent) | Sandbox: ON"
if ($AutoApproveTools) {
    $cliHelp=& $nodeExe -e "const r=require('child_process').spawnSync(process.argv[1],['--help'],{encoding:'utf8'});console.log(r.stdout+r.stderr);process.exit(r.status??1)" "$env:USERPROFILE/.gemini/bin/agy.exe"
    $cliHelp=$cliHelp -join [Environment]::NewLine
    if ($LASTEXITCODE -ne 0 -or $cliHelp -notmatch '--sandbox' -or $cliHelp -notmatch '--dangerously-skip-permissions') { throw 'CLI tidak mendukung izin otomatis dengan sandbox.' }
}
if (!$Execute) { & ./scripts/install-native-host.ps1 -DryRun; return }
$configPath=Join-Path $PSScriptRoot 'config/allowed_room.json'
if (Test-Path $configPath) {throw 'Konfigurasi lokal sudah ada. Periksa sebelum mengganti.'}
if (Test-Path 'HKCU:/SOFTWARE/Google/Chrome/NativeMessagingHosts/com.jma.bridge_v4_ext_exp') {throw 'Host Bridge sudah terpasang. Periksa instalasi sebelumnya.'}
$configJson=@{autoApproveToolsUserId=$(if ($AutoApproveTools) {$UserId} else {$null});bridgeMode='account_rooms';configured=$true;userId=$UserId;projectsRoot="$env:USERPROFILE/TALOS-Projects";gptOnlyDbPath='state/v4_gpt_rooms.sqlite';excludeTitleSuffix='- DONE'} | ConvertTo-Json
$createdConfig=$false
try {
    [System.IO.File]::WriteAllText($configPath, $configJson, [System.Text.UTF8Encoding]::new($false))
    $createdConfig=$true
    & ./scripts/install-native-host.ps1 -Execute
    if ($LASTEXITCODE -ne 0) { throw "install-native-host.ps1 gagal (exit code $LASTEXITCODE)." }
} catch {
    if ($createdConfig -and (Test-Path $configPath)) {
        Remove-Item -Path $configPath -Force -ErrorAction SilentlyContinue
    }
    throw
}
