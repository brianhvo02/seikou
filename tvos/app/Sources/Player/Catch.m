// SPDX-License-Identifier: LGPL-3.0-or-later
#import "Catch.h"

NSString *SeikouCatch(void (NS_NOESCAPE ^block)(void)) {
    @try {
        block();
        return nil;
    } @catch (NSException *e) {
        return [NSString stringWithFormat:@"%@: %@", e.name, e.reason];
    }
}
