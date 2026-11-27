param(
  [Parameter(Mandatory = $true)]
  [string]$Target
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot

Push-Location $projectRoot
try {
  & npm.cmd run build
  if ($LASTEXITCODE -ne 0) {
    throw "Frontend build failed."
  }

  & ssh $Target "mkdir -p /opt/sport-symbol"
  if ($LASTEXITCODE -ne 0) {
    throw "Could not create the application directory on the server."
  }

  & scp -r (Join-Path $projectRoot "dist") "${Target}:/opt/sport-symbol/"
  if ($LASTEXITCODE -ne 0) {
    throw "Could not upload dist."
  }

  & ssh $Target "sudo chown -R root:sport-symbol /opt/sport-symbol/dist && sudo find /opt/sport-symbol/dist -type d -exec chmod 755 {} + && sudo find /opt/sport-symbol/dist -type f -exec chmod 644 {} + && sudo -u sport-symbol test -r /opt/sport-symbol/dist/index.html"
  if ($LASTEXITCODE -ne 0) {
    throw "The application service cannot read the uploaded frontend."
  }

  & ssh $Target "sudo systemctl restart sport-symbol && sudo systemctl is-active --quiet sport-symbol && curl -fsS http://127.0.0.1:3000/ > /dev/null"
  if ($LASTEXITCODE -ne 0) {
    throw "The application did not restart successfully or serve the frontend."
  }

  Write-Host "Frontend deployed and application service is active."
}
finally {
  Pop-Location
}
