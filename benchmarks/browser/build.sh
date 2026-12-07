#!/bin/sh
set -eu

if [ "$#" -ne 3 ]; then
  printf '%s\n' 'Usage: sh build.sh <repository-path> <base-ref> <head-ref>' >&2
  exit 2
fi

harness=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo=$(git -C "$1" rev-parse --show-toplevel)
base=$(git -C "$repo" rev-parse --verify "$2^{commit}")
head=$(git -C "$repo" rev-parse --verify "$3^{commit}")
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

  git -C "$repo" archive --output="$source_dir/revision.tar" "$rev"
  tar -xf "$source_dir/revision.tar" -C "$source_dir"
  rm "$source_dir/revision.tar"
  ln -s "$repo/node_modules" "$source_dir/node_modules"
  ln -s "$repo/packages/glass/node_modules" "$source_dir/packages/glass/node_modules"
  cp "$harness/index.html" "$harness/fixture.jsx" "$source_dir/"
  if [ "${INSTRUMENT_DRAW:-0}" = "1" ]; then
    python3 "$harness/instrument.py" "$source_dir"
  fi

  cd "$source_dir"
  node "$repo/node_modules/vite/bin/vite.js" build --base "/$name/" --outDir "$dest/dist" --emptyOutDir
  printf '%s\n' "$rev" > "$dest/revision"
)

build_revision base "$base"
build_revision head "$head"
