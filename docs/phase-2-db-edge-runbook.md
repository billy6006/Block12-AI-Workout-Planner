# Block12 Phase 2 — Combined `0006`–`0010` + Edge Integration Runbook

> **Approval gate:** Executing Section 3+ starts Docker and executes SQL against disposable local PostgreSQL 15.20 containers. **Obtain explicit owner approval before running.** Never run against staging or production. Never promote `supabase/drafts/0006–0008` into `supabase/migrations/` merely to run a test.

## 1. Prerequisites & Approved `--network none` Isolation Model
- Local Docker Engine (`desktop-linux`) with **cached images only** (`--pull=never`):
  - `public.ecr.aws/supabase/postgres:15.20.0.012`
  - `public.ecr.aws/supabase/gotrue:v2.200.0`
  - `public.ecr.aws/supabase/postgrest:v16.8`
  - `denoland/deno:2.9.8` — **NEW Section 180 requirement.** The Deno runner image was not previously cached. The owner must cache it (`docker pull denoland/deno:2.9.8` while the host still has network, or `docker save`/`docker load` from an offline host) **before** approving Section 3 execution. The §3.0 image preflight (Section 181: moved ahead of §3.1/§3.2 from its original §3.6.0 home) fails closed with an explicit error if any of the four tags is missing, so a forgotten cache aborts before any container is created.
- **NO bridge networks, NO `docker network create`, NO published ports, NO host bind mounts.**
  Every disposable PostgreSQL container runs with `--network none`; companion containers (GoTrue `auth migrate`, GoTrue server, PostgREST, Edge router) attach strictly via `--network "container:$pgName"` (loopback only, matching `.temp/verify-02c2b-r5-20261230/run-verify-02c2b-r5.ps1`).
- Verify all **27 protected SHA-256 hashes** (migrations `0001`–`0005`, drafts `0006`–`0008`, `.temp/verify-*` artifacts) before and after execution.
- Set `SUPABASE_LIVE_TEST=false` for all offline gates; set `DENO_DIR=C:\Users\billy\AppData\Local\deno`.

## 2. Offline Pre-Flight Commands
```powershell
$ErrorActionPreference = 'Stop'
$env:DENO_DIR = 'C:\Users\billy\AppData\Local\deno'
$env:SUPABASE_LIVE_TEST = 'false'
npm.cmd run typecheck; if ($LASTEXITCODE -ne 0) { throw "typecheck failed" }
npm.cmd run lint; if ($LASTEXITCODE -ne 0) { throw "lint failed" }
npm.cmd run check:deno; if ($LASTEXITCODE -ne 0) { throw "check:deno failed" }
deno check --config supabase/functions/deno.json supabase/functions/tests/edge_functions.test.ts; if ($LASTEXITCODE -ne 0) { throw "edge test check failed" }
npm.cmd run test:deno:schema; if ($LASTEXITCODE -ne 0) { throw "schema test failed" }
npm.cmd run test:deno:unit; if ($LASTEXITCODE -ne 0) { throw "deno unit failed" }
npm.cmd run test:coverage; if ($LASTEXITCODE -ne 0) { throw "coverage failed" }
npm.cmd run build; if ($LASTEXITCODE -ne 0) { throw "build failed" }
npm.cmd run build:beta; if ($LASTEXITCODE -ne 0) { throw "build:beta failed" }
npm.cmd run build:subscription; if ($LASTEXITCODE -ne 0) { throw "subscription build failed" }
npm.cmd run build:phone:subscription; if ($LASTEXITCODE -ne 0) { throw "phone subscription build failed" }
git diff --check; if ($LASTEXITCODE -ne 0) { throw "diff check failed" }
```

## Functional checks for the isolated runner

Section 3.6 (revised in Section 182, execution pending) provisions PostgREST, the local gateway, the disposable marker and the Deno runner inside the shared `container:$PgName` loopback namespace. The database and GoTrue steps alone cannot verify the handlers. Do not count the database scripts or an ignored Deno test as a combined pass.

Optional focused diagnostic only. Inside an approved disposable runner, use the suite environment from Section 3.6.8, with `/repo` as the working directory. The runner must share the database container's isolated loopback namespace. The existing local test guard requires the local Supabase endpoint, matching disposable marker, and synthetic provider configuration. The test creates its own synthetic account and removes it during cleanup. The generation callback uses a fixture and changes the subscription while the quota lease is held.

~~~sh
set -eu
export SUPABASE_LIVE_TEST=true
export NO_COLOR=1
report="$(mktemp)"
trap 'rm -f "$report"' EXIT
if ! deno test --cached-only --frozen --config functions/deno.json \
    --allow-env --allow-net=127.0.0.1:54321 --filter 'Sec176 gated live CI' \
    functions/tests/edge_functions.test.ts >"$report" 2>&1
