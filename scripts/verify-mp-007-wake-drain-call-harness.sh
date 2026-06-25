#!/usr/bin/env bash
# Copyright 2026 Rinq Contributors
# SPDX-License-Identifier: AGPL-3.0-only
#
# MP-007 wake/drain combined desktop harness wrapper.
#
# Starts the local Signal-Server `-Ptest-server` fixture, runs the
# committed MP-007 combined helper in `mp007_call` mode, and verifies
# that the helper observed both the message round-trip and the call
# branch in one bounded run.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SIGNAL_DESKTOP_ROOT="${SIGNAL_DESKTOP_ROOT:-/home/dima/Projects/Signal-Desktop}"
SIGNAL_SERVER_ROOT="${SIGNAL_SERVER_ROOT:-/home/dima/Projects/Signal-Server}"
HELPER_JS="${SIGNAL_DESKTOP_ROOT}/ts/test-helpers/multiProfilePluginHarness/multiProfilePluginHarness.node.js"

INTERNAL_DEADLINE_SECONDS="${MP007_CALL_HARNESS_DEADLINE:-360}"
FIXTURE_URL="${MP007_FIXTURE_URL:-http://localhost:8080}"
NUMBER="${MP007_NUMBER:-+15555550199}"
STEP_TIMEOUT_MS="${MP007_STEP_TIMEOUT_MS:-30000}"

RUNTIME_ROOT="${MP007_CALL_RUNTIME_ROOT:-$(mktemp -d -t rinq-mp007-call-XXXXXX)}"
ARTIFACTS_DIR="${RUNTIME_ROOT}/artifacts"
STARTUP_LOG="${ARTIFACTS_DIR}/signal-server.log"
HELPER_LOG="${ARTIFACTS_DIR}/mp007_call-helper.log"
mkdir -p "${ARTIFACTS_DIR}"

log() { printf '[mp007-call] %s\n' "$*"; }
fail() { printf '[mp007-call] FAIL: %s\n' "$*" >&2; exit "${2:-1}"; }

if [[ ! -d "${SIGNAL_SERVER_ROOT}" ]]; then
  fail "Signal-Server root not found at ${SIGNAL_SERVER_ROOT}" 6
fi
if [[ ! -f "${HELPER_JS}" ]]; then
  fail "combined harness JS not found at ${HELPER_JS}" 7
fi

MVN_PID=""
MVN_PGID=""

