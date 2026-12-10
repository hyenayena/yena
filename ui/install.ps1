# Installs the yena app on Windows: irm https://github.com/hyenayena/yena/releases/latest/download/install.ps1 | iex
# Puts yena.exe in %LOCALAPPDATA%\yena\bin and adds that folder to your PATH.
$ErrorActionPreference = 'Stop'
$base = if ($env:YENA_RELEASE_URL) { $env:YENA_RELEASE_URL } else { 'https://github.com/hyenayena/yena/releases/latest/download' }
$arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
if ($arch -ne 'X64') { throw "No yena build for Windows on $arch yet" }
$target = 'windows-x64'
$bin = Join-Path $env:LOCALAPPDATA 'yena\bin'
New-Item -ItemType Directory -Force -Path $bin | Out-Null
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("yena-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
	$manifest = Invoke-RestMethod -UseBasicParsing "$base/manifest.json"
	$file = $manifest.files.$target
	if (-not $file) { throw "The release has no build for $target" }
	if ($file.name -notmatch '^yena-[a-z0-9-]+\.exe$' -or $file.sha256 -notmatch '^[0-9a-f]{64}$') { throw 'The release manifest is damaged' }
	Write-Host "Downloading yena $($manifest.version) for $target..."
	$exe = Join-Path $tmp 'yena.exe'
	Invoke-WebRequest -UseBasicParsing -Uri "$base/$($file.name)" -OutFile $exe
	if ((Get-FileHash -Algorithm SHA256 $exe).Hash.ToLower() -ne $file.sha256) { throw 'The download does not match the release manifest; nothing was installed' }
	$dest = Join-Path $bin 'yena.exe'
	$old = Join-Path $bin 'yena.old.exe'
	if (Test-Path $old) { Remove-Item -Force $old -ErrorAction SilentlyContinue }
	# A running yena.exe can be moved aside, not overwritten.
	if (Test-Path $dest) { Move-Item -Force $dest $old }
	Move-Item -Force $exe $dest
	$path = [Environment]::GetEnvironmentVariable('Path', 'User')
	if (-not (($path -split ';') -contains $bin)) {
		[Environment]::SetEnvironmentVariable('Path', (($path, $bin) -ne '' -join ';'), 'User')
		Write-Host "Added $bin to your PATH; open a new terminal."
	}
	Write-Host "Installed yena $($manifest.version): $dest"
	Write-Host 'Next: on the server run "./yenapi pair", then here: yena connect <code>'
} finally {
	Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
