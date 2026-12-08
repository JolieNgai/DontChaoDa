#!/usr/bin/env bash
# Runs a JMeter profile against the Firebase Auth emulator and gates on thresholds.
# Usage: tests/performance/run-jmeter.sh <smoke|load|stress|soak> [extra jmeter args, e.g. -Jduration=600]
# Requires `jmeter` on PATH (or JMETER_HOME set) and the emulator running (npm run emulator in tests/).
set -euo pipefail

PROFILE="${1:-smoke}"; shift || true
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/results/$PROFILE"
JMETER="${JMETER_HOME:+$JMETER_HOME/bin/}jmeter"
case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) JMETER="$JMETER.bat" ;; esac

rm -rf "$OUT" && mkdir -p "$OUT"

"$JMETER" -n \
  -t "$HERE/auth-load.jmx" \
  -q "$HERE/profiles/$PROFILE.properties" \
  -l "$OUT/results.jtl" \
  -j "$OUT/jmeter.log" \
  -e -o "$OUT/html-report" \
  "$@"

if [ ! -s "$OUT/results.jtl" ]; then
  echo "JMeter produced no results; see $OUT/jmeter.log" >&2
  tail -n 30 "$OUT/jmeter.log" >&2 || true
  exit 1
fi

node "$HERE/../scripts/jmeter-report.mjs" \
  --jtl "$OUT/results.jtl" \
  --profile "$PROFILE" \
  --baseline "$HERE/baseline.json" \
  --json "$OUT/summary.json" \
  ${GITHUB_STEP_SUMMARY:+--summary "$GITHUB_STEP_SUMMARY"}
