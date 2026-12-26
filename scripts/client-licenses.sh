#!/bin/sh
set -eu
modules=$1
dest=$2
mkdir -p "$dest"
for pkg in vue @vue/runtime-core @vue/runtime-dom @vue/reactivity @vue/shared bs58 base-x hash-wasm @fontsource-variable/dm-sans @fontsource/dm-serif-text \
  uqr jsqr @scure/bip39 \
  @zxcvbn-ts/dictionary-compression; do
  for license in "$modules/$pkg"/LICENSE*; do
    if [ -f "$license" ]; then cp "$license" "$dest/${pkg##*/}-${license##*/}"; fi
  done
done
# The zxcvbn-ts packages share the MIT license of dictionary-compression; their dictionaries
# come with notices of their own sources.
for pkg in language-common language-en language-de; do
  for notice in NOTICE.md THIRD_PARTY_LICENSES.md; do
    if [ -f "$modules/@zxcvbn-ts/$pkg/$notice" ]; then cp "$modules/@zxcvbn-ts/$pkg/$notice" "$dest/zxcvbn-ts-$pkg-$notice"; fi
  done
done
