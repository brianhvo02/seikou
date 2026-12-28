// SPDX-License-Identifier: LGPL-3.0-or-later
// Stands where Emscripten's header does when the app compiles the engine's audio shim
// (packages/engine/wasm/audio/shim.c) natively: there is no module to export the functions from.
#define EMSCRIPTEN_KEEPALIVE
