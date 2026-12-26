// SPDX-License-Identifier: LGPL-3.0-or-later
// The BD-J C module compiled into the app (app/Sources/Player/NativeLoop.swift). The app's `__bdjNative` is the Mac
// native host's (tools/bdj-bench/native-host/main.swift), function for function, so the TypeScript that makes the
// NativeModule of it is that host's own: hostModule lays the process's heap on the app's block and offers the plane
// copy over the plane the app maps; sessionPlane gives each BD-J session that plane made new.
import { hostNative, type HostNative } from '../../tools/bdj-bench/native-host/native-module';

export { hostModule, sessionPlane, type HostNative } from '../../tools/bdj-bench/native-host/native-module';

/**
 * The app's C module functions, or the reason there are none (`__bdjNativeStatus`), as when the system refused the
 * app the memory. hostModule refuses C compiled from another layout than this script's, naming both versions.
 */
export function appNative(): HostNative | string {
  return hostNative() ?? `no native module: ${(globalThis as { __bdjNativeStatus?: string }).__bdjNativeStatus ?? 'the app installed none'}`;
}
