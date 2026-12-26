// SPDX-License-Identifier: LGPL-3.0-or-later
// The system's C libraries the app calls from Swift.
#include <zlib.h>
// The BD-J C module, compiled into the app (packages/bdj/native/exports.c; Sources/Player/NativeLoop.swift), with the Mac
// native host's counters around its loop (tools/bdj-bench/native-host/host.h, which includes bdj.h).
#include "host.h"
