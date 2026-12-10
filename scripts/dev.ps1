<#
  Windows entrypoint for the local stack.
  Mirrors the Makefile for machines without GNU make.

    .\scripts\dev.ps1 up        # build + start everything (waits for health)
    .\scripts\dev.ps1 verify    # lint + tests, exactly what CI runs first
    .\scripts\dev.ps1 smoke     # verify the stack end to end
    .\scripts\dev.ps1 reset     # destroy volumes and start clean

    .\scripts\dev.ps1 k8s-up    # create the k3d cluster (if needed) and install the chart
    .\scripts\dev.ps1 k8s-smoke # prove the cluster runs the immutable artifact
#>
param(
  [Parameter(Position = 0)]
  [ValidateSet('up', 'down', 'ps', 'logs', 'build', 'rebuild', 'reset', 'smoke', 'lint', 'test', 'verify', 'scan', 'version', 'psql',
    'migrate', 'seed', 'load', 'drill',
    'sync-chart', 'chart-lint', 'k8s-up', 'k8s-deploy', 'k8s-status', 'k8s-smoke', 'k8s-logs', 'k8s-down', 'k8s-seed',
    'jenkins-up', 'jenkins-down', 'jenkins-reset', 'verify-release', 'jenkins-parity', 'jenkins-negative')]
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

# Windows PowerShell 5.1 turns a native command's stderr into a terminating
# error while ErrorActionPreference is Stop. Compose writes build progress to
# stderr, so the Jenkins targets call it through a scope that tolerates stderr
# and still judges the real exit code.
function Invoke-Compose($label, [string[]]$arguments) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    # Stringifying the merged stream keeps PowerShell from rendering Compose's
    # progress as a red NativeCommandError while still preserving the exit code.
    & docker compose @arguments 2>&1 | ForEach-Object { "$_" } | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "$label failed (exit $LASTEXITCODE)" }
  } finally {
    $ErrorActionPreference = $previous
  }
}

# winget installs k3d/helm outside the PATH inherited by an already-open shell,
# so resolve them from the package cache instead of demanding a restart.
function Resolve-DevOpsTool($name) {
  $command = Get-Command $name -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }

  $package = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter "$name.exe" -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($package) { return $package.FullName }

  throw "$name not found. Install it with: winget install -e --id $(if ($name -eq 'k3d') { 'k3d.k3d' } else { 'Helm.Helm' })"
}

$cluster = if ($env:K3D_CLUSTER) { $env:K3D_CLUSTER } else { 'release-platform' }
$namespace = if ($env:K8S_NAMESPACE) { $env:K8S_NAMESPACE } else { 'release-platform' }
$release = if ($env:K8S_RELEASE) { $env:K8S_RELEASE } else { 'platform' }
$k8sPort = if ($env:K8S_PORT) { $env:K8S_PORT } else { '8090' }
$chartPath = 'deploy/helm/platform'
$chartValues = "$chartPath/values-local.yaml"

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

function Assert-True($condition, $label) {
  if (-not $condition) { throw "k8s smoke failed: $label" }
  Write-Host "  ok   $label" -ForegroundColor Green
}

