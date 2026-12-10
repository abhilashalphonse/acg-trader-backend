#!/usr/bin/env bash
# Private OVH acceptance only.
set -euo pipefail
umask 077
ROOT=/root/acg-acceptance
B="$1"
F="${2:?Pass the exact frontend candidate SHA}"
BASE_IMAGE=acg-mt5-backend:cf2bca5
BASE_IMAGE_SHA=cf2bca59a20457c38dee37492153d1ed4849eb1c
IMAGE=acg-mt5-acceptance-candidate:$B
[[ "$B" =~ ^[0-9a-f]{40}$ && "$F" =~ ^[0-9a-f]{40}$ ]]
WORK=$(mktemp -d "$ROOT/native-browser.XXXXXX")
NAME=acg-mt5-native-browser-$(date +%s)
RUN="$ROOT/browser-evidence-$(date +%s)"
mkdir -p "$RUN" "$WORK/frontend" "$WORK/shared" "$WORK/backend"
cleanup() {
  set +e
  docker logs "$NAME" > "$RUN/backend.log" 2>&1
  if test -f "$WORK/shared/report.json"; then cp "$WORK/shared/report.json" "$RUN/report.json"; fi
  for screenshot in "$WORK/shared"/public-desktop-*.png; do if test -f "$screenshot"; then cp "$screenshot" "$RUN/"; fi; done
  if test -f "$WORK/recovery-logs/recovery-startup.log"; then cp "$WORK/recovery-logs/recovery-startup.log" "$RUN/recovery-startup.log"; fi
  docker rm -f "$NAME" "$NAME-recovery" >/dev/null 2>&1
  docker image rm "$IMAGE" >/dev/null 2>&1
  rm -rf "$WORK"
  echo "Evidence: $RUN"
  if test -s "$RUN/report.json"; then python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(json.dumps({k:d.get(k) for k in ("outcome","checks","blockedReason")},indent=2))' "$RUN/report.json"; fi
  grep '"closeTrace"' "$RUN/backend.log" | tail -n 60
}
trap cleanup EXIT
# Reuse only the approved dependency image, not its old application source.
# The exact candidate is built offline on the same isolated host.
git -C "$ROOT/backend" diff --exit-code "$BASE_IMAGE_SHA" "$B" -- package.json package-lock.json
test "$(docker image inspect "$BASE_IMAGE" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')" = "$BASE_IMAGE_SHA"
git -C "$ROOT/backend" archive "$B" src scripts tests package.json package-lock.json | tar -xf - -C "$WORK/backend"
cat > "$WORK/backend/Dockerfile" <<'DOCKER'
FROM acg-mt5-backend:cf2bca5
USER root
WORKDIR /app
RUN rm -rf /app/src /app/scripts /app/tests
COPY src /app/src
COPY scripts /app/scripts
COPY tests /app/tests
COPY package.json package-lock.json /app/
DOCKER
docker build --network=none --pull=false --label "org.opencontainers.image.revision=$B" -t "$IMAGE" "$WORK/backend"
test "$(docker image inspect "$IMAGE" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')" = "$B"
(cd "$WORK/backend" && find src -type f -print0 | sort -z | xargs -0 sha256sum) > "$WORK/expected-source.sha256"
# A pilot volume must not mask candidate source files or dependency directories.
python3 - <<'PY'
import json,subprocess
c=json.loads(subprocess.check_output(["docker","inspect","acg-mt5-pilot-backend"]))[0]
for m in c.get("Mounts",[]):
 d=m["Destination"].rstrip("/")
 for target in ("/app/src","/app/scripts","/app/tests","/app/node_modules","/app/package.json","/app/package-lock.json"):
  assert not (not d or d==target or target.startswith(d+"/") or d.startswith(target+"/")), "Pilot volume overlaps candidate code: "+d
