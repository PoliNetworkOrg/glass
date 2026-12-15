#!/bin/sh
# Builds two revisions, runs them in the browsers and prints which is faster:
#   sh bench.sh [base-ref] [head-ref]
# The base defaults to origin/main and the head to WORKTREE, the files on disk as they are, committed or not. The
# runner's settings (BROWSERS, SCENES, MODES, ROUNDS, MS...) are read from the environment, as by run.mjs.
set -eu

harness=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo=$(git -C "$harness" rev-parse --show-toplevel)
base=${1:-origin/main}
head=${2:-WORKTREE}
results=${RESULTS:-$harness/results.json}
summary=${SUMMARY:-$(dirname -- "$results")/summary.json}

sh "$harness/build.sh" "$repo" "$base" "$head"
status=0
RESULTS="$results" node "$harness/run.mjs" || status=$?
node "$harness/summarize.mjs" "$results" "$summary" || status=$?
exit "$status"
