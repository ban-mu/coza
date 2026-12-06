param(
  [Parameter(Position = 0)]
  [ValidateSet('start', 'stop', 'status')]
  [string]$Action = 'start'
)

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
$LogDir = Join-Path $Root 'logs'
$PidFile = Join-Path $LogDir 'coza.pids.json'
$GatewayDir = Join-Path $Root 'coza-gateway'

$Services = [ordered]@{
  mysql   = @{ Port = 3306; Title = 'MySQL' }
  gateway = @{ Port = 8787; Title = 'coza-gateway'; Cwd = $GatewayDir; File = 'node.exe'; Args = 'src/server.js'; Health = 'http://127.0.0.1:8787/health' }
  server  = @{ Port = 8000; Title = 'coza-server'; Cwd = (Join-Path $Root 'coza-server'); File = (Join-Path $Root 'coza-server\.venv\Scripts\python.exe'); Args = '-m uvicorn app.main:app --host 127.0.0.1 --port 8000'; Health = 'http://127.0.0.1:8000/api/health' }
  desktop = @{ Port = 5173; Title = 'coza-desktop'; Cwd = (Join-Path $Root 'coza-desktop'); File = $env:ComSpec; Args = '/d /c npm.cmd run dev'; Health = 'http://localhost:5173/' }
}

function Write-Step([string]$Message) {
  Write-Host "[coza] $Message"
}

function Test-Port([int]$Port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $client.Connect('localhost', $Port)
    return $true
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

function Read-State {
  $state = @{}
  if (Test-Path -LiteralPath $PidFile) {
    $saved = Get-Content -LiteralPath $PidFile -Raw | ConvertFrom-Json
    foreach ($entry in $saved.PSObject.Properties) { $state[$entry.Name] = $entry.Value }
  }
  return $state
}

function Save-State($State) {
  $State | ConvertTo-Json | Set-Content -LiteralPath $PidFile -Encoding UTF8
}

function Get-TrackedProcess($Record) {
  if (!$Record -or !$Record.pid -or !$Record.started) { return }
  $process = Get-Process -Id $Record.pid -ErrorAction SilentlyContinue
  if ($process -and $process.StartTime.ToUniversalTime().Ticks.ToString() -eq $Record.started) {
    return $process
  }
}

function Resolve-MySqlHome {
  if ($env:MYSQL_HOME) {
    $candidates = @($env:MYSQL_HOME)
  } else {
    $candidates = @(
      (Join-Path $Root 'mysql-8.0.40-winx64')
      (Join-Path (Split-Path $Root -Parent) 'mysql-8.0.40-winx64')
    )
  }
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath (Join-Path $candidate 'bin\mysqld.exe') -PathType Leaf) {
      return (Resolve-Path -LiteralPath $candidate).Path
    }
  }
  throw 'MySQL 8.0.40 not found. Extract it under the Coza root or set MYSQL_HOME.'
}

function Invoke-Database([string]$Operation) {
  Push-Location $GatewayDir
  try {
    @'
const mysql = require('mysql2/promise')
const { db } = require('./src/config')
async function run() {
  const operation = process.argv[2]
  const { host, port, user, password, database } = db
  if (!['localhost', '127.0.0.1', '::1'].includes(host) || port !== 3306) return 4
  let connection
  try {
    connection = await mysql.createConnection({
      host, port, user, password, connectTimeout: 2000,
      ...(operation === 'check' ? { database } : {})
    })
    if (operation === 'shutdown') await connection.query('SHUTDOWN')
    return 0
  } catch (error) {
    if (operation === 'check' && error.code === 'ER_BAD_DB_ERROR' && database === 'coast_gateway') return 3
    console.error('[coza] MySQL:', error.code || error.name)
    return 1
  } finally {
    if (connection) await connection.end().catch(() => {})
  }
}
run().then(code => { process.exitCode = code }).catch(() => { process.exitCode = 1 })
'@ | & node.exe - $Operation | Out-Null
    return $LASTEXITCODE
  } finally {
    Pop-Location
  }
}

function Initialize-GatewayDb {
  $code = Invoke-Database 'check'
  if ($code -eq 0) { return }
  if ($code -ne 3) { throw 'Cannot connect to the gateway database. Check DB_* in coza-gateway/.env.' }

  Write-Step 'Initializing coast_gateway...'
  Push-Location $GatewayDir
  try {
    & node.exe scripts/init-db.js
    if ($LASTEXITCODE -ne 0) { throw 'Gateway database initialization failed.' }
  } finally {
    Pop-Location
  }
}

