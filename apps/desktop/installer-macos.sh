#!/bin/sh
# SPDX-License-Identifier: MPL-2.0
# Build tools only: Python 3 with ds-store 1.3.1 and mac-alias 2.2.2.
# No Finder automation, host login items, or system-wide installer scripts.
set -eu
if [ "$#" -ne 2 ]; then
    echo "Usage: sh installer-macos.sh /path/to/MouseRoam.app /output/MouseRoam.dmg" >&2
    exit 2
fi
source_dir=$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)
exec python3 -B "$source_dir/native/macos/InstallerImage.py" "$1" "$2"
