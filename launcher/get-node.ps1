# Downloads a private copy of Node.js for VoiceScript Studio into launcher\runtime
# (used by start-windows.bat on the first launch). Nothing is installed on the
# system and no administrator rights are needed. Works with Windows PowerShell 5.1.
param(
  [Parameter(Mandatory = $true)][string]$Version,
  [Parameter(Mandatory = $true)][string]$Dest
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'     # the progress bar makes Invoke-WebRequest very slow in PowerShell 5
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
$name = "node-$Version-win-$arch"
$base = "https://nodejs.org/dist/$Version"
$work = Join-Path ([IO.Path]::GetTempPath()) ("voicescript-node-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
try {
  $zip = Join-Path $work "$name.zip"
  Write-Host "Downloading Node.js $Version ($arch, about 30 MB)..."
  Invoke-WebRequest -Uri "$base/$name.zip" -OutFile $zip -UseBasicParsing
  $sums = Invoke-WebRequest -Uri "$base/SHASUMS256.txt" -UseBasicParsing
  $text = if ($sums.Content -is [byte[]]) { [Text.Encoding]::ASCII.GetString($sums.Content) } else { [string]$sums.Content }
  $line = ($text -split "`r?`n") | Where-Object { $_ -match ("\s" + [Regex]::Escape("$name.zip") + "$") } | Select-Object -First 1
  if (-not $line) { throw "No checksum is published for $name.zip." }
  $want = ($line -split '\s+')[0].ToLower()
  $got = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLower()
  if ($want -ne $got) { throw "The Node.js download is damaged (checksum mismatch). Start again." }
  Write-Host "Unpacking..."
  Expand-Archive -Path $zip -DestinationPath $work -Force
  if (Test-Path $Dest) { Remove-Item -Recurse -Force $Dest }
  $parent = Split-Path -Parent $Dest
  if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent | Out-Null }
  Move-Item -Path (Join-Path $work $name) -Destination $Dest
  Write-Host "Node.js is ready."
} catch {
  Write-Host ""
  Write-Host ("ERROR: " + $_.Exception.Message)
  exit 1
} finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
exit 0
