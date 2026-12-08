<#
  Windows entrypoint for the local stack.
  Mirrors the Makefile for machines without GNU make.

    .\scripts\dev.ps1 up        # build + start everything (waits for health)
    .\scripts\dev.ps1 verify    # lint + tests, exactly what CI runs first
    .\scripts\dev.ps1 smoke     # verify the stack end to end
    .\scripts\dev.ps1 reset     # destroy volumes and start clean
#>
param(
  [Parameter(Position = 0)]
  [ValidateSet('up', 'down', 'ps', 'logs', 'build', 'rebuild', 'reset', 'smoke', 'lint', 'test', 'verify', 'scan', 'version', 'psql')]
  [string]$Command = 'up'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root

$webPort = if ($env:WEB_PORT) { $env:WEB_PORT } else { '8080' }
$apiPort = if ($env:API_PORT) { $env:API_PORT } else { '3000' }
if (-not $env:DATABASE_URL) { $env:DATABASE_URL = 'postgres://app:devpass@localhost:5433/app' }

function Assert-Exit($label) {
  if ($LASTEXITCODE -ne 0) { throw "$label failed (exit $LASTEXITCODE)" }
}

function Invoke-Smoke {
  $web = "http://localhost:$webPort"
  $api = "http://localhost:$apiPort"

  function Assert-True($condition, $label) {
    if (-not $condition) { throw "smoke failed: $label" }
    Write-Host "  ok   $label" -ForegroundColor Green
  }

  # PowerShell 5.1 hands back text/plain bodies as byte[]; normalize either shape.
  function Get-Text($uri) {
    $response = Invoke-WebRequest -UseBasicParsing $uri
    $body = $response.Content
    if ($body -is [byte[]]) { $body = [System.Text.Encoding]::UTF8.GetString($body) }
    return ([string]$body).Trim()
  }

  Assert-True ((Get-Text "$web/healthz") -eq 'ok') 'web /healthz'
  Assert-True ((Invoke-RestMethod "$api/healthz").status -eq 'ok') 'api /healthz'
  Assert-True ((Invoke-RestMethod "$api/readyz").status -eq 'ready') 'api /readyz'

  $version = Invoke-RestMethod "$api/api/version"
  Assert-True ($null -ne $version.version) "api /api/version -> $($version.version)"

  $name = "smoke-$(Get-Date -Format 'yyyyMMddHHmmss')"
  Invoke-RestMethod -Method Post -Uri "$web/api/items" -ContentType 'application/json' -Body (@{ name = $name } | ConvertTo-Json) | Out-Null
  $items = Invoke-RestMethod "$web/api/items"
  Assert-True (($items.items.name) -contains $name) 'items round-trip via nginx'

  Invoke-RestMethod -Method Post -Uri "$web/api/jobs" -ContentType 'application/json' -Body (@{ kind = 'smoke' } | ConvertTo-Json) | Out-Null
  $status = 'queued'
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    $jobs = Invoke-RestMethod "$web/api/jobs"
    $status = $jobs.jobs[0].status
    if ($status -eq 'done' -or $status -eq 'failed') { break }
  }
  Assert-True ($status -eq 'done') "worker completed a job (status: $status)"

  Write-Host "`nsmoke passed" -ForegroundColor Green
}

switch ($Command) {
  'up' {
    docker compose up -d --build --wait --wait-timeout 180
    Assert-Exit 'docker compose up'
    Write-Host "`nweb  -> http://localhost:$webPort" -ForegroundColor Cyan
    Write-Host "api  -> http://localhost:$apiPort/api/version" -ForegroundColor Cyan
  }
  'down'    { docker compose down --remove-orphans }
  'ps'      { docker compose ps }
  'logs'    { docker compose logs -f --tail=100 }
  'build'   { docker compose build }
  'rebuild' { docker compose build --no-cache }
  'reset' {
    docker compose down -v --remove-orphans
    docker compose up -d --build --wait --wait-timeout 180
    Assert-Exit 'docker compose up'
  }
  'smoke'   { Invoke-Smoke }
  'lint' {
    npm --prefix apps/api run lint
    Assert-Exit 'api lint'
    npm --prefix apps/worker run lint
    Assert-Exit 'worker lint'
  }
  'test' {
    npm --prefix apps/api test
    Assert-Exit 'api tests'
    npm --prefix apps/worker test
    Assert-Exit 'worker tests'
  }
  'verify' {
    & $PSCommandPath lint
    & $PSCommandPath test
  }
  'scan' {
    docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy:latest image --severity CRITICAL --ignore-unfixed --exit-code 1 release-platform-api:latest
    Assert-Exit 'api scan'
    docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy:latest image --severity CRITICAL --ignore-unfixed --exit-code 1 release-platform-web:latest
    Assert-Exit 'web scan'
  }
  'version' { Invoke-RestMethod "http://localhost:$apiPort/api/version" | ConvertTo-Json }
  'psql'    { docker compose exec postgres psql -U app -d app }
}

Pop-Location
