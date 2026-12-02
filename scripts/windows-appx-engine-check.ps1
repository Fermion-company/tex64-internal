# Installs the AppX a release build produced on this machine, runs the
# real-time preview engine from inside the installed package, and removes the
# package again. For a throwaway CI runner: it trusts a certificate made on
# the spot and switches on developer mode. Never run it on a user's PC, and
# never upload the signed copy it makes (the Store signs the real package).
#
#   pwsh scripts/windows-appx-engine-check.ps1 -AppxPath dist\TeX64-1.2.3-win-x64.appx -OutDir $env:RUNNER_TEMP\appx-check
#
# What it answers: with a package identity, does the engine still start,
# clone the resident LuaLaTeX and answer keystrokes from checkpoints?
# scripts/check-live-preview-engine.cjs --packaged does the engine part.
param(
  [Parameter(Mandatory = $true)][string]$AppxPath,
  [Parameter(Mandatory = $true)][string]$OutDir,
  [int]$TimeoutSeconds = 420
)
$ErrorActionPreference = 'Stop'
$AppxPath = (Resolve-Path -LiteralPath $AppxPath).Path
New-Item -ItemType Directory -Force $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path
$repo = Split-Path -Parent $PSScriptRoot

function Find-SdkTool([string]$name) {
  $tool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin" -Filter $name -File -Recurse |
    Where-Object { $_.FullName -match '\\x64\\' } | Sort-Object FullName -Descending | Select-Object -First 1
  if (-not $tool) { throw "$name was not found in the Windows SDK" }
  $tool.FullName
}
$makeAppx = Find-SdkTool 'makeappx.exe'
$signTool = Find-SdkTool 'signtool.exe'

# --- what the package says it is --------------------------------------------
$unpacked = Join-Path $OutDir 'unpacked'
if (Test-Path -LiteralPath $unpacked) { Remove-Item -LiteralPath $unpacked -Recurse -Force }
& $makeAppx unpack /o /p $AppxPath /d $unpacked | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'makeappx could not unpack the AppX' }
[xml]$manifest = Get-Content -LiteralPath (Join-Path $unpacked 'AppxManifest.xml')
$identity = $manifest.SelectSingleNode("/*[local-name()='Package']/*[local-name()='Identity']")
$application = $manifest.SelectSingleNode("/*[local-name()='Package']/*[local-name()='Applications']/*[local-name()='Application']")
$packageName = $identity.Name
$publisher = $identity.Publisher
$appId = $application.Id
Write-Host "package $packageName $($identity.Version), publisher $publisher, application $appId"
foreach ($required in @(
  'app\resources\app.asar.unpacked\Resources\tdom-engine\server.js',
  'app\resources\app.asar.unpacked\Resources\tdom-engine\engine\checkpoint\prebuilt\tdomfork-win32-x64.so',
  'app\resources\app.asar.unpacked\Resources\poppler\win32-x64\bin\pdftocairo.exe'
)) {
  if (-not (Test-Path -LiteralPath (Join-Path $unpacked $required))) { throw "The AppX does not carry $required" }
}

# --- make it installable here ------------------------------------------------
# The release AppX is unsigned (Store ingestion signs it). A certificate with
# the manifest's publisher as its subject, trusted on this machine only,
# signs a copy; the package family name is the Store one.
$developerKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock'
New-Item -Path $developerKey -Force | Out-Null
Set-ItemProperty -Path $developerKey -Name AllowDevelopmentWithoutDevLicense -Value 1 -Type DWord
Set-ItemProperty -Path $developerKey -Name AllowAllTrustedApps -Value 1 -Type DWord

$certificate = New-SelfSignedCertificate -Type Custom -Subject $publisher -KeyUsage DigitalSignature `
  -FriendlyName 'TeX64 AppX check (runner only)' -CertStoreLocation 'Cert:\CurrentUser\My' `
  -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}') -NotAfter (Get-Date).AddDays(2)
$cer = Join-Path $OutDir 'runner-only.cer'
Export-Certificate -Cert $certificate -FilePath $cer | Out-Null
Import-Certificate -FilePath $cer -CertStoreLocation 'Cert:\LocalMachine\TrustedPeople' | Out-Null
$signed = Join-Path $OutDir 'signed-for-this-runner.appx'
Copy-Item -LiteralPath $AppxPath -Destination $signed -Force
& $signTool sign /fd SHA256 /sha1 $certificate.Thumbprint /s My $signed
if ($LASTEXITCODE -ne 0) { throw 'signtool could not sign the copy' }

$installedAs = 'packed'
Get-AppxPackage -Name $packageName | Remove-AppxPackage -ErrorAction SilentlyContinue
try {
  Add-AppxPackage -Path $signed
} catch {
  # Some server images refuse a packed install; registering the unpacked
  # layout still gives the processes the package identity.
  Write-Host "packed install failed: $($_.Exception.Message)"
  Write-Host 'registering the unpacked layout instead'
  Add-AppxPackage -Register (Join-Path $unpacked 'AppxManifest.xml')
  $installedAs = 'registered layout'
}
$package = Get-AppxPackage -Name $packageName
if (-not $package) { throw 'The package is not installed' }
$family = $package.PackageFamilyName
$install = $package.InstallLocation
Write-Host "installed ($installedAs): $($package.PackageFullName)"
Write-Host "family $family, location $install"