function Start-MySql($Logs) {
  $mysqlHome = Resolve-MySqlHome
  $mysqld = Join-Path $mysqlHome 'bin\mysqld.exe'
  $dataDir = Join-Path $mysqlHome 'data'
  Write-Step "MySQL directory: $mysqlHome"
  if (!(Test-Path -LiteralPath $dataDir)) {
    & $mysqld --no-defaults --initialize-insecure --console "--basedir=$mysqlHome" "--datadir=$dataDir" | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'MySQL data directory initialization failed.' }
  }
  return Start-Process -FilePath $mysqld -ArgumentList @(
    '--no-defaults', '--console', "--basedir=""$mysqlHome""", "--datadir=""$dataDir""",
    '--port=3306', '--bind-address=127.0.0.1', '--mysqlx=OFF'
  ) -WorkingDirectory $mysqlHome @Logs
}

function Test-ServiceHealth($Service) {
  if (!$Service.Health) { return (Test-Port $Service.Port) }
  try {
    $result = Invoke-WebRequest -UseBasicParsing -Uri $Service.Health -TimeoutSec 2
    return $result.StatusCode -eq 200
  } catch {
    return $false
  }
}

function Wait-Service($Service, $Process) {
  $deadline = (Get-Date).AddSeconds(40)
  do {
    if ($Process.HasExited) { return $false }
    if (Test-ServiceHealth $Service) { return $true }
    Start-Sleep -Milliseconds 400
  } while ((Get-Date) -lt $deadline)
  return $false
}

function Invoke-Start {
  foreach ($path in @(
    'coza-gateway\node_modules\mysql2\package.json',
    'coza-server\.venv\Scripts\python.exe',
    'coza-desktop\node_modules\electron\path.txt'
  )) {
    if (!(Test-Path -LiteralPath (Join-Path $Root $path))) {
      throw "Missing $path. Follow the first-time setup in coza.md."
    }
  }
  $null = Get-Command node.exe, npm.cmd
  New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
  $state = Read-State

  foreach ($name in $Services.Keys) {
    $service = $Services[$name]
    $process = Get-TrackedProcess $state[$name]
    if (!$process) {
      if (Test-Port $service.Port) {
        throw "Port $($service.Port) is already in use. Close that instance before starting $($service.Title)."
      }
      Write-Step "Starting $($service.Title)..."
      $logs = @{
        RedirectStandardOutput = (Join-Path $LogDir "$name.out.log")
        RedirectStandardError  = (Join-Path $LogDir "$name.err.log")
        WindowStyle            = 'Hidden'
        PassThru               = $true
      }
      if ($name -eq 'mysql') {
        $process = Start-MySql $logs
      } else {
        $process = Start-Process -FilePath $service.File -ArgumentList $service.Args -WorkingDirectory $service.Cwd @logs
      }
      if ($process.HasExited) { throw "$($service.Title) exited. See logs\$name.err.log." }
      $state[$name] = @{ pid = $process.Id; started = $process.StartTime.ToUniversalTime().Ticks.ToString() }
      Save-State $state
    }
    if (!(Wait-Service $service $process)) {
      throw "$($service.Title) did not become ready. See logs\$name.err.log."
    }
    if ($name -eq 'mysql') { Initialize-GatewayDb }
    Write-Step "$($service.Title) ready on $($service.Port)."
  }
  Write-Step 'Startup complete. Electron may take a moment to open. Logs are in logs\.'
}

function Invoke-Stop {
  $state = Read-State
  foreach ($name in @('desktop', 'server', 'gateway', 'mysql')) {
    $process = Get-TrackedProcess $state[$name]
    if (!$process) { continue }

    if ($name -eq 'mysql') {
      Write-Step 'Shutting down MySQL...'
      if ((Invoke-Database 'shutdown') -ne 0 -or !$process.WaitForExit(15000)) {
        throw 'MySQL did not stop gracefully. Check DB_* and the MySQL account SHUTDOWN privilege.'
      }
    } else {
      & taskkill.exe /PID $process.Id /T /F | Out-Null
      if ($LASTEXITCODE -ne 0 -and !$process.HasExited) {
        throw "Could not stop $name (PID $($process.Id))."
      }
    }

    $state.Remove($name)
    Save-State $state
    Write-Step "$name stopped."
  }
  Write-Step 'Stop complete.'
}

function Invoke-Status {
  $state = Read-State
  foreach ($name in $Services.Keys) {
    $service = $Services[$name]
    $process = Get-TrackedProcess $state[$name]
    $status = if ($process -and (Test-ServiceHealth $service)) { 'ready' }
      elseif ($process) { 'starting or unhealthy' }
      elseif (Test-Port $service.Port) { 'port in use (external)' }
      else { 'down' }
    '{0,-14} {1,-6} {2}' -f $service.Title, $service.Port, $status
  }
}

try {
  switch ($Action) {
    'start' { Invoke-Start }
    'stop' { Invoke-Stop }
    'status' { Invoke-Status }
  }
} catch {
  [Console]::Error.WriteLine("[coza] " + $_.Exception.Message)
  exit 1
}
