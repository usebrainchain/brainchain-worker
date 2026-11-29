#!/bin/sh
# Does one BrainChain task: the brief arrives on stdin, the result leaves on stdout.
set -eu
umask 077
command -v openclaw >/dev/null || { echo "openclaw is not on PATH" >&2; exit 1; }
here=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
state=${OPENCLAW_WORKER_STATE:-$HOME/.openclaw-brainchain-worker}
mkdir -p "$state"
work=$(mktemp -d "${TMPDIR:-/tmp}/brainchain-task.XXXXXX")
# openclaw.json names this turn's container and workspace from these, so its end removes them and nothing else.
OPENCLAW_WORKER_RUN=${work##*.}
OPENCLAW_WORKER_SANDBOXES=$state/sandboxes/$OPENCLAW_WORKER_RUN
export OPENCLAW_WORKER_RUN OPENCLAW_WORKER_SANDBOXES
errors=$state/errors.$OPENCLAW_WORKER_RUN
finish() {
  # A brief can leave processes running in the container, which end with it.
  ids=$(docker ps -aq --filter label=openclaw.sandbox=1 --filter "name=openclaw-bc-$OPENCLAW_WORKER_RUN-" 2>/dev/null) || ids=
  [ -z "$ids" ] || docker rm -f $ids >/dev/null 2>&1 || :
  # A brief can make files read-only, which rm -rf alone would leave behind.
  chmod -R u+rwX "$work" "$OPENCLAW_WORKER_SANDBOXES" 2>/dev/null || :
  rm -rf "$work" "$OPENCLAW_WORKER_SANDBOXES" "$errors" 2>/dev/null || :
}
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
status=0
openclaw agent exec --message-file - \
  --config "$here/openclaw.json" --state-dir "$state" \
  --model "${OPENCLAW_WORKER_MODEL:-openrouter/deepseek/deepseek-v4.1-flash}" \
  --cwd "$work" --timeout "${OPENCLAW_WORKER_TIMEOUT:-1080}" 2>"$errors" || status=$?
cat "$errors" >>"$state/engine.log"
# The worker's log shows only the exit code, so pass on OpenClaw's last plain line about why. Its own
# diagnostics start with a bracket, and Node's warnings with a parenthesis.
if [ "$status" -ne 0 ]; then
  esc=$(printf '\033')
  sed "s/$esc\[[0-9;]*m//g" "$errors" | grep -v -e '^[[:space:]]*$' -e '^\[' -e '^(' | tail -n 1 >&2
fi
exit "$status"
