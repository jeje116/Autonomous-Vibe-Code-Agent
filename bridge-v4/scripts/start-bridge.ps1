param([switch]$CheckOnly,[switch]$Options)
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
if ($c.autoApproveToolsUserId -and $c.autoApproveToolsUserId -eq $c.userId) {Write-Host 'CLI tools: AUTO for authorized plans | Sandbox ON'}
elseif ($c.autoApproveToolsFor) {Write-Host "CLI tools: local exception for $($c.autoApproveToolsFor.projectId)"}
else {Write-Host 'CLI tools: default'}
Write-Host "User $($c.userId) | $($c.projectsRoot)"
if (!(Test-Path $agy)) {throw 'Antigravity CLI belum terpasang'}
$pref='config\model.local.json'
$family='gemini-4-hydrogen'
$level='low'
if (Test-Path $pref) {
    $saved=Get-Content $pref -Raw | ConvertFrom-Json
    $family=$saved.family
    $level=$saved.level
}
if ($Options) {
    Write-Host "Saat ini: $family / $level"
    $choice=Read-Host '1 Model dan thinking level | 2 Kuota | Enter kembali'
    if ($choice -eq '2') { & $agy usage; exit $LASTEXITCODE }
    if ($choice -ne '1') {return}
    $models=& $agy models
    if ($LASTEXITCODE -ne 0) {throw 'Periksa login agy'}
    $list=@($models | ForEach-Object {if ($_ -match '^([a-z0-9.-]+)-(low|medium|high|xhigh)\s') {$Matches[1]}} | Sort-Object -Unique)
    for ($i=0;$i -lt $list.Count;$i++) {Write-Host "$($i+1) $($list[$i])"}
    $n=Read-Host 'Nomor model'
    if ($n -notmatch '^[1-9][0-9]*$' -or [int]$n -gt $list.Count) {throw 'Model tidak valid'}
    $family=$list[([int]$n-1)]
    $levels=@('low','medium','high','xhigh') | Where-Object {$models -match ('^'+[regex]::Escape($family)+'-'+$_+'\s')}
    $level=Read-Host "Thinking level ($($levels -join ', '))"
    if ($level -cnotin $levels) {throw 'Level tidak tersedia'}
    @{family=$family;level=$level} | ConvertTo-Json | Set-Content $pref -Encoding ascii
    Write-Host "Tersimpan: $family / $level. Berlaku saat worker dijalankan kembali."
    return
}
if ($family -cnotmatch '^[a-z0-9][a-z0-9.-]+$' -or $level -cnotin @('low','medium','high','xhigh')) {throw 'Pilihan model tidak valid'}
Write-Host "Model: $family | Thinking: $level"
if ($CheckOnly) {Write-Host 'Konfigurasi lokal cocok. Worker belum dijalankan.'; return}
Write-Host 'Menunggu extension Chrome. Ctrl+C untuk berhenti.'
& $node host/gpt_worker.mjs --family $family --hydrogen $level
exit $LASTEXITCODE
