// SPDX-License-Identifier: LGPL-3.0-or-later
// Messages between the player's script engine and Java's (Sources/JavaThread.swift), as the Apple TV app sends them
// (tvos/js/mail.ts), over this script's own globals.
import * as mail from '../../tvos/js/mail';

declare const mailSend: mail.MailNatives['mailSend'];
declare const mailTake: mail.MailNatives['mailTake'];

/** Sends `message` to the other engine. */
export const sendMail = (message: unknown): void => mail.sendMail({ mailSend }, message);

/** The messages that have arrived for this engine, oldest first. */
export const takeMail = (): unknown[] => mail.takeMail({ mailTake });