cleanup() {
  if [[ -n "${MVN_PGID}" ]] && kill -0 -- "-${MVN_PGID}" 2>/dev/null; then
    kill -TERM -- "-${MVN_PGID}" 2>/dev/null || true
    for _ in $(seq 1 30); do
      kill -0 -- "-${MVN_PGID}" 2>/dev/null || break
      sleep 1
    done
    if kill -0 -- "-${MVN_PGID}" 2>/dev/null; then
      kill -KILL -- "-${MVN_PGID}" 2>/dev/null || true
    fi
  fi
  if [[ -n "${MVN_PID}" ]]; then
    wait "${MVN_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT

start_fixture() {
  log "starting local Signal-Server fixture"
  cd "${SIGNAL_SERVER_ROOT}" || fail "cannot cd to Signal-Server root" 6
  TESTCONTAINERS_RYUK_DISABLED=true setsid ./mvnw \
    -pl service -am integration-test \
    -DskipTests=true \
    -DfoundationDb.serviceContainerNamePrefix=foundationdb \
    -Ptest-server \
    > "${STARTUP_LOG}" 2>&1 &
  MVN_PID=$!
  MVN_PGID="$(ps -o pgid= -p "${MVN_PID}" | tr -d ' ' || true)"
  if [[ -z "${MVN_PGID}" ]]; then
    fail "could not determine Signal-Server process group" 4
  fi
}

wait_for_fixture() {
  local start_ts elapsed saw_s3 saw_app saw_admin saw_server
  start_ts=$(date +%s)
  saw_s3=0
  saw_app=0
  saw_admin=0
  saw_server=0

  while true; do
    elapsed=$(( $(date +%s) - start_ts ))
    if [[ ${elapsed} -ge ${INTERNAL_DEADLINE_SECONDS} ]]; then
      fail "fixture readiness markers not seen within ${INTERNAL_DEADLINE_SECONDS}s; see ${STARTUP_LOG}" 2
    fi
    if ! kill -0 "${MVN_PID}" 2>/dev/null; then
      fail "Signal-Server process died before readiness markers; see ${STARTUP_LOG}" 4
    fi

    if [[ -s "${STARTUP_LOG}" ]]; then
      if [[ ${saw_s3} -eq 0 ]] && grep -q "Object at s3://a-bucket/asn.tsv has changed" "${STARTUP_LOG}"; then
        saw_s3=1
        log "fixture marker: LocalStack reached"
      fi
      if [[ ${saw_app} -eq 0 ]] && grep -qE "Started application@.*0\.0\.0\.0:8080" "${STARTUP_LOG}"; then
        saw_app=1
        log "fixture marker: application bound"
      fi
      if [[ ${saw_admin} -eq 0 ]] && grep -qE "Started admin@.*0\.0\.0\.0:8081" "${STARTUP_LOG}"; then
        saw_admin=1
        log "fixture marker: admin bound"
      fi
      if [[ ${saw_server} -eq 0 ]] && grep -qE "Started Server@.*\[11\.0\.[0-9]+,sto=" "${STARTUP_LOG}"; then
        saw_server=1
        log "fixture marker: server started"
      fi
    fi

    if [[ ${saw_s3} -eq 1 && ${saw_app} -eq 1 && ${saw_admin} -eq 1 && ${saw_server} -eq 1 ]]; then
      break
    fi
    sleep 2
  done
}

run_helper() {
  log "running combined MP-007 helper"
  cd "${SIGNAL_DESKTOP_ROOT}" || fail "cannot cd to Signal-Desktop root" 6
  RINQ_DESKTOP_RUNTIME_ROOT="${RUNTIME_ROOT}" \
  G11CB_HARNESS_MODE=mp007_call \
  MP007_FIXTURE_URL="${FIXTURE_URL}" \
  MP007_NUMBER="${NUMBER}" \
  MP007_STEP_TIMEOUT_MS="${STEP_TIMEOUT_MS}" \
    node "${HELPER_JS}" \
    > "${HELPER_LOG}" 2>&1
}

assert_result() {
  python3 - "$HELPER_LOG" <<'PY'
import json
import sys
from pathlib import Path

log_path = Path(sys.argv[1])
prefix = 'mp007_call-result: '
payload = None
for line in log_path.read_text(encoding='utf-8').splitlines():
  if line.startswith(prefix):
    payload = line[len(prefix):]
if payload is None:
  raise SystemExit('[mp007-call] FAIL: helper did not emit mp007_call-result line')

data = json.loads(payload)
required_true = {
  'secondaryDbAtCanonicalPath': data.get('secondaryDbAtCanonicalPath') is True,
  'ringingAfterFirstWake': data.get('ringingAfterFirstWake') is True,
  'defaultProfileBefore==defaultProfileAfter': data.get('defaultProfileBefore') == data.get('defaultProfileAfter'),
  'messageReceiveCount>0': isinstance(data.get('messageReceiveCount'), int) and data['messageReceiveCount'] > 0,
  'queuedCallMediaTypeSet': data.get('queuedCallMediaType') in {'audio', 'video'},
  'pendingEventKindIsCallOffer': data.get('pendingEventKind') == 'call_offer',
  'queuedServerGuidPresent': isinstance(data.get('queuedServerGuid'), str) and len(data['queuedServerGuid']) > 0,
  'messageQueuedServerGuidPresent': isinstance(data.get('messageQueuedServerGuid'), str) and len(data['messageQueuedServerGuid']) > 0,
}
missing = [name for name, ok in required_true.items() if not ok]
if missing:
  raise SystemExit('[mp007-call] FAIL: helper result assertions failed: ' + ', '.join(missing))
print(json.dumps({
  'messageReceiveCount': data.get('messageReceiveCount'),
  'pendingEventKind': data.get('pendingEventKind'),
  'queuedCallMediaType': data.get('queuedCallMediaType'),
  'queuedServerGuid': data.get('queuedServerGuid'),
  'secondaryDbAtCanonicalPath': data.get('secondaryDbAtCanonicalPath'),
}, sort_keys=True))
PY
}

start_fixture
wait_for_fixture

if run_helper; then
  :
else
  rc=$?
  log "combined helper failed rc=${rc}"
  cat "${HELPER_LOG}" >&2 || true
  exit "${rc}"
fi

RESULT_SUMMARY="$(assert_result)" || {
  rc=$?
  cat "${HELPER_LOG}" >&2 || true
  exit "${rc}"
}

log "PASS runtime_root=${RUNTIME_ROOT}"
printf '%s\n' "${RESULT_SUMMARY}"
exit 0
