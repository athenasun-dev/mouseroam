#!/bin/bash
# SPDX-License-Identifier: MPL-2.0
set -eu

arguments=()
for argument; do
  # Rust's LLVM-MinGW target uses the compatibility name for the Universal CRT.
  if [ "$argument" = '-lmsvcrt' ]; then
    argument='-lucrtbase'
  fi
  arguments+=("$argument")
done
exec "${ZIG_BIN:-zig}" cc -target x86_64-windows-gnu "${arguments[@]}"
