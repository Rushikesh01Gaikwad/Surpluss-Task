#!/usr/bin/env bash
set -euo pipefail

API_URL="${API_URL:-http://localhost:3001}"
SCENARIO="${1:-all}"

post_event() {
  local payload="$1"
  curl -sS -o /dev/null -w "%{http_code}\n" -X POST "${API_URL}/webhooks" \
    -H "Content-Type: application/json" \
    -d "${payload}"
}

run_duplicate() {
  echo "=== Scenario 1: Duplicate event (10 concurrent requests, different later payloads) ==="
  local ts
  ts="$(date +%s)"
  for i in $(seq 1 10); do
    curl -sS -X POST "${API_URL}/webhooks" \
      -H "Content-Type: application/json" \
      -d "{\"eventId\":\"evt_dup_${ts}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-DUP-${i}\",\"customerId\":\"CUS-1\",\"simulate\":\"ok\"}}" &
  done
  wait
  echo ""
  sleep 2
  curl -sS "${API_URL}/webhooks/evt_dup_${ts}"
  echo ""
}

run_temp_fail() {
  echo "=== Scenario 2: Temporary failure (fail_then_succeed:2) ==="
  local ts
  ts="$(date +%s)"
  post_event "{\"eventId\":\"evt_temp_${ts}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-TEMP-${ts}\",\"customerId\":\"CUS-2\",\"simulate\":\"fail_then_succeed:2\"}}"
  echo "Submitted evt_temp_${ts}. Watch http://localhost:3000 or poll GET /webhooks/evt_temp_${ts}"
}

run_perm_fail() {
  echo "=== Scenario 3: Permanent failure (always_fail) ==="
  local ts
  ts="$(date +%s)"
  post_event "{\"eventId\":\"evt_perm_${ts}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-PERM-${ts}\",\"customerId\":\"CUS-3\",\"simulate\":\"always_fail\"}}"
  echo "Submitted evt_perm_${ts}. Retries will stop at MAX_ATTEMPTS and allow manual retry via POST /webhooks/evt_perm_${ts}/retry"
}

run_parallel() {
  echo "=== Scenario 4: Parallel processing (6 slow:5 events) ==="
  local ts
  ts="$(date +%s)"
  for i in $(seq 1 6); do
    post_event "{\"eventId\":\"evt_par_${ts}_${i}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-PAR-${i}\",\"customerId\":\"CUS-4\",\"simulate\":\"slow:5\"}}" > /dev/null
  done
  echo "Submitted 6 slow:5 events (evt_par_${ts}_1..6). Check worker-1 and worker-2 logs or UI."
}

run_crash() {
  echo "=== Scenario 5: Worker crash recovery ==="
  local ts
  ts="$(date +%s)"
  local id="evt_crash_${ts}"
  post_event "{\"eventId\":\"${id}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-CRASH-${ts}\",\"customerId\":\"CUS-5\",\"simulate\":\"slow:8\"}}"
  sleep 2
  echo "Current event state before kill:"
  curl -sS "${API_URL}/webhooks/${id}"
  echo ""
  local worker
  worker=$(curl -sS "${API_URL}/webhooks/${id}" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.event.lockedBy || '')")
  if [ -n "${worker}" ]; then
    echo "Killing container webhook-${worker}..."
    docker kill "webhook-${worker}"
    echo "Waiting 12s for lease expiry and recovery by peer worker..."
    sleep 12
    curl -sS "${API_URL}/webhooks/${id}"
    echo ""
    echo "Restarting webhook-${worker}..."
    docker start "webhook-${worker}"
  else
    echo "Could not determine lockedBy worker (event may already have completed)."
  fi
}

run_burst() {
  echo "=== Scenario 6 (Stretch): Burst 500 events ==="
  local ts
  ts="$(date +%s)"
  seq 1 500 | xargs -P 20 -I {} curl -sS -o /dev/null -X POST "${API_URL}/webhooks" \
    -H "Content-Type: application/json" \
    -d "{\"eventId\":\"evt_burst_${ts}_{}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-BURST-{}\",\"customerId\":\"CUS-BURST\",\"simulate\":\"ok\"}}"
  echo "Submitted 500 events. Check summary at ${API_URL}/webhooks?limit=5"
}

case "${SCENARIO}" in
  duplicate) run_duplicate ;;
  temp_fail) run_temp_fail ;;
  perm_fail) run_perm_fail ;;
  parallel) run_parallel ;;
  crash) run_crash ;;
  burst) run_burst ;;
  all)
    run_duplicate
    run_temp_fail
    run_perm_fail
    run_parallel
    ;;
  *)
    echo "Usage: $0 [duplicate|temp_fail|perm_fail|parallel|crash|burst|all]"
    exit 1
    ;;
esac
