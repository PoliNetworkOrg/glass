#!/bin/sh
set -eu

if [ "$#" -ne 3 ]; then
  printf '%s\n' 'Usage: sh build.sh <repository-path> <base-ref> <head-ref|WORKTREE>' >&2
  exit 2
fi

harness=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo=$(git -C "$1" rev-parse --show-toplevel)
# WORKTREE builds the files as they are on disk, committed or not (untracked ones too, unless ignored), so a change can
# be measured before it is committed
resolve_revision() {
  if [ "$1" = WORKTREE ]; then printf '%s\n' WORKTREE; else git -C "$repo" rev-parse --verify "$1^{commit}"; fi
}
base=$(resolve_revision "$2")
head=$(resolve_revision "$3")
build_dir=${BUILD_DIR:-$harness/build}

if [ ! -f "$repo/node_modules/vite/bin/vite.js" ] || [ ! -d "$repo/packages/glass/node_modules" ]; then
  printf '%s\n' 'Run pnpm install --frozen-lockfile in the repository first.' >&2
  exit 1
fi

mkdir -p "$build_dir/base" "$build_dir/head"
build_dir=$(CDPATH= cd -- "$build_dir" && pwd)
build_revision() (
  name=$1
  rev=$2
  source_dir=$(mktemp -d "$build_dir/source-$name.XXXXXX")
  trap 'rm -rf "$source_dir"' EXIT
  dest="$build_dir/$name"
  rm -f "$dest/revision"

  if [ "$rev" = WORKTREE ]; then
    # names end in NUL: one a line, git quotes a name with a quote, a backslash, a tab, a newline or a non-ASCII letter,
    # and the copy left that file out. Files git lists that are deleted on disk are left out
    (cd "$repo" && git ls-files -z -co --exclude-standard |
      xargs -0 sh -c 'for file; do if [ -f "$file" ]; then printf "%s\0" "$file"; fi; done' sh |
      tar --null -cf - -T -) | tar -xf - -C "$source_dir"
    label="$(git -C "$repo" rev-parse HEAD) + working tree"
  else
    git -C "$repo" archive --output="$source_dir/revision.tar" "$rev"
    tar -xf "$source_dir/revision.tar" -C "$source_dir"
    rm "$source_dir/revision.tar"
    label=$rev
  fi
  ln -s "$repo/node_modules" "$source_dir/node_modules"
  ln -s "$repo/packages/glass/node_modules" "$source_dir/packages/glass/node_modules"
  cp "$harness/index.html" "$harness/fixture.jsx" "$source_dir/"
  python3 "$harness/context.py" "$source_dir"
  if [ "${INSTRUMENT_DRAW:-0}" = "1" ]; then
    python3 "$harness/instrument.py" "$source_dir"
  fi

  cd "$source_dir"
  node "$repo/node_modules/vite/bin/vite.js" build --base "/$name/" --outDir "$dest/dist" --emptyOutDir
  printf '%s\n' "$label" > "$dest/revision"
)

build_revision base "$base"
build_revision head "$head"
