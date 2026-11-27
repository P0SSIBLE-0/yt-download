[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$ExtensionId
)

$ErrorActionPreference = "Stop"

$HostName = "com.ytdownload.host"
$RegPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
$HostDir = $PSScriptRoot
$BatPath = Join-Path $HostDir "run-host.bat"
$ManifestPath = Join-Path $HostDir "$HostName.json"

if (-not (Test-Path -LiteralPath $BatPath)) {
    Write-Error "Missing launcher script: $BatPath"
    exit 1
}

$BatPath = (Resolve-Path -LiteralPath $BatPath).Path

if ([string]::IsNullOrWhiteSpace($ExtensionId)) {
    Write-Host ""
    Write-Host "Enter your unpacked Chrome Extension ID." -ForegroundColor Cyan
    Write-Host "You can find it on chrome://extensions (under 'YouTube Downloader') or in the extension popup."
    $ExtensionId = Read-Host "Extension ID"
}

$ExtensionId = $ExtensionId.Trim().ToLowerInvariant()
$ExtensionId = $ExtensionId -replace "^chrome-extension://", ""
$ExtensionId = $ExtensionId.TrimEnd("/")

if ($ExtensionId -notmatch "^[a-p]{32}$") {
    Write-Error "Invalid Chrome Extension ID '$ExtensionId'. Expected a 32-character ID (letters a-p) from chrome://extensions."
    exit 1
}

$manifestObj = [ordered]@{
    name            = $HostName
    description     = "YouTube Downloader Native Messaging Host"
    path            = $BatPath
    type            = "stdio"
    allowed_origins = @(
        "chrome-extension://$ExtensionId/"
    )
}

$json = $manifestObj | ConvertTo-Json -Depth 4
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($ManifestPath, $json + "`n", $utf8NoBom)

if (-not (Test-Path -LiteralPath $RegPath)) {
    New-Item -Path $RegPath -Force | Out-Null
}
Set-Item -Path $RegPath -Value $ManifestPath

Write-Host ""
Write-Host "Native Messaging host registered successfully." -ForegroundColor Green
Write-Host "  Host name    : $HostName"
Write-Host "  Extension ID : $ExtensionId"
Write-Host "  Host manifest: $ManifestPath"
Write-Host "  Launcher     : $BatPath"
Write-Host "  Registry key : $RegPath"
Write-Host ""

# Verify required tools on PATH
$missing = @()
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
    Write-Host "  [OK] node   : $($nodeCmd.Source)" -ForegroundColor Green
} else {
    Write-Warning "node was not found on PATH. Install Node.js 18+ (winget install OpenJS.NodeJS.LTS)."
    $missing += "node"
}

$ytdlpCmd = Get-Command yt-dlp -ErrorAction SilentlyContinue
if ($ytdlpCmd) {
    Write-Host "  [OK] yt-dlp : $($ytdlpCmd.Source)" -ForegroundColor Green
} else {
    Write-Warning "yt-dlp was not found on PATH. Install yt-dlp (winget install yt-dlp.yt-dlp)."
    $missing += "yt-dlp"
}

$ffmpegCmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
if ($ffmpegCmd) {
    Write-Host "  [OK] ffmpeg : $($ffmpegCmd.Source)" -ForegroundColor Green
} else {
    Write-Warning "ffmpeg was not found on PATH. Merging HD video+audio requires ffmpeg (winget install Gyan.FFmpeg)."
}

Write-Host ""
if ($missing.Count -gt 0) {
    Write-Warning "Some required tools are missing from PATH. Install them and restart Chrome before downloading."
} else {
    Write-Host "Setup complete. Reload the extension or YouTube tab and click the download icon." -ForegroundColor Cyan
}