function Invoke-K8sSmoke {
  $base = "http://localhost:$k8sPort"

  kubectl -n $namespace wait --for=condition=available deployment --all --timeout=180s | Out-Null
  Assert-Exit 'deployments available'
  Assert-True $true 'deployments available'

  # The pod must reference an immutable artifact, never a tag.
  $image = kubectl -n $namespace get pods -l app.kubernetes.io/component=api -o jsonpath='{.items[0].spec.containers[0].image}'
  Assert-True ($image -match '@sha256:') "api runs by digest ($image)"

  $deadline = (Get-Date).AddSeconds(60)
  do {
    try { $health = (Invoke-WebRequest -UseBasicParsing "$base/healthz").Content } catch { $health = $null }
    if ($health -eq 'ok') { break }
    Start-Sleep -Seconds 2
  } while ((Get-Date) -lt $deadline)
  Assert-True ($health -eq 'ok') 'ingress -> web /healthz'

  $version = Invoke-RestMethod "$base/api/version"
  Assert-True ($null -ne $version.version) "api /api/version -> $($version.version)"
  # The process itself reports the digest it is running: identity from the
  # inside, not only from the pod spec.
  Assert-True ($image -like "*$($version.imageDigest)") "app reports its own digest ($($version.imageDigest))"

  $name = "k8s-smoke-$(Get-Date -Format 'yyyyMMddHHmmss')"
  Invoke-RestMethod -Method Post -Uri "$base/api/items" -ContentType 'application/json' -Body (@{ name = $name } | ConvertTo-Json) | Out-Null
  $items = Invoke-RestMethod "$base/api/items"
  Assert-True (($items.items.name) -contains $name) 'items round-trip via ingress'

  Invoke-RestMethod -Method Post -Uri "$base/api/jobs" -ContentType 'application/json' -Body (@{ kind = 'k8s-smoke' } | ConvertTo-Json) | Out-Null
  $status = 'queued'
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Seconds 1
    $status = (Invoke-RestMethod "$base/api/jobs").jobs[0].status
    if ($status -eq 'done' -or $status -eq 'failed') { break }
  }
  Assert-True ($status -eq 'done') "worker in the cluster completed a job (status: $status)"

  Write-Host "`nk8s smoke passed" -ForegroundColor Green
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
    & $PSCommandPath migrate
    npm --prefix apps/api test
    Assert-Exit 'api tests'
    npm --prefix apps/worker test
    Assert-Exit 'worker tests'
    node --test scripts/verify-release.test.mjs
    Assert-Exit 'parity contract tests'
  }
  'migrate' {
    $env:MIGRATIONS_DIR = Join-Path $root 'db/migrations'
    npm --prefix apps/api run migrate
    Assert-Exit 'migrate'
  }
  'seed' {
    # PowerShell has no `<` redirection; pipe the file instead.
    Get-Content "$root\db\seed.sql" -Raw | docker compose exec -T postgres psql -U app -d app
    Assert-Exit 'seed'
  }
  'load' {
    $duration = if ($env:DURATION) { $env:DURATION } else { '30' }
    $concurrency = if ($env:CONCURRENCY) { $env:CONCURRENCY } else { '8' }
    node scripts/load.mjs --url "http://localhost:$webPort" --duration $duration --concurrency $concurrency
    Assert-Exit 'load'
  }
  'drill' {
    $env:HELM_BIN = Resolve-DevOpsTool 'helm'
    $env:KUBECTL_BIN = (Get-Command kubectl).Source
    node scripts/zero-downtime-drill.mjs --url "http://localhost:$k8sPort" --duration 90 --concurrency 8 --action restart --release $release --namespace $namespace
    Assert-Exit 'drill'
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

  'jenkins-up' {
    Invoke-Compose 'jenkins up' @('-f', 'jenkins/docker-compose.yml', 'up', '-d', '--build', '--wait', '--wait-timeout', '300')
  }
  'jenkins-down'  { Invoke-Compose 'jenkins down' @('-f', 'jenkins/docker-compose.yml', 'down') }
  'jenkins-reset' { Invoke-Compose 'jenkins reset' @('-f', 'jenkins/docker-compose.yml', 'down', '-v') }
  'verify-release' {
    $tag = if ($env:PARITY_TAG) { $env:PARITY_TAG } else { 'sha-6456113' }
    node scripts/verify-release.mjs --tag $tag --release docs/evidence/actions-release-v0.3.3.json
    Assert-Exit 'verify-release'
  }
  'jenkins-parity' {
    $gate = if ($env:PARITY_GATE) { $env:PARITY_GATE } else { 'shadow' }
    $tag = if ($env:PARITY_TAG) { $env:PARITY_TAG } else { 'sha-6456113' }
    node scripts/jenkins-parity.mjs --tag $tag --gate $gate --release docs/evidence/actions-release-v0.3.3.json --deployed deploy/helm/platform/values-local.yaml --require-deployed
    Assert-Exit 'jenkins-parity'
  }
  'jenkins-negative' {
    $tag = if ($env:PARITY_TAG) { $env:PARITY_TAG } else { 'sha-6456113' }
    node scripts/jenkins-parity.mjs --tag $tag --gate enforce --expect-fail `
      --release docs/evidence/actions-release-v0.3.3.json `
      --deployed deploy/helm/platform/values-local.yaml --require-deployed `
      --expected-digest "api=sha256:$('0' * 64)"
    Assert-Exit 'jenkins-negative'
  }

  'sync-chart' {
    node scripts/sync-chart-files.mjs
    Assert-Exit 'sync-chart'
  }
  'chart-lint' {
    node scripts/sync-chart-files.mjs
    Assert-Exit 'sync-chart'
    $helm = Resolve-DevOpsTool 'helm'
    & $helm lint $chartPath -f $chartValues
    Assert-Exit 'helm lint'
    & $helm template $release $chartPath -n $namespace -f $chartValues | Out-Null
    Assert-Exit 'helm template'
    Write-Host "chart renders" -ForegroundColor Green
  }
  'k8s-up' {
    $k3d = Resolve-DevOpsTool 'k3d'
    $helm = Resolve-DevOpsTool 'helm'

    node scripts/sync-chart-files.mjs
    Assert-Exit 'sync-chart'

    $existing = & $k3d cluster list --no-headers 2>$null | Select-String -SimpleMatch $cluster
    if (-not $existing) {
      & $k3d cluster create $cluster --servers 1 --agents 0 --port "${k8sPort}:80@loadbalancer" --wait
      Assert-Exit 'k3d cluster create'
    }

    & $helm upgrade --install $release $chartPath --namespace $namespace --create-namespace -f $chartValues --wait --timeout 5m
    Assert-Exit 'helm upgrade'

    Write-Host "`nweb -> http://localhost:$k8sPort" -ForegroundColor Cyan
  }
  'k8s-deploy' {
    $helm = Resolve-DevOpsTool 'helm'
    node scripts/sync-chart-files.mjs
    Assert-Exit 'sync-chart'
    & $helm upgrade --install $release $chartPath --namespace $namespace --create-namespace -f $chartValues --wait --timeout 5m
    Assert-Exit 'helm upgrade'
  }
  'k8s-status' { kubectl -n $namespace get pods,svc,ingress -o wide }
  'k8s-smoke'  { Invoke-K8sSmoke }
  'k8s-seed' {
    Get-Content "$root\db\seed.sql" -Raw | kubectl -n $namespace exec -i "$release-postgres-0" -- psql -U app -d app
    Assert-Exit 'k8s-seed'
  }
  'k8s-logs'   { kubectl -n $namespace logs -l app.kubernetes.io/component=api --tail=100 -f }
  'k8s-down' {
    $k3d = Resolve-DevOpsTool 'k3d'
    & $k3d cluster delete $cluster
    Assert-Exit 'k3d cluster delete'
  }
}

Pop-Location