PY
git -C "$ROOT/backend" show "$B:scripts/pr72-ci-e2e-harness.js" > "$WORK/harness.js"
git -C "$ROOT/backend" show "$B:scripts/pr72-release-readonly-inventory.js" > "$WORK/audit.js"
git -C "$ROOT/frontend" cat-file -e "$F^{commit}"
git -C "$ROOT/frontend" archive "$F" | tar -xf - -C "$WORK/frontend"
test "$(docker image inspect "$IMAGE" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')" = "$B"
docker exec -w "/work/$(basename "$WORK")/frontend" acg-pr154-runner sh -c 'npm ci --no-audit --no-fund && npm install --no-save --no-audit --no-fund playwright@1.56.1'
docker cp acg-pr154-runner:/opt/google/chrome "$WORK/chrome"
python3 - "$WORK/backend.env" <<'PY'
import json, subprocess, sys, re, time
c = json.loads(subprocess.check_output(["docker","inspect","acg-mt5-native-acceptance"]))[0]
env = dict(x.split("=",1) for x in c["Config"]["Env"])
assert re.fullmatch(r"mongodb://acg-mt5-pilot-mongo:27017/acg_mt5_acceptance_\d+\?replicaSet=acg-mt5", env["MONGODB_URI"])
assert env["MARKET_PROVIDER"] == "mt5"
assert env["PLATFORM_EVENTS_ENABLED"] == "false"
env.update({
 "CI":"true","NODE_ENV":"test","LOG_LEVEL":"info","PORT":"4000",
 "PR72_E2E_DISPOSABLE":"1","PR72_TRACE_CLOSE":"1","PR72_E2E_PRIVATE_DATA":"/acceptance/private.json",
 "MONGODB_URI":"mongodb://acg-mt5-pilot-mongo:27017/acg_mt5_acceptance_"+str(time.time_ns())+"?replicaSet=acg-mt5",
 "CORS_ORIGINS":"http://127.0.0.1:5174","TRADING_API_ENABLED":"true",
 "PLATFORM_EVENTS_ENABLED":"false","ACG_MONGO_RAILWAY_CUTOVER":"false",
 "MARKET_MT5_CURSOR_FILE":"/tmp/browser-cursor.json","ACG_ALERTS_ENABLED":"false",
 "ACG_ALERTS_STAGE2_CAPTURE":"false","ACG_AI_FUNDED_LIVE_ENABLED":"false",
 "ACG_PUBLIC_MARKET_DATA_ENABLED":"true","ACG_PUBLIC_MARKET_SYMBOLS":"EURUSD,BTCUSD",
 "NEWS_TRADING_ENFORCEMENT":"false","WEEKEND_HOLDING_ENFORCEMENT":"false"
})
for k in ["TWELVE_DATA_API_KEY","RAILWAY_MONGODB_URI"]:
 env.pop(k,None)
with open(sys.argv[1],"w") as f:
 for k,v in env.items():
  assert "\n" not in v and "\r" not in v
  f.write(k+"="+v+"\n")
PY
docker run -d --name "$NAME" --network container:acg-mt5-pilot --user 0:0 \
 --env-file "$WORK/backend.env" --volumes-from acg-mt5-pilot-backend:ro \
 -v "$WORK/harness.js:/app/scripts/pr72-ci-e2e-harness.js:ro" \
 -v "$WORK/audit.js:/app/scripts/pr72-release-readonly-inventory.js:ro" \
 -v "$WORK/shared:/acceptance" --entrypoint node "$IMAGE" scripts/pr72-ci-e2e-harness.js
for i in $(seq 1 90); do
 test -s "$WORK/shared/private.json" && break
 test "$(docker inspect "$NAME" --format '{{.State.Running}}')" = true || exit 1
 sleep 2
done
test -s "$WORK/shared/private.json"
docker exec "$NAME" sh -ec 'cd /app; find src -type f -print0 | sort -z | xargs -0 sha256sum' > "$WORK/actual-source.sha256"
cmp "$WORK/expected-source.sha256" "$WORK/actual-source.sha256"
docker run --rm --network container:acg-mt5-pilot --shm-size=1g \
 -v "$WORK/frontend:/frontend" -v "$WORK/shared:/acceptance" \
 -v "$WORK/chrome:/opt/google/chrome:ro" -w /frontend \
 -e CI=true -e PR72_E2E_DISPOSABLE=1 -e PR72_MARKET_PROVIDER=mt5 -e PR72_PUBLIC_MARKET_ACCEPTANCE=1 \
 -e PR72_E2E_PRIVATE_DATA=/acceptance/private.json -e PR72_E2E_REPORT=/acceptance/report.json \
 -e PR72_BACKEND_SHA="$B" -e PR72_FRONTEND_SHA="$F" \
 -e VITE_ACG_TRADER_API_BASE=http://127.0.0.1:4000 \
 -e VITE_ACG_TRADER_WS_URL=ws://127.0.0.1:4000/v1/ws \
 -e VITE_ACG_TRADER_TENANT=acg-pr72-ci -e VITE_ACG_EXECUTION_V4_ENABLED=true \
 --entrypoint bash mcr.microsoft.com/playwright:v1.56.1-noble -lc '
 set -e
 ln -sf /opt/google/chrome/google-chrome /usr/bin/google-chrome
 npm run dev -- --host 127.0.0.1 --port 5174 >/tmp/vite.log 2>&1 &
 for i in $(seq 1 60); do curl -fsS http://127.0.0.1:5174/ >/dev/null 2>&1 && break; sleep 1; done
 curl -fsS http://127.0.0.1:5174/ >/dev/null
 node tests/ui/pr72-release-browser.mjs'
