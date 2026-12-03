#!/usr/bin/env bash
# Run from the repo root on a host with tmux. Both panes share only the verification profile.
set -euo pipefail
helper=.skills/verify-vela/scripts/vela-verify.sh
run="reconnect-$(date +%s)-$$"
state="/tmp/vela-verify/$run"
evidence="${VELA_EVIDENCE_ROOT:-/tmp/vela-evidence}/$run"
t=(tmux -L "vela-verify-$run")
cli=(bun "$PWD/packages/vela/src/cli/main.ts")
cleanup() {
  "$helper" run "$run" final-stop daemon stop || true
  "$helper" cleanup "$run"
}
trap cleanup EXIT
"$helper" launch "$run" --session pane-a --thinking low --approve
pane_a=$("${t[@]}" display-message -p -t vela '#{pane_id}')
command=$(printf '%q ' env -i "PATH=$PATH" TERM=xterm-256color "HOME=$state/userhome" "VELA_DIR=$state/home" VELA_MODEL=mock VELA_VERIFY=1 VELA_OFFLINE=1 "${cli[@]}" --session pane-b --thinking high --approve)
pane_b=$("${t[@]}" new-window -dP -F '#{pane_id}' -t vela -c "$state/work" "exec $command")
screen() { "${t[@]}" capture-pane -p -t "$1" -S -; }
wait_for() {
  for ((i=0; i<160; i++)); do
    if screen "$1" | grep -Fq "$2"; then return; fi
    sleep .1
  done
  screen "$1" >&2
  return 1
}
wait_for "$pane_b" 'mock/mock-model'
"${t[@]}" send-keys -t "$pane_a" -l 'draft for pane A'
"${t[@]}" send-keys -t "$pane_b" -l $'\033[200~draft for pane B\nsecond  line\033[201~'
"$helper" run "$run" stop daemon stop
wait_for "$pane_a" 'Disconnected from Vela daemon'
wait_for "$pane_b" 'Disconnected from Vela daemon'
"${t[@]}" send-keys -t "$pane_a" Enter
# Commit a reply from a third client while both panes are between socket attempts.
"$helper" run "$run" missed --session pane-a -p 'read a.txt'
wait_for "$pane_a" 'Reconnected to Vela daemon'
wait_for "$pane_b" 'Reconnected to Vela daemon'
wait_for "$pane_a" 'hello from the verify-vela fixture'
screen "$pane_a" > "$evidence/pane-a.txt"
screen "$pane_b" > "$evidence/pane-b.txt"
[[ $(grep -Fc 'hello from the verify-vela fixture' "$evidence/pane-a.txt") == 1 ]]
! grep -Fq 'hello from the verify-vela fixture' "$evidence/pane-b.txt" || exit 1
for pair in "a:A:low" "b:B:high"; do
  IFS=: read -r id draft thinking <<< "$pair"
  grep -Fq "session pane-$id" "$evidence/pane-$id.txt"
  grep -Fq "draft for pane $draft" "$evidence/pane-$id.txt"
  grep -Fq "mock/mock-model · $thinking" "$evidence/pane-$id.txt"
done
"$helper" run "$run" deliberate-stop daemon stop
wait_for "$pane_b" 'Could not reconnect:'
"$helper" run "$run" offline-status daemon status
grep -Fq 'daemon stopped' "$evidence/offline-status.stdout"
# Bracketed paste inserts a literal newline before the command.
"${t[@]}" send-keys -t "$pane_b" -l $'\033[200~\n/reconnect\033[201~'
"${t[@]}" send-keys -t "$pane_b" Enter
for ((i=0; i<100; i++)); do
  [[ $(screen "$pane_b" | grep -Fc 'Reconnected to Vela daemon') == 2 ]] && break
  sleep .1
done
screen "$pane_b" > "$evidence/manual.txt"
[[ $(grep -Fc 'Reconnected to Vela daemon' "$evidence/manual.txt") == 2 ]]
grep -Fq 'draft for pane B' "$evidence/manual.txt"
grep -Fq 'second  line' "$evidence/manual.txt"
check_inputs() {
  "$helper" exec "$run" "$1" bun -e '
    const { connectRuntime } = await import(process.argv.at(-2))
    const rt = await connectRuntime({autoStart: false})
    try {
      const id = "pane-b"
      const {messages} = await rt.sessions.messages({sessionId: id})
      const users = messages.filter(m => m.role === "user").map(m => m.text)
      const expected = process.argv.at(-1) === "before-enter" ? [] : ["draft for pane B\nsecond  line"]
      const queued = (await rt.sessions.inspect(id)).queuedSteering
      if (JSON.stringify(users) !== JSON.stringify(expected) || queued.length) throw Error(JSON.stringify({users, queued}))
      console.log(JSON.stringify({users, queued}))
    } finally { await rt.dispose() }
  ' "$PWD/packages/vela/src/index.ts" "$1"
}
check_inputs before-enter
"${t[@]}" send-keys -t "$pane_b" Enter
wait_for "$pane_b" "I'm the Vela demo model"
check_inputs after-enter
"$helper" run "$run" post-manual daemon status
grep -Fq 'daemon running' "$evidence/post-manual.stdout"
echo "Two panes recovered their own sessions and drafts. Screens in $evidence"