then
    echo 'Quota integration test failed. Inspect the isolated runner before teardown.' >&2
    exit 1
fi
grep -F '1 passed | 0 failed' "$report" >/dev/null || exit 1
echo 'Quota integration test passed'
~~~

This checks six competing reservations against three slots, an elapsed lease, release after revocation, reactivation, duplicate commit and capacity after release. It does not test actual Stripe or Gemini traffic, or the complete four-handler router.

## 3. Disposable Combined DB + GoTrue + PostgREST + Edge Sequence (Owner Approval Required)

```powershell
$ErrorActionPreference = 'Stop'
$PgImage   = 'public.ecr.aws/supabase/postgres:15.20.0.012'
$AuthImage = 'public.ecr.aws/supabase/gotrue:v2.200.0'
$RestImage = 'public.ecr.aws/supabase/postgrest:v16.8'   # Section 181: moved up with $EdgeImage so the §3.0 preflight checks all four images
$EdgeImage = 'denoland/deno:2.9.8'
$Stamp     = Get-Date -Format 'yyyyMMdd-HHmmss'
$RunDir    = "D:\Development\Block12\.temp\verify-phase2-$Stamp"
$PgName    = "block12-pg-$Stamp"
$AuthName  = "block12-auth-$Stamp"
$inventoryReady = $false
$OwnedContainers = New-Object System.Collections.Generic.List[string]
New-Item -ItemType Directory -Path $RunDir -Force | Out-Null

try {
  # 3.0 Image preflight (Section 181: moved from §3.6.0 to ahead of §3.1/§3.2) — every tag must
  #   ALREADY be cached (--pull=never, zero pulls). Running FIRST guarantees a missing cached
  #   image aborts BEFORE $PgName/$AuthName containers are ever created, not after Postgres is up.
  #   Postgres + GoTrue: required since §1. PostgREST v16.8: cached per Section 1744 evidence.
  #   denoland/deno:2.9.8: NEW required cache (host deno is 2.9.8, matching functions/deno.lock);
  #   the owner caches it and approves execution AFTER caching.
  foreach ($img in @($PgImage, $AuthImage, $RestImage, $EdgeImage)) {
    docker image inspect $img --format '{{.Id}}' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Required cached image missing: $img (cache it before owner approval; --pull=never)" }
  }

  # 3.1 Record stable identities. An empty initial inventory is valid.
  function Get-RunInventory([string]$when) {
    $containers = @(docker ps -a --format '{{.ID}}|{{.Names}}|{{.Image}}')
    if ($LASTEXITCODE -ne 0) { throw 'docker ps failed' }
    $volumes = @(docker volume ls --format '{{.Name}}|{{.Driver}}')
    if ($LASTEXITCODE -ne 0) { throw 'docker volume ls failed' }
    Set-Content "$RunDir\containers-$when.txt" -Value $containers
    Set-Content "$RunDir\volumes-$when.txt" -Value $volumes
    (@($containers + $volumes | Sort-Object) -join [char]10)
  }
  $inventory = Get-RunInventory 'before'
  $inventoryReady = $true

  # 3.2 Start isolated PostgreSQL 15.20 with --network none
  $ephemeralPw = [Guid]::NewGuid().ToString('N')
  $gtSecret    = [Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N')
  docker run -d --name $PgName --pull=never --network none -e "POSTGRES_PASSWORD=$ephemeralPw" $PgImage | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "postgres start failed" }
  $OwnedContainers.Add($PgName)
  $pgId = docker inspect --format '{{.Id}}' $PgName
  if ($LASTEXITCODE -ne 0 -or !$pgId) { throw 'Cannot resolve database container identity' }
  $sharedModes = @("container:$PgName", "container:$pgId")

  # Wait for pg_isready on TCP 127.0.0.1:5432 (avoids temporary init-db unix socket) + verify strict isolation
  $ready = $false
  for ($i = 0; $i -lt 90; $i++) {
    docker exec $PgName pg_isready -U postgres -d postgres -h 127.0.0.1 -p 5432 | Out-Null
    if ($LASTEXITCODE -eq 0) { $ready = $true; break }
    Start-Sleep -Milliseconds 700
  }
  if (-not $ready) { throw "postgres did not become ready" }
  $netMode = (docker inspect --format '{{.HostConfig.NetworkMode}}' $PgName).Trim()
  $ports   = (docker inspect --format '{{json .NetworkSettings.Ports}}' $PgName).Trim()
  $mounts  = (docker inspect --format '{{range .Mounts}}{{.Type}}:{{.Source}};{{end}}' $PgName)
  if ($netMode -ne 'none') { throw "Isolation violation: NetworkMode=$netMode" }
  if ($ports -ne '{}')     { throw "Isolation violation: Ports=$ports" }
  if ($mounts -match 'bind:') { throw "Isolation violation: bind mount detected ($mounts)" }

  # 3.3 Initialize supabase_admin password & GoTrue auth schema FIRST (before 0001-0005!)
  "ALTER ROLE supabase_admin WITH PASSWORD '$ephemeralPw';" |
    docker exec -i $PgName psql -X -U supabase_admin -d postgres -v ON_ERROR_STOP=1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "supabase_admin password init failed" }

  $authUrl = "postgres://supabase_admin:$ephemeralPw@127.0.0.1:5432/postgres?sslmode=disable"
  docker run --rm --pull=never --network "container:$PgName" `
    -e "API_EXTERNAL_URL=http://127.0.0.1:9999" `
    -e "GOTRUE_SITE_URL=http://127.0.0.1:5173" `
    -e "GOTRUE_JWT_SECRET=$gtSecret" `
    -e "GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated" `
    -e "GOTRUE_DB_DRIVER=postgres" `
    -e "GOTRUE_DB_DATABASE_URL=$authUrl" `
    -e "DB_NAMESPACE=auth" `
    $AuthImage auth migrate | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "GoTrue auth migrate failed" }

  # Assert auth.users and auth.uid() exist before dependent migrations
  $authCheck = "SELECT pg_catalog.to_regclass('auth.users') IS NOT NULL, EXISTS(SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='auth' AND p.proname='uid');" |
    docker exec -i $PgName psql -X -U postgres -d postgres -At -F '|' -v ON_ERROR_STOP=1
  if ($LASTEXITCODE -ne 0 -or $authCheck.Trim() -ne 't|t') { throw "auth bootstrap check failed: $authCheck" }

  # 3.4 Apply unchanged migrations 0001-0005 + drafts 0006-0008 (run each .tests.sql TWICE)
  foreach ($m in '0001','0002','0003','0004','0005') {
    $file = @(Get-ChildItem "D:\Development\Block12\supabase\migrations\${m}_*.sql")
    if ($file.Count -ne 1) { throw "Expected one migration for $m" }
    Get-Content -Raw $file.FullName |
      docker exec -i $PgName psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 --single-transaction -f - | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "migration $m failed" }
  }
  foreach ($d in '0006_checkout_attempts','0007_subscription_ownership','0008_subscription_ordering') {
    Get-Content -Raw "D:\Development\Block12\supabase\drafts\$d.sql" |
      docker exec -i $PgName psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 --single-transaction -f - | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "draft $d apply failed" }
    for ($run = 1; $run -le 2; $run++) {
      Get-Content -Raw "D:\Development\Block12\supabase\drafts\$d.tests.sql" |
        docker exec -i $PgName psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "draft $d tests run $run failed" }
    }
  }
  foreach ($m2 in '0009_security_and_launch_hardening','0010_quota_trial_invoice_hardening') {
    Get-Content -Raw "D:\Development\Block12\supabase\migrations\$m2.sql" |
      docker exec -i $PgName psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 --single-transaction -f - | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "migration $m2 apply failed" }
    for ($run = 1; $run -le 2; $run++) {
      Get-Content -Raw "D:\Development\Block12\supabase\drafts\$m2.tests.sql" |
        docker exec -i $PgName psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "migration $m2 tests run $run failed" }
    }
  }

  # Recheck checkout against the complete stack. The 0007 suite targets pre-0008 write semantics.
  Get-Content -Raw 'D:\Development\Block12\supabase\drafts\0006_checkout_attempts.tests.sql' |
    docker exec -i $PgName psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Combined 0006 regression failed' }

  # 3.5 Start GoTrue daemon strictly on container:$PgName loopback (port 9999, no published ports)
  docker run -d --name $AuthName --pull=never --network "container:$PgName" `
    -e "GOTRUE_API_HOST=127.0.0.1" -e "GOTRUE_API_PORT=9999" `
    -e "API_EXTERNAL_URL=http://127.0.0.1:9999" `
    -e "GOTRUE_SITE_URL=http://127.0.0.1:5173" `
    -e "GOTRUE_JWT_SECRET=$gtSecret" `
    -e "GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated" `
    -e "GOTRUE_DB_DRIVER=postgres" `
    -e "GOTRUE_DB_DATABASE_URL=$authUrl" `
    -e "DB_NAMESPACE=auth" `
    $AuthImage | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "GoTrue daemon start failed" }
  $OwnedContainers.Add($AuthName)
  $authNet = docker inspect --format '{{.HostConfig.NetworkMode}}' $AuthName
  if ($LASTEXITCODE -ne 0 -or $authNet -notin $sharedModes) { throw 'Unexpected GoTrue network' }
  $authPorts = docker inspect --format '{{json .NetworkSettings.Ports}}' $AuthName
  if ($LASTEXITCODE -ne 0 -or $authPorts -ne '{}') { throw 'Unexpected GoTrue port configuration' }
  $authMounts = docker inspect --format '{{range .Mounts}}{{.Type}}:{{.Source}};{{end}}' $AuthName
  if ($LASTEXITCODE -ne 0 -or $authMounts -match 'bind:') { throw 'GoTrue mount check failed' }

  # 3.6 Wire isolated PostgREST & Edge handler test suite against container:$PgName
  # (Section 181: the 4-image preflight formerly numbered §3.6.0 moved to §3.0 ahead of §3.1/§3.2,
  #  so a missing cached image genuinely aborts before any container is created.)
  $RestName = "block12-rest-$Stamp"
  $EdgeName = "block12-edge-$Stamp"

  # 3.6.1 PostgREST v16.8 on the shared container:$PgName loopback (default port 3000)
  # Assert public + graphql_public both exist BEFORE declaring them as db-schemas.
  $schemaCheck = "SELECT count(*) FROM pg_catalog.pg_namespace WHERE nspname IN ('public','graphql_public');" |
    docker exec -i $PgName psql -X -U postgres -d postgres -At -v ON_ERROR_STOP=1
  if ($LASTEXITCODE -ne 0 -or $schemaCheck.Trim() -ne '2') { throw "schema precheck failed (expected public + graphql_public): $schemaCheck" }

  # authenticator role: created idempotently; anon/authenticated/service_role membership lets
  # PostgREST SET ROLE per JWT. (Password is the same ephemeral GUID; never printed.)
  $authRoleExists = "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticator');" |
    docker exec -i $PgName psql -X -U postgres -d postgres -At -v ON_ERROR_STOP=1
  if ($LASTEXITCODE -ne 0) { throw "authenticator role probe failed" }
  if ($authRoleExists.Trim() -eq 't') {
    "ALTER ROLE authenticator WITH LOGIN PASSWORD '$ephemeralPw'; GRANT anon, authenticated, service_role TO authenticator;" |
      docker exec -i $PgName psql -X -U supabase_admin -d postgres -v ON_ERROR_STOP=1 | Out-Null
  } else {
    "CREATE ROLE authenticator LOGIN PASSWORD '$ephemeralPw'; GRANT anon, authenticated, service_role TO authenticator;" |
      docker exec -i $PgName psql -X -U supabase_admin -d postgres -v ON_ERROR_STOP=1 | Out-Null
  }
  if ($LASTEXITCODE -ne 0) { throw "authenticator role setup failed" }

  docker run -d --name $RestName --pull=never --network "container:$PgName" `
    -e "PGRST_DB_URI=postgres://authenticator:$ephemeralPw@127.0.0.1:5432/postgres" `
    -e "PGRST_DB_SCHEMAS=public,graphql_public" `
    -e "PGRST_DB_ANON_ROLE=anon" `
    -e "PGRST_DB_EXTRA_SEARCH_PATH=public,extensions" `
    -e "PGRST_JWT_SECRET=$gtSecret" `
    -e "PGRST_SERVER_PORT=3000" `
    $RestImage | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "PostgREST start failed" }
  $OwnedContainers.Add($RestName)

  # PostgREST isolation inspect (HTTP readiness itself is proven from inside the netns by
  # localReadiness.ts in 3.6.7, which polls 127.0.0.1:3000; a crash-loop is caught here).
  for ($i = 0; $i -lt 30; $i++) {
    if ((docker inspect --format '{{.State.Running}}' $RestName).Trim() -eq 'true') { break }
    Start-Sleep -Milliseconds 500
  }
  $restNet   = (docker inspect --format '{{.HostConfig.NetworkMode}}' $RestName).Trim()
  $restPorts = (docker inspect --format '{{json .NetworkSettings.Ports}}' $RestName).Trim()
  $restMounts = (docker inspect --format '{{range .Mounts}}{{.Type}}:{{.Source}};{{end}}' $RestName)
  if ($restNet -notin $sharedModes) { throw "Rest isolation violation: NetworkMode=$restNet" }
  if ($restPorts -ne '{}')              { throw "Rest isolation violation: Ports=$restPorts" }
  if ($restMounts -match 'bind:')       { throw "Rest isolation violation: bind mount ($restMounts)" }
  if ((docker inspect --format '{{.State.Running}}' $RestName).Trim() -ne 'true') { throw "PostgREST did not stay running" }

  # 3.6.2 Edge runner container (Deno 2.9.8), same shared netns, sleeping entrypoint
  docker run -d --name $EdgeName --pull=never --network "container:$PgName" `
    --entrypoint sleep $EdgeImage infinity | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Edge runner start failed" }
  $OwnedContainers.Add($EdgeName)
  $edgeMounts = docker inspect --format '{{range .Mounts}}{{.Type}}:{{.Source}};{{end}}' $EdgeName
  if ($LASTEXITCODE -ne 0 -or $edgeMounts -match 'bind:') { throw 'Edge mount check failed' }
  $edgeNet   = (docker inspect --format '{{.HostConfig.NetworkMode}}' $EdgeName).Trim()
  $edgePorts = (docker inspect --format '{{json .NetworkSettings.Ports}}' $EdgeName).Trim()
  if ($edgeNet -notin $sharedModes) { throw "Edge isolation violation: NetworkMode=$edgeNet" }
  if ($edgePorts -ne '{}')              { throw "Edge isolation violation: Ports=$edgePorts" }

  # Repo + Deno module cache into the runner via docker cp (zero bind mounts).
  # /repo == supabase/ so functions/deno.json + functions/deno.lock sit adjacent (--cached-only --frozen).
  docker cp D:\Development\Block12\supabase "$($EdgeName):/repo"
  if ($LASTEXITCODE -ne 0) { throw "docker cp supabase -> /repo failed" }
  docker cp C:\Users\billy\AppData\Local\deno "$($EdgeName):/deno-cache"
  if ($LASTEXITCODE -ne 0) { throw "docker cp deno cache failed" }

  # Stage individual files via this run's directory. Use the Postgres container's own Nix glibc ldd
  # and invoke psql-real through its staged glibc dynamic loader so it never collides with Deno's libc.
  $stage = Join-Path $RunDir 'psql-stage'
  New-Item -ItemType Directory -Path "$stage\bin","$stage\lib" | Out-Null
  $psqlBin = docker exec $PgName sh -c 'p=$(command -v psql) || exit 1; readlink -f "$p"'
  if ($LASTEXITCODE -ne 0 -or !$psqlBin) { throw 'Cannot resolve psql' }
  $psqlBin = $psqlBin.Trim()
  $lddBin = docker exec $PgName sh -c 'ls /nix/store/*/bin/ldd 2>/dev/null | head -n 1'
  $lddCmd = if ($LASTEXITCODE -eq 0 -and $lddBin -and $lddBin.Trim()) { $lddBin.Trim() } else { 'ldd' }
  $deps = @(docker exec $PgName $lddCmd $psqlBin)
  if ($LASTEXITCODE -ne 0 -or !$deps.Count -or ($deps -match 'not found')) { throw 'Cannot resolve psql libraries' }
  docker cp -L "$($PgName):$psqlBin" "$stage\bin\psql-real"
  if ($LASTEXITCODE -ne 0) { throw 'Cannot stage psql' }
  $libraries = @($deps | ForEach-Object {
    if ($_ -match '=>\s+(/[^\s]+)\s') { $Matches[1] }
  } | Sort-Object -Unique)
  if (!$libraries.Count) { throw 'No dynamic libraries found' }
  foreach ($lib in $libraries) {
    $leaf = [IO.Path]::GetFileName($lib)
    $realLib = (docker exec $PgName readlink -f $lib).Trim()
    docker cp "$($PgName):$realLib" "$stage\lib\$leaf"
    if ($LASTEXITCODE -ne 0) { throw "Cannot stage $lib" }
  }
  $wrapper = @('#!/bin/sh','exec /opt/psql/lib/ld-linux-x86-64.so.2 --library-path /opt/psql/lib /opt/psql/bin/psql-real "$@"','') -join [char]10
  [IO.File]::WriteAllText("$stage\bin\psql", $wrapper, [Text.Encoding]::ASCII)
  docker exec $EdgeName mkdir -p /opt/psql
  if ($LASTEXITCODE -ne 0) { throw 'Cannot create isolated psql directory' }
  docker cp "$stage\." "$($EdgeName):/opt/psql/"
  if ($LASTEXITCODE -ne 0) { throw 'Cannot transfer staged psql' }
  docker exec $EdgeName chmod 755 /opt/psql/bin/psql /opt/psql/bin/psql-real /opt/psql/lib/ld-linux-x86-64.so.2
  if ($LASTEXITCODE -ne 0) { throw 'Cannot set psql executable modes' }
  $version = docker exec $EdgeName /opt/psql/bin/psql --version
  if ($LASTEXITCODE -ne 0 -or $version -notmatch 'PostgreSQL\) 15\.') { throw 'Incompatible staged psql runtime' }
  $probe = docker exec -e "PGPASSWORD=$ephemeralPw" $EdgeName /opt/psql/bin/psql -X -h 127.0.0.1 -U postgres -d postgres -At -c 'SELECT 1'
  if ($LASTEXITCODE -ne 0 -or $probe -ne '1') { throw 'Staged psql connection failed' }

  # 3.6.3 Sign synthetic anon/service_role JWTs from the disposable GOTRUE_JWT_SECRET.
  # PostgREST (PGRST_JWT_SECRET) and GoTrue share $gtSecret, so both trust these tokens.
  $keyOut = docker exec -e "GOTRUE_JWT_SECRET=$gtSecret" -e "DENO_DIR=/deno-cache" $EdgeName `
    sh -c 'cd /repo && deno run --cached-only --config functions/deno.json --allow-env functions/tests/localJwt.ts'
  if ($LASTEXITCODE -ne 0) { throw "localJwt signing failed" }
  $keyLines = @{}
  foreach ($line in $keyOut) {
    if ($line -match '^(SUPABASE_ANON_KEY|SUPABASE_SERVICE_ROLE_KEY)=(\S+)$') { $keyLines[$Matches[1]] = $Matches[2] }
  }
  $anonKey    = $keyLines['SUPABASE_ANON_KEY']
  $serviceKey = $keyLines['SUPABASE_SERVICE_ROLE_KEY']
  if (-not $anonKey -or -not $serviceKey) { throw "localJwt output parse failed" }

  # 3.6.4 Disposable DB marker (DISPOSABLE_DB_MARKER_TABLE = _block12_disposable_db_marker,
  # id = 1, 16-128 char [A-Za-z0-9_-] value; RLS-locked to service_role like a real marker table).
  $marker = 'b12phase2-' + $Stamp.Replace('-', '')
  if ($marker -notmatch '^[A-Za-z0-9_-]{16,128}$') { throw "marker fails DISPOSABLE_DB_MARKER pattern: $marker" }
  @"
CREATE TABLE IF NOT EXISTS public._block12_disposable_db_marker (
  id integer PRIMARY KEY CHECK (id = 1),
  marker text NOT NULL
);
INSERT INTO public._block12_disposable_db_marker (id, marker) VALUES (1, '$marker')
  ON CONFLICT (id) DO UPDATE SET marker = EXCLUDED.marker;
ALTER TABLE public._block12_disposable_db_marker ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS block12_marker_service_select ON public._block12_disposable_db_marker;
CREATE POLICY block12_marker_service_select ON public._block12_disposable_db_marker
  FOR SELECT TO service_role USING (true);
GRANT SELECT ON public._block12_disposable_db_marker TO service_role;
"@ | docker exec -i $PgName psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "marker table create/upsert failed" }
  $markerRead = "SELECT marker FROM public._block12_disposable_db_marker WHERE id = 1;" |
    docker exec -i $PgName psql -X -U postgres -d postgres -At -v ON_ERROR_STOP=1
  if ($LASTEXITCODE -ne 0 -or $markerRead.Trim() -ne $marker) { throw "marker read-back assert failed: $markerRead" }

  # 3.6.5 Shared edge env block (localSafety.ts contract: BLOCK12_LOCAL_EDGE=1, exact stub URL,
  # approved dummy keys; BILLING_HASH_HMAC_SECRET any non-empty value).
  $hmacSecret = [Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N')
  $edgeEnv = @(
    'DENO_DIR=/deno-cache',
    'BLOCK12_LOCAL_EDGE=1',
    'SUPABASE_URL=http://127.0.0.1:54321',
    "SUPABASE_ANON_KEY=$anonKey",
    "SUPABASE_SERVICE_ROLE_KEY=$serviceKey",
    'GEMINI_API_BASE_URL=http://127.0.0.1:8787',
    'STRIPE_API_BASE_URL=http://127.0.0.1:8787',
    'GEMINI_API_KEY=stub-local-gemini-key',
    'STRIPE_SECRET_KEY=sk_test_stub_local',
    # Synthetic fixture only. Never copy these values into a hosted project.
    "STRIPE_WEBHOOK_SECRET=$([Guid]::NewGuid().ToString('N'))",
    'STRIPE_PRO_MONTHLY_PRICE_ID=price_disposable_trial',
    'BLOCK12_CHECKOUT_OFFER_ID=offer_disposable_trial',
    'BLOCK12_CHECKOUT_TERMS_VERSION=disposable-v1',
    'BLOCK12_CHECKOUT_RECURRING_AMOUNT_MINOR=999',
    'BLOCK12_CHECKOUT_CURRENCY=usd',
    'BLOCK12_CHECKOUT_BILLING_INTERVAL=month',
    'BLOCK12_TRIAL_AI_ALLOWANCE=1',
    'BLOCK12_PAID_AI_ALLOWANCE=3',
    'BLOCK12_OFFLINE_VALIDITY_MS=0',
    "BILLING_HASH_HMAC_SECRET=$hmacSecret",
    'ALLOWED_WEB_ORIGINS=http://127.0.0.1:5173'
  )
  function Invoke-EdgeExec {
    param([switch]$Detached, [string[]]$ExtraEnv = @(), [Parameter(Mandatory)] [string]$Command)
    $execArgs = @('exec')
    if ($Detached) { $execArgs += '-d' }
    foreach ($e in (@($edgeEnv) + @($ExtraEnv))) { $execArgs += @('-e', $e) }
    $execArgs += @($EdgeName, 'sh', '-c', $Command)
    docker @execArgs
  }

  # 3.6.6 Optional standalone stub smoke probe (localStub.ts on 127.0.0.1:8787).
  # PORT OWNERSHIP RULE: the gated suite binds 8787 IN-PROCESS (Stage 2 test calls
  # startStubServer({port: 8787})), so this standalone stub MUST be probed and then KILLED
  # via its PID file before 3.6.8 runs, or Stage 2 fails with EADDRINUSE.
  Invoke-EdgeExec -Detached @() 'cd /repo && deno run --cached-only --config functions/deno.json --allow-net=127.0.0.1:8787 --allow-write=/tmp functions/tests/localStub.ts > /tmp/localStub.log 2>&1'
  if ($LASTEXITCODE -ne 0) { throw "localStub detached start failed" }
  Start-Sleep -Seconds 2
  Invoke-EdgeExec @() 'cd /repo && deno run --cached-only --config functions/deno.json --allow-net=127.0.0.1:8787 functions/tests/localStubProbe.ts'
  if ($LASTEXITCODE -ne 0) { throw "localStubProbe failed; inspect: docker exec $EdgeName cat /tmp/localStub.log" }
  Invoke-EdgeExec @() 'p=$(cat /tmp/localStub.pid); test -n $p && kill $p'
  if ($LASTEXITCODE -ne 0) { throw "localStub stop failed (PID file missing?)" }
  # Section 181: fail closed if the stub survives 20 probes — a held 8787 would make the
  # gated suite's in-process startStubServer({port: 8787}) die with EADDRINUSE.
  $stubStopped = $false
  for ($i = 0; $i -lt 20; $i++) {
    Invoke-EdgeExec @() 'p=$(cat /tmp/localStub.pid); test -n $p && kill -0 $p' | Out-Null
    if ($LASTEXITCODE -ne 0) { $stubStopped = $true; break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $stubStopped) { throw "localStub did not exit before gated suite (port 8787 still held)" }

  # 3.6.7 Local gateway (localGateway.ts): 127.0.0.1:54321 routes /auth/v1/* -> GoTrue (9999),
  # /rest/v1/* -> PostgREST (3000), /functions/v1/* -> all 4 live Edge handlers in-process;
  # 127.0.0.1:54322 raw TCP relay -> 127.0.0.1:5432 for the psql-based Issue #6 tests.
  # All targets default to loopback inside the shared netns (no env overrides needed).
  Invoke-EdgeExec -Detached @() 'cd /repo && deno run --cached-only --frozen --config functions/deno.json --allow-net=127.0.0.1:54321,127.0.0.1:54322,127.0.0.1:5432,127.0.0.1:9999,127.0.0.1:3000,127.0.0.1:8787 --allow-env --allow-write=/tmp functions/tests/localGateway.ts > /tmp/gateway.log 2>&1'
  if ($LASTEXITCODE -ne 0) { throw "localGateway detached start failed" }
  Invoke-EdgeExec @() 'cd /repo && deno run --cached-only --config functions/deno.json --allow-env --allow-net=127.0.0.1:9999,127.0.0.1:3000,127.0.0.1:54321,127.0.0.1:54322 functions/tests/localReadiness.ts'
  if ($LASTEXITCODE -ne 0) { throw "gateway readiness failed; inspect: docker exec $EdgeName cat /tmp/gateway.log" }
  # 8 zero-side-effect gateway assertions: GoTrue route 200; private schema NOT exposed
  # (406 PGRST106); marker row via REST with service key; 4x function routes reachable
  # (400/401/400/401 from the real handlers); unknown route 404 gateway_not_found.
  Invoke-EdgeExec @("DISPOSABLE_DB_MARKER=$marker") 'cd /repo && deno run --cached-only --config functions/deno.json --allow-env --allow-net=127.0.0.1:54321 functions/tests/localProbe.ts'
  if ($LASTEXITCODE -ne 0) { throw "localProbe failed" }

  # 3.6.8 Gated suite: supabase/functions/tests/edge_functions.test.ts with
  # SUPABASE_LIVE_TEST=true. Seven gated tests, each creating and cleaning up its own
  # synthetic users via the GoTrue admin API (no captcha provider is configured, so
  # TEST_TURNSTILE_TOKEN is inert — expected):
  #   1. Stage 2 live PostgREST private schema isolation, quota lease & Edge Functions
  #      integration (binds the stub on 8787 + handler router on 8788 in-process).
  #   2. Issue #6 service_commit_lease_and_save_result ownership/mismatch/replay_expired.
  #   3. Issue #6 atomic rollback on mid-transaction failure (psql via 54322 relay).
  #   4. HC-04 sync_plan_activation atomicity, first-insert races, 20-plan capacity.
  #   5. RLS/Test 5 bidirectional cross-account isolation & active_plan_id FK isolation.
  #   6. Sec176 gated live CI: sustained quota concurrency, lease expiry, duplicate commit
  #      replay, mid-flight entitlement check.
  #   7. Sec182 checkout, card and trial fields, completion, duplicate event and trial access.
  $runId = [Guid]::NewGuid().ToString()
  $suiteEnv = @(
    'SUPABASE_LIVE_TEST=true',
    'NO_COLOR=1',
    "DISPOSABLE_DB_MARKER=$marker",
    "ISSUE6_DB_URL=postgresql://postgres:$ephemeralPw@127.0.0.1:54322/postgres",
    "BLOCK12_TEST_RUN_ID=$runId"
  )
  $execArgs = @('exec')
  foreach ($e in (@($edgeEnv) + @($suiteEnv))) { $execArgs += @('-e', $e) }
  $execArgs += @($EdgeName, 'sh', '-c', 'export PATH=/opt/psql/bin:$PATH; cd /repo && deno test --cached-only --frozen --config functions/deno.json --allow-env --allow-net=127.0.0.1:54321,127.0.0.1:8787,127.0.0.1:8788 --allow-run=psql functions/tests/edge_functions.test.ts 2>&1')
  docker @execArgs | Tee-Object "$RunDir\edge-test.log"
  if ($LASTEXITCODE -ne 0) { throw "gated edge suite failed; inspect $RunDir\edge-test.log" }
  $logText = Get-Content -Raw "$RunDir\edge-test.log"
  if ($logText -notmatch 'ok \| 7 passed \| 0 failed') { throw "gated suite summary line missing; inspect $RunDir\edge-test.log" }
  foreach ($testName in @(
    'Stage 2 live PostgREST private schema isolation',
    'Issue #6 live integration: service_commit_lease_and_save_result',
    'Issue #6 live integration: commit transaction rolls back atomically',
    'HC-04 live integration: sync_plan_activation',
    'RLS live integration: cross-account data isolation',
    'Sec176 gated live CI: sustained quota concurrency',
    'Sec182 combined trial checkout and webhook without browser return'
  )) {
    if ($logText -notmatch [regex]::Escape($testName)) { throw "gated suite missing test: $testName" }
  }
  # Notes: 3.7 removes $RestName and $EdgeName (already in $OwnedContainers); the gateway
  # and stub die with the Edge container. GoTrue started in 3.5 without a captcha provider
  # and admin-created users are auto-confirmed, matching the suite's sign-in flow.
} finally {
  # 3.7 Retire companions first, then the owning database.
  $failedCleanup = @()
  for ($i = $OwnedContainers.Count - 1; $i -ge 0; $i--) {
    docker rm -f -v $OwnedContainers[$i] | Out-Null
    if ($LASTEXITCODE -ne 0) { $failedCleanup += $OwnedContainers[$i] }
  }
  if ($inventoryReady -and (Get-RunInventory 'after') -cne $inventory) {
    throw "Cleanup drift detected. Inspect $RunDir"
  }
  if ($failedCleanup.Count) { throw "Could not remove $failedCleanup" }
}
```

