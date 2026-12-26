#!/bin/sh
# Copy the license files of every crate linked into a Rust binary. Run in the build container.
set -eu
manifest=$1
dest=$2
shift 2
mkdir -p "$dest"
cargo tree --manifest-path "$manifest" --locked "$@" -e normal --prefix none --format '{p}' |
  sed -n 's/^\([A-Za-z0-9_-]*\) v\([^ ]*\)$/\1-\2/p' | sort -u |
  while read -r crate; do
    case "$crate" in private-square-*) continue ;; esac
    found=''
    for dir in "${CARGO_HOME:-$HOME/.cargo}"/registry/src/*/"$crate"; do
      for license in "$dir"/LICENSE* "$dir"/LICENCE* "$dir"/COPYING* "$dir"/NOTICE*; do
        if [ -f "$license" ]; then cp "$license" "$dest/$crate-${license##*/}"; found=1; fi
      done
    done
    if [ -z "$found" ]; then echo "No license file found for $crate" >&2; exit 1; fi
  done
