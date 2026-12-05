param(
  [ValidateSet('duplicate', 'temp_fail', 'perm_fail', 'parallel', 'crash', 'burst', 'all')]
  [string]$Scenario = 'all',
  [string]$ApiUrl = 'http://localhost:3001'
)

$ErrorActionPreference = 'Stop'

function Send-Webhook {
  param([string]$EventId, [string]$OrderId, [string]$Simulate = 'ok')
  $body = @{
    eventId = $EventId
    type = 'order.created'
    data = @{
      orderId = $OrderId
      customerId = 'CUS-DEMO'
      simulate = $Simulate
    }
  } | ConvertTo-Json -Depth 4
  Invoke-RestMethod -Method Post -Uri "$ApiUrl/webhooks" -ContentType 'application/json' -Body $body
}

function Run-Duplicate {
  Write-Host '=== Scenario 1: Simultaneous duplicate deliveries ==='
  $ts = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $eventId = "evt_dup_$ts"
  $jobs = 1..10 | ForEach-Object {
    $idx = $_
    Start-Job -ScriptBlock {
      param($url, $eid, $i)
      $body = @{
        eventId = $eid
        type = 'order.created'
        data = @{ orderId = "ORD-DUP-$i"; customerId = 'CUS-1'; simulate = 'ok' }
      } | ConvertTo-Json -Depth 4
      Invoke-RestMethod -Method Post -Uri "$url/webhooks" -ContentType 'application/json' -Body $body
    } -ArgumentList $ApiUrl, $eventId, $idx
  }
  $jobs | Wait-Job | Receive-Job | Out-Null
  $jobs | Remove-Job
  Start-Sleep -Seconds 2
  Invoke-RestMethod -Uri "$ApiUrl/webhooks/$eventId" | ConvertTo-Json -Depth 6
}

function Run-TempFail {
  Write-Host '=== Scenario 2: Temporary failure (fail_then_succeed:2) ==='
  $ts = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $eventId = "evt_temp_$ts"
  Send-Webhook -EventId $eventId -OrderId "ORD-TEMP-$ts" -Simulate 'fail_then_succeed:2' | Out-Null
  Write-Host "Submitted $eventId. Inspect at $ApiUrl/webhooks/$eventId or http://localhost:3000"
}

function Run-PermFail {
  Write-Host '=== Scenario 3: Permanent failure (always_fail) ==='
  $ts = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $eventId = "evt_perm_$ts"
  Send-Webhook -EventId $eventId -OrderId "ORD-PERM-$ts" -Simulate 'always_fail' | Out-Null
  Write-Host "Submitted $eventId. Will exhaust MAX_ATTEMPTS and allow manual retry via POST $ApiUrl/webhooks/$eventId/retry"
}

function Run-Parallel {
  Write-Host '=== Scenario 4: Parallel processing (6 slow:5 events) ==='
  $ts = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  1..6 | ForEach-Object {
    Send-Webhook -EventId "evt_par_${ts}_$_" -OrderId "ORD-PAR-$_" -Simulate 'slow:5' | Out-Null
  }
  Write-Host "Submitted 6 slow:5 events (evt_par_${ts}_1..6)."
}

function Run-Crash {
  Write-Host '=== Scenario 5: Worker crash recovery ==='
  $ts = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $eventId = "evt_crash_$ts"
  Send-Webhook -EventId $eventId -OrderId "ORD-CRASH-$ts" -Simulate 'slow:8' | Out-Null
  Start-Sleep -Seconds 2
  $state = Invoke-RestMethod -Uri "$ApiUrl/webhooks/$eventId"
  $worker = $state.event.lockedBy
  if ($worker) {
    Write-Host "Killing container webhook-$worker..."
    docker kill "webhook-$worker"
    Write-Host 'Waiting 12s for lease expiry and peer recovery...'
    Start-Sleep -Seconds 12
    Invoke-RestMethod -Uri "$ApiUrl/webhooks/$eventId" | ConvertTo-Json -Depth 6
    docker start "webhook-$worker" | Out-Null
  } else {
    Write-Host 'Event was not in processing state when checked.'
  }
}

function Run-Burst {
  Write-Host '=== Scenario 6 (Stretch): Burst 500 events ==='
  $ts = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $jobs = 1..500 | ForEach-Object {
    $idx = $_
    $body = @{
      eventId = "evt_burst_${ts}_$idx"
      type = 'order.created'
      data = @{ orderId = "ORD-BURST-$idx"; customerId = 'CUS-BURST'; simulate = 'ok' }
    } | ConvertTo-Json -Depth 4
    Start-Job -ScriptBlock {
      param($url, $json)
      Invoke-RestMethod -Method Post -Uri "$url/webhooks" -ContentType 'application/json' -Body $json | Out-Null
    } -ArgumentList $ApiUrl, $body
    while ((Get-Job -State Running).Count -ge 20) {
      Start-Sleep -Milliseconds 50
    }
  }
  Get-Job | Wait-Job | Remove-Job
  Start-Sleep -Seconds 3
  (Invoke-RestMethod -Uri "$ApiUrl/webhooks?limit=5").summary | ConvertTo-Json
}

switch ($Scenario) {
  'duplicate' { Run-Duplicate }
  'temp_fail' { Run-TempFail }
  'perm_fail' { Run-PermFail }
  'parallel'  { Run-Parallel }
  'crash'     { Run-Crash }
  'burst'     { Run-Burst }
  'all' {
    Run-Duplicate
    Run-TempFail
    Run-PermFail
    Run-Parallel
  }
}