## 4. Distinct Rollback Fixtures (One Fresh `--network none` Container per Scenario)
| Draft | Empty DB Rollback Fixture | Populated Evidence Rollback Fixture |
|---|---|---|
| `0006` | `auth migrate` → `0001`–`0005` → `0006` → `0006_checkout_attempts.rollback.sql` → assert clean removal & `0005` baseline. | Seed `checkout_attempts` + consent rows → run rollback → assert **refusal** and zero row loss under both lock orders. |
| `0007` | `auth migrate` → `0001`–`0006` → `0007` → `0007_subscription_ownership.rollback.sql` → assert restored `0006` RPCs/grants. | Seed legacy replacement + webhook receipts → run rollback → assert evidence preserved, prior RPCs restored, reapplication succeeds. |
| `0008` | `auth migrate` → `0001`–`0007` → `0008` → `0008_subscription_ordering.rollback.sql` → assert restored `0007` RPCs/grants. | Seed ordered rows + `PROBE_1A`/`PROBE_1B` → run rollback → assert evidence preserved, stale revision rejection, invalidation on reapply. |
| `0009` | `auth migrate` → `0001`–`0009` → `0009_security_and_launch_hardening.rollback.sql` → assert `0003` 7-arg RPC, `0002` status/cleanup, `0001` write policies restored, empty `0009` tables dropped. | Seed `trial_redemptions`, `edge_rate_limits`, orphaned `pro_quota_reservations`, and failure columns → run rollback → assert `RAISE NOTICE` preserves all rows. |
| `0010` | `auth migrate` → `0001`–`0010` → `0010_quota_trial_invoice_hardening.rollback.sql` → assert exact `0009` RPC signatures restored and empty `0010` tables dropped. | Seed `account_quota_policies` and `subscription_invoice_failures` → run rollback → assert `RAISE NOTICE` preserves all rows with zero loss. |