AUDIT_DB=$(docker exec "$NAME" node -p 'new URL(process.env.MONGODB_URI).pathname.slice(1)')
docker exec -e PR72_READONLY_RELEASE_AUDIT=1 -e PR72_MT5_PRIVATE_ACCEPTANCE=1 \
 -e PR72_AUDIT_DATABASE="$AUDIT_DB" "$NAME" \
 node scripts/pr72-release-readonly-inventory.js --expect-approved
# Rehearse actual candidate and current MT5 production baseline on the same disposable database.
BASE=30254b958b26dccbf0ce8efb0838869b21fcb3ca
git -C "$ROOT/backend" diff --exit-code "$BASE" cf2bca5 -- package.json package-lock.json
mkdir -p "$WORK/recovery" "$WORK/recovery-logs"
git -C "$ROOT/backend" archive "$BASE" | tar -xf - -C "$WORK/recovery"
git -C "$ROOT/backend" show "$B:scripts/policy-recovery-rehearsal.js" > "$WORK/rehearsal.js"
docker stop --time 30 "$NAME" >/dev/null
docker run --rm --name "$NAME-recovery" --network container:acg-mt5-pilot --user 0:0 \
 --env-file "$WORK/backend.env" --volumes-from acg-mt5-pilot-backend:ro \
 -e PR72_MT5_PRIVATE_ACCEPTANCE=1 -e RECOVERY_SHA="$BASE" \
 -e RECOVERY_CHECKOUT=/recovery -e RUNNER_TEMP=/recovery-logs \
 -v "$WORK/recovery:/recovery" -v "$WORK/recovery-logs:/recovery-logs" \
 -v "$WORK/rehearsal.js:/app/scripts/policy-recovery-rehearsal.js:ro" \
 --entrypoint sh "$IMAGE" -ec 'ln -s /app/node_modules /recovery/node_modules; node scripts/policy-recovery-rehearsal.js'
# The signer key stays outside the candidate containers and is never uploaded.
# Sign only after the actual browser, financial inventory and recovery commands all exit zero.
if [[ -n "${ACG_MT5_ACCEPTANCE_SIGNING_KEY:-}" ]]; then
  KEY="$ACG_MT5_ACCEPTANCE_SIGNING_KEY"
  test -f "$KEY"
  test "$(stat -c '%a' "$KEY")" = 600
  python3 - "$WORK/shared/report.json" "$RUN/signed-payload.json" "$B" "$F" <<'PY'
import json,sys,time
d=json.load(open(sys.argv[1]))
assert d.get("outcome")=="PASS" and d.get("providerLive") is True
assert d.get("blockedReason") is None
assert d.get("backendSha")==sys.argv[3] and d.get("frontendSha")==sys.argv[4]
required=["native login via actual application form","browser session refresh after reload","federated ticket exchanged by application bootstrap","account switching through V4 account dropdown","real provider quote freshness for BTCUSD and EURUSD","V4 desktop execution available by default without audit query flag","V4 chart-plan review explicitly confirmed before submission","V4 ticket Buy button executes through authenticated backend","authenticated provider-price market order and initial margin","live-position stop loss edit","authenticated pending creation and cancellation","partial close and full close at provider-derived executable prices","cross-currency EUR account trade with live EURUSD conversion","frontend hides unverified cross-currency equity on controlled feed outage","isolated FX delivery interruption blocks exposure","frontend restores verified equity only after provider recovery","real FX quote recovery restores trading","authenticated live valuation after all positions closed","all executed commands have exactly one persisted order and deal","browser runtime without uncaught errors","real public MT5 candles and changing streamed prices without account access","authenticated chart handoff preserves public instrument timeframe and chart type"]
assert all(check in d.get("checks",[]) for check in required)
payload={"version":1,"provider":"mt5","outcome":"PASS","providerLive":True,"blockedReason":None,
"backendSha":sys.argv[3],"frontendSha":sys.argv[4],"issuedAt":int(time.time()),
"checks":required,"financialInventoryPassed":True,"recoveryRehearsalPassed":True,
"recoverySha":"30254b958b26dccbf0ce8efb0838869b21fcb3ca","runtimeImageSha":sys.argv[3]}
with open(sys.argv[2],"w") as f: json.dump(payload,f,separators=(",",":"))
PY
  openssl pkeyutl -sign -rawin -inkey "$KEY" -in "$RUN/signed-payload.json" -out "$RUN/signed-payload.sig"
  {
    printf '%s\n' ACG-MT5-PRIVATE-EVIDENCE-V1
    base64 -w0 "$RUN/signed-payload.json"; printf '\n'
    base64 -w0 "$RUN/signed-payload.sig"; printf '\n'
  } > "$RUN/github-evidence.txt"
  echo "Signed aggregate evidence: $RUN/github-evidence.txt"
fi
echo "NATIVE_MT5_BROWSER_ACCEPTANCE_PASSED"
