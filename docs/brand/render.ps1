# Renders the SVGs in this folder to PNG with headless Microsoft Edge.
# Run from anywhere: powershell -File docs/brand/render.ps1
# Edge reports progress on stderr, so don't treat stderr as a failure.
$ErrorActionPreference = 'Continue'
$here = $PSScriptRoot
$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$out = Join-Path $here 'png'
New-Item -ItemType Directory -Force $out | Out-Null

# name, width, height, scale
$jobs = @(
  @('github-social-preview', 1280, 640, 1),
  @('readme-banner', 1280, 320, 2),
  @('linkedin-post-landscape', 1200, 627, 1),
  @('linkedin-post-landscape', 1200, 627, 2),
  @('linkedin-post-square', 1080, 1080, 1),
  @('linkedin-cover', 1584, 396, 1),
  @('mark', 512, 512, 1)
)
$profile = Join-Path $env:TEMP 'switchboard-render-profile'
foreach ($j in $jobs) {
  $name, $w, $h, $s = $j
  $suffix = if ($s -gt 1) { "@${s}x" } else { '' }
  $png = Join-Path $out "$name$suffix.png"
  $src = 'file:///' + ((Join-Path $here "$name.svg") -replace '\\', '/')
  & $edge --headless=new --disable-gpu --hide-scrollbars --user-data-dir="$profile" `
    --force-device-scale-factor=$s --window-size="$w,$h" --screenshot="$png" $src 2>&1 | Out-Null
  Write-Output "$png"
}
