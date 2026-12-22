#!/usr/bin/env bash
# .mamori/bin/wait.sh <max-seconds> [interval] -- <command>
# Re-runs <command> until it succeeds or the time is up, in ONE tool call: the
# agent waits in the shell instead of looping turns that each re-read the whole
# context (cost layer, 0.5; see the wait guard). Prints only the last output
# (20 lines). Each try gets the time left, no more: a command that hangs (an
# unreachable API) is stopped at <max-seconds> instead of running past it.
# Exit: 0 ready · 1 not ready when time is up · 2 usage, or the command cannot
# run (not found, not executable: retrying would not help).
set -u
max="${1:-}"; shift || true
step=15
if [ "${1:-}" != "--" ] && [ -n "${1:-}" ]; then step="$1"; shift; fi
[ "${1:-}" = "--" ] && shift
case "$max" in ''|*[!0-9]*) echo "usage: wait.sh <max-seconds> [interval] -- <command>" >&2; exit 2;; esac
case "$step" in ''|*[!0-9]*|0) echo "usage: wait.sh <max-seconds> [interval] -- <command> (interval: whole seconds > 0)" >&2; exit 2;; esac
[ "$#" -gt 0 ] || { echo "usage: wait.sh <max-seconds> [interval] -- <command>" >&2; exit 2; }
# Children of a process: pgrep when there is one, ps otherwise (minimal images).
children() {
  if command -v pgrep >/dev/null 2>&1; then pgrep -P "$1" 2>/dev/null
  else ps -A -o pid= -o ppid= 2>/dev/null | awk -v p="$1" '$2 == p { print $1 }'; fi
}
# Signal a process and everything it started.
killtree() { local c; for c in $(children "$2"); do killtree "$1" "$c"; done; kill "-$1" "$2" 2>/dev/null; }
# If wait.sh itself is stopped, it takes the running try and its watchdog with it.
cur=""; dog=""; tmpf=""
cleanup() {
  [ -n "$dog" ] && killtree TERM "$dog"
  [ -n "$cur" ] && { killtree TERM "$cur"; ( sleep 2; killtree KILL "$cur" ) >/dev/null 2>&1 & }
  [ -n "$tmpf" ] && rm -f "$tmpf" "$tmpf.timeout"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# One try, at most $1 seconds: output in $out, exit code returned (124 = stopped).
try() {
  local lim="$1" f pid w rc; shift
  f="$(mktemp "${TMPDIR:-/tmp}/wait.XXXXXX")"; tmpf="$f"
  "$@" </dev/null >"$f" 2>&1 & pid=$!; cur="$pid"
  ( sleep "$lim" & s=$!; trap 'kill "$s" 2>/dev/null; exit 0' TERM; wait "$s"
    touch "$f.timeout"; killtree TERM "$pid"; ( sleep 2; killtree KILL "$pid" ) & ) >/dev/null 2>&1 & w=$!; dog="$w"
  wait "$pid" 2>/dev/null; rc=$?
  kill -TERM "$w" 2>/dev/null; wait "$w" 2>/dev/null; cur=""; dog=""
  [ -e "$f.timeout" ] && { rc=124; rm -f "$f.timeout"; }
  out="$(cat "$f")"; rm -f "$f"; tmpf=""
  return "$rc"
}
start=$(date +%s); tries=0; out=""
while :; do
  tries=$((tries+1))
  left=$(( max - ($(date +%s) - start) )); [ "$left" -lt 1 ] && left=1
  try "$left" "$@"; rc=$?
  if [ "$rc" = 0 ]; then
    echo "READY after $(( $(date +%s) - start )) s ($tries tries)"; printf '%s\n' "$out" | tail -n 20; exit 0
  fi
  if [ "$rc" = 126 ] || [ "$rc" = 127 ]; then
    echo "CANNOT RUN (exit $rc: not found or not executable), not retried"; printf '%s\n' "$out" | tail -n 20; exit 2
  fi
  [ "$rc" = 124 ] && out="${out:+$out
}(try stopped at the time limit)"
  if [ $(( $(date +%s) - start + step )) -gt "$max" ]; then
    echo "NOT READY after $(( $(date +%s) - start )) s ($tries tries)"; printf '%s\n' "$out" | tail -n 20; exit 1
  fi
  sleep "$step" & wait $!  # interruptible: a TERM is handled now, not after the sleep
done
