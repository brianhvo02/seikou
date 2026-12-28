// SPDX-License-Identifier: LGPL-3.0-or-later
// What Swift cannot catch: the exceptions of Objective-C, which AVAudioEngine raises for a graph it does not take.
#import <Foundation/Foundation.h>

/** Runs `block`: nil, or the name and reason of the exception it raised. */
NSString * _Nullable SeikouCatch(void (NS_NOESCAPE ^ _Nonnull block)(void));
