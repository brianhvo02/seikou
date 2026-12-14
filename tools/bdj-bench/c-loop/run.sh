#!/bin/sh
# SPDX-License-Identifier: LGPL-3.0-or-later
# Builds loop.c natively and to WebAssembly (needs clang and emcc) and times each: native, then WebAssembly in Node,
# in JavaScriptCore's shell, and in that shell with its JIT off.
set -e
cd "$(dirname "$0")"
mkdir -p build
clang -O2 -o build/loop loop.c
emcc -O2 loop.c -o build/loop.wasm --no-entry -s STANDALONE_WASM=1 -s EXPORTED_FUNCTIONS=_setup,_bench -s INITIAL_MEMORY=33554432
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc
echo "native:"; build/loop
echo "WebAssembly, Node:"; node bench.mjs 20000000
echo "WebAssembly, JavaScriptCore:"; "$JSC" -m bench.mjs -- build/loop.wasm 20000000
echo "WebAssembly, JavaScriptCore with no JIT:"; "$JSC" --useJIT=false -m bench.mjs -- build/loop.wasm 2000000
