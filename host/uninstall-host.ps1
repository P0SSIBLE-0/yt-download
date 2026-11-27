[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"

$HostName = "com.ytdownload.host"
$RegPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
$ManifestPath = Join-Path $PSScriptRoot "$HostName.json"

if (Test-Path -LiteralPath $RegPath) {
    Remove-Item -Path $RegPath -Recurse -Force
    Write-Host "Removed registry key: $RegPath" -ForegroundColor Green
} else {
    Write-Host "Registry key not present (already removed): $RegPath" -ForegroundColor Yellow
}

$templateObj = [ordered]@{
    name            = $HostName
    description     = "YouTube Downloader Native Messaging Host"
    path            = "REPLACE_WITH_ABSOLUTE_PATH_TO_RUN_HOST_BAT"
    type            = "stdio"
    allowed_origins = @(
        "chrome-extension://<EXTENSION_ID>/"
    )
}

$json = $templateObj | ConvertTo-Json -Depth 4
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($ManifestPath, $json + "`n", $utf8NoBom)

Write-Host "Restored template manifest: $ManifestPath" -ForegroundColor Green
