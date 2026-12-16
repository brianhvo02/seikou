/*
 * Original code for Seikou: a sandbox probe for the BD-J verifier's design, written from the Java SE API alone.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

package bdjweb.probe;

import java.lang.reflect.Field;

import javax.tv.xlet.Xlet;
import javax.tv.xlet.XletContext;

/*
 * A probe, not a test disc: whether disc code, under the player's sandbox, may switch off the access check of a private
 * field of the class library with setAccessible(true). The private field is java.lang.String's "value": a class every
 * player has, in a package no sandbox restricts. It prints three lines and does nothing else:
 *   "setAccessible on a public field: allowed" or "...: denied <exception class>", setAccessible on its own, on a
 *     public field of the same class that any code may look up;
 *   "getDeclaredField: allowed" or "...: denied <exception class>", the private field's lookup;
 *   "setAccessible: allowed" or "setAccessible: denied <exception class>", the private field's access check switched
 *     off (denied with the lookup's exception when the lookup was refused).
 *
 * Compiled with -source 1.3 -target 1.3 (class version 47, as on real discs).
 */
public class AccessProbeXlet implements Xlet {
    public void initXlet(XletContext ctx) {
    }

    public void startXlet() {
        // setAccessible on its own, through a public field any code may look up
        try {
            String.class.getField("CASE_INSENSITIVE_ORDER").setAccessible(true);
            System.out.println("setAccessible on a public field: allowed");
        } catch (Throwable t) {
            System.out.println("setAccessible on a public field: denied " + t.getClass().getName());
        }
        Field f;
        try {
            f = String.class.getDeclaredField("value");
            System.out.println("getDeclaredField: allowed");
        } catch (Throwable t) {
            // the sandbox may refuse the lookup itself; setAccessible is then never reached
            System.out.println("getDeclaredField: denied " + t.getClass().getName());
            System.out.println("setAccessible: denied " + t.getClass().getName());
            return;
        }
        try {
            f.setAccessible(true);
            System.out.println("setAccessible: allowed");
        } catch (Throwable t) {
            System.out.println("setAccessible: denied " + t.getClass().getName());
        }
    }

    public void pauseXlet() {
    }

    public void destroyXlet(boolean unconditional) {
    }
}
