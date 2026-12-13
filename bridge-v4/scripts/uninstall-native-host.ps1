<#
.SYNOPSIS
Narrow, reviewable Native Messaging Host uninstallation script for Bridge V4 Extension Prototype.
Only removes HKCU:\SOFTWARE\Google\Chrome\NativeMessagingHosts\com.jma.bridge_v4_ext_exp
after verifying exact non-empty ownership against this prototype's generated manifest.
Refuses removal if the registry value is missing, empty, unreadable, or points elsewhere.
#>
param(
    [switch]$DryRun,
    [switch]$Execute
)

$ErrorActionPreference = "Stop"

function Assert-ExactNativeHostOwnership {
    param(
        [Parameter(Mandatory = $false)][AllowNull()][AllowEmptyString()][object]$RawRegistryValue,
        [Parameter(Mandatory = $true)][string]$RegistryPath,
        [Parameter(Mandatory = $true)][string]$ExpectedManifestPath,
        [Parameter(Mandatory = $false)][bool]$ReadSucceeded = $true
    )

    if (-not $ReadSucceeded) {
        throw "OWNERSHIP_UNREADABLE_ABORT: Failed to read default value of '$RegistryPath'. Refusing to remove."
    }
    if ($null -eq $RawRegistryValue -or -not ($RawRegistryValue -is [string]) -or [string]::IsNullOrWhiteSpace($RawRegistryValue)) {
        throw "OWNERSHIP_EMPTY_VALUE_ABORT: Default value of '$RegistryPath' is empty or missing. Refusing to remove."
    }
    $actualFull = [System.IO.Path]::GetFullPath($RawRegistryValue.Trim())
    $expectedFull = [System.IO.Path]::GetFullPath($ExpectedManifestPath)
    if (-not [string]::Equals($actualFull, $expectedFull, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "OWNERSHIP_MISMATCH_ABORT: '$RegistryPath' points to '$RawRegistryValue', expected '$ExpectedManifestPath'. Refusing to remove."
    }
    return $actualFull
}

function Invoke-PrototypeUninstall {
    param(
        [bool]$IsDryRun = $true,
        [string]$ProtoRootPath = (Split-Path -Parent $PSScriptRoot)
    )

    $HostName = "com.jma.bridge_v4_ext_exp"
    $RegPath = "HKCU:\SOFTWARE\Google\Chrome\NativeMessagingHosts\$HostName"
    $GeneratedManifest = Join-Path $ProtoRootPath "host\native-host-manifest.generated.json"

    $regExists = Test-Path -LiteralPath $RegPath
    $manifestExists = Test-Path -LiteralPath $GeneratedManifest

    if ($regExists) {
        $readOk = $false
        $rawVal = $null
        try {
            $key = Get-Item -LiteralPath $RegPath -ErrorAction Stop
            $rawVal = $key.GetValue("", $null)
            $readOk = $true
        } catch {
            $readOk = $false
        }
        $null = Assert-ExactNativeHostOwnership `
            -RawRegistryValue $rawVal `
            -RegistryPath $RegPath `
            -ExpectedManifestPath $GeneratedManifest `
            -ReadSucceeded $readOk
    }

    if ($IsDryRun) {
        Write-Output "[DRY-RUN] No registry keys or files removed."
        Write-Output "[DRY-RUN] Registry key exists ($RegPath): $regExists"
        Write-Output "[DRY-RUN] Generated manifest exists ($GeneratedManifest): $manifestExists"
        return
    }

    if ($regExists) {
        Remove-Item -LiteralPath $RegPath -Force
        Write-Output "Removed registry key: $RegPath"
    }
    if ($manifestExists) {
        Remove-Item -LiteralPath $GeneratedManifest -Force
        Write-Output "Removed generated manifest: $GeneratedManifest"
    }
    if (-not $regExists -and -not $manifestExists) {
        Write-Output "Nothing to uninstall; already clean."
    }
}

# Run main workflow only when executed directly (allows dot-sourcing Assert-ExactNativeHostOwnership in tests)
if ($MyInvocation.InvocationName -ne '.') {
    if (-not $Execute) { $DryRun = $true }
    Invoke-PrototypeUninstall -IsDryRun ([bool]$DryRun)
}
