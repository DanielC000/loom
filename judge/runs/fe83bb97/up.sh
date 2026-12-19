#!/bin/bash
# Local side. usage: up.sh <40-hex sha>   -> a fresh git archive of that commit on judgebox under ~/loom-judge/fe83bb97/src
# also: up.sh --box <args...>  runs box.sh on judgebox with those args
run=$(cd "$(dirname "$0")" && pwd)
ssh_box() { ssh -o LogLevel=ERROR -o UserKnownHostsFile="$run/known_hosts" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=accept-new -o BatchMode=yes -- judgebox "$@"; }
if [ "$1" = "--box" ]; then
  shift
  args=$(printf '%q ' "$@")
  ssh_box "bash -s -- $args" < "$run/box.sh"
  exit $?
fi
sha=$1
git archive --format=tar "$sha" | ssh_box 'rm -rf ~/loom-judge/fe83bb97/src && mkdir -p ~/loom-judge/fe83bb97/src ~/loom-judge/fe83bb97/tmp && tar -x -C ~/loom-judge/fe83bb97/src && echo uploaded'
echo "source sha: $sha"