$result = 1
try {
  # --- the engine, from inside the package ----------------------------------
  # The command runs with the package's identity and file redirection, as a
  # process the app starts does. It is the app's own executable in Node mode
  # (how the main process runs the engine) on the check script.
  $appExe = Join-Path $install 'app\TeX64.exe'
  $resources = Join-Path $install 'app\resources'
  $texBin = Split-Path (Get-Command lualatex).Source
  $log = Join-Path $OutDir 'engine-check.log'
  $exitFile = Join-Path $OutDir 'engine-check.exit'
  Remove-Item -LiteralPath $log, $exitFile -ErrorAction SilentlyContinue
  $runner = Join-Path $OutDir 'run-in-package.cmd'
  @(
    '@echo off',
    'set ELECTRON_RUN_AS_NODE=1',
    # (TeX Live and Windows only: a user's PC has no C compiler, and with one
    # on PATH the engine would build its clone library and hide a packaged
    # library that does not load)
    "set PATH=$texBin;%SystemRoot%\System32;%SystemRoot%",
    "`"$appExe`" `"$repo\scripts\check-live-preview-engine.cjs`" --packaged `"$resources`" > `"$log`" 2>&1",
    "echo %ERRORLEVEL% > `"$exitFile`""
  ) | Set-Content -LiteralPath $runner -Encoding ascii
  Invoke-CommandInDesktopPackage -PackageFamilyName $family -AppId $appId -Command 'cmd.exe' -Args "/c `"$runner`""
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while (-not (Test-Path -LiteralPath $exitFile) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
  if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log | ForEach-Object { Write-Host "  $_" } }
  if (-not (Test-Path -LiteralPath $exitFile)) {
    Write-Host 'processes still running:'
    tasklist /apps /fo csv | Select-String -Pattern 'lualatex|TeX64' | ForEach-Object { Write-Host "  $_" }
    throw "The packaged engine check did not finish within $TimeoutSeconds s"
  }
  $engineExit = [int](Get-Content -LiteralPath $exitFile | Select-Object -First 1).Trim()
  Write-Host "packaged engine check exit code: $engineExit"

  # Where the work directory really is: a packaged app's writes under
  # %APPDATA% land in the package's LocalCache.
  $redirected = Join-Path $env:LOCALAPPDATA "Packages\$family\LocalCache\Roaming\TeX64\tdom-work"
  $plain = Join-Path $env:APPDATA 'TeX64\tdom-work'
  Write-Host "work directory in the package's LocalCache: $(Test-Path -LiteralPath $redirected) ($redirected)"
  Write-Host "work directory in plain %APPDATA%: $(Test-Path -LiteralPath $plain)"
  # What the engine and TeX wrote there, kept with the run (the folder goes
  # with the package).
  if (Test-Path -LiteralPath $redirected) {
    $kept = Join-Path $OutDir 'tdom-work'
    New-Item -ItemType Directory -Force $kept | Out-Null
    Get-ChildItem -LiteralPath $redirected -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Extension -in '.log', '.txt', '.json' -and $_.Length -lt 4MB } |
      ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $kept -ErrorAction SilentlyContinue }
    Write-Host "files in the work directory: $((Get-ChildItem -LiteralPath $redirected -ErrorAction SilentlyContinue | ForEach-Object Name) -join ', ')"
  }

  # --- the app itself --------------------------------------------------------
  # Started the way Start does it. This only shows that the packaged app
  # comes up on this machine; it does not drive its windows.
  Start-Process "shell:AppsFolder\$family!$appId"
  Start-Sleep -Seconds 25
  $running = @(Get-Process -Name 'TeX64' -ErrorAction SilentlyContinue)
  Write-Host "TeX64 processes 25 s after activation: $($running.Count)"
  tasklist /apps /fo csv | Select-String -Pattern 'TeX64' | Select-Object -First 6 | ForEach-Object { Write-Host "  $_" }
  $running | Stop-Process -Force -ErrorAction SilentlyContinue
  if ($running.Count -eq 0) { Write-Host 'WARNING: the activated app was not running after 25 s' }

  $result = $engineExit
} finally {
  Get-Process -Name 'TeX64', 'lualatex' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Get-AppxPackage -Name $packageName | Remove-AppxPackage -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath "Cert:\LocalMachine\TrustedPeople\$($certificate.Thumbprint)" -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($certificate.Thumbprint)" -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $signed -ErrorAction SilentlyContinue
}
if ($result -ne 0) { throw "The engine did not pass inside the package ($installedAs)" }
Write-Host "OK: inside the package ($installedAs) the engine started and answered every keystroke from checkpoints"
