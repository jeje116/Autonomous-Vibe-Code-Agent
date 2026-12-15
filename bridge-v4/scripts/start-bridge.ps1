param([switch]$CheckOnly)
$ErrorActionPreference='Stop'
Set-Location (Split-Path $PSScriptRoot)
$node='C:\Program Files\nodejs\node.exe'
$agy="$env:USERPROFILE\.gemini\bin\agy.exe"
if ((& $node -v) -notmatch '^v24\.') { throw 'Perlu Node.js 24' }
$key='HKCU:\SOFTWARE\Google\Chrome\NativeMessagingHosts\com.jma.bridge_v4_ext_exp'
$expected=Join-Path $PWD 'host\native-host-manifest.generated.json'
$actual=if(Test-Path $key){(Get-Item $key).GetValue('')}
if ($actual -ne $expected -or !(Test-Path $expected)) {throw "Host berbeda/belum terpasang: $actual. Lihat MANUAL_INSTALLATION.md bagian Migrasi."}
$manifest=Get-Content $expected -Raw | ConvertFrom-Json
if ($manifest.path -ne (Join-Path $PWD 'host\launch-native-host.cmd') -or !(Test-Path $manifest.path)) {throw 'Launcher host tidak sesuai'}
$c=Get-Content config\allowed_room.json -Raw | ConvertFrom-Json
if ($c.bridgeMode -ne 'account_rooms' -or !$c.userId -or !$c.configured -or !$c.projectsRoot) {throw 'Periksa konfigurasi account_rooms'}
if (!(Test-Path ..\base_agents\AGENTS.md)) {throw 'base_agents tidak lengkap'}
Write-Host "User $($c.userId) | $($c.projectsRoot)"
$models=& $agy models
if ($LASTEXITCODE -ne 0) {throw 'Periksa login agy'}
& $agy usage
if ($LASTEXITCODE -ne 0) {throw 'Tidak dapat membaca kuota'}
$levels=@('low','medium','high','xhigh')
if ($CheckOnly) { $models | Select-String 'gemini-4-hydrogen'; Write-Host 'Pemeriksaan lokal selesai. Worker belum dijalankan.'; return }
$choice=Read-Host 'Hydrogen 1 Low [Enter], 2 Medium, 3 High, 4 XHigh. Jika kuota habis atau user salah pilih Q'
if ($choice -eq 'q') {return}
if (!$choice) {$choice='1'}
if ($choice -notmatch '^[1-4]$') {throw 'Pilihan tidak valid'}
$level=$levels[([int]$choice - 1)]
if (!($models -match "^gemini-4-hydrogen-$level\s")) {throw 'Model tidak tersedia'}
Write-Host "Semua room: Hydrogen $level. Ctrl+C untuk berhenti."
& $node host/gpt_worker.mjs --hydrogen $level
exit $LASTEXITCODE
