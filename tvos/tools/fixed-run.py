# SPDX-License-Identifier: LGPL-3.0-or-later
"""Launches the app on an Apple TV, keeps its console in a file, and prints when each screen came up.

The app must be installed on the television and paired with a NAS. It takes no key presses from its launch arguments, so
this neither opens a disc nor uses its menus: whoever holds the remote does, the same way for two builds to be
compared. A launch that shows no screen (one that lands behind the home screen) is made again, twice at most.
"""
import argparse
import os
import re
import subprocess
import time


def lines_of(path):
    with open(path, encoding='utf8', errors='replace') as log:
        return log.read().splitlines()


def follow(process, path, until, started):
    """Prints each `screen` line as the log gets it, up to the time `until`; whether there was any."""
    seen = 0
    while True:
        screens = [line for line in lines_of(path) if re.fullmatch(r'screen \w+', line)]
        for line in screens[seen:]:
            print(f'{time.monotonic() - started:7.1f} s  {line}', flush=True)
        seen = len(screens)
        if process.poll() is not None or time.monotonic() >= until(seen):
            return seen > 0
        time.sleep(0.2)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('log', help="the file for the app's console")
    parser.add_argument('app_args', nargs='*', metavar='argument', help="the app's launch arguments, after --")
    parser.add_argument('--device', default=os.environ.get('TV_DEVICE', 'Apple TV'), help="the television's name (TV_DEVICE; %(default)s)")
    parser.add_argument('--seconds', type=float, default=120, help='how long the app runs (%(default)s)')
    options = parser.parse_args()
    command = ['xcrun', 'devicectl', 'device', 'process', 'launch', '--device', options.device, '--console', '--terminate-existing', 'dev.seikou.tv', *options.app_args]
    for _ in range(3):
        with open(options.log, 'wb') as out:
            process = subprocess.Popen(command, stdout=out, stderr=subprocess.STDOUT)
        started = time.monotonic()
        shown = False
        try:
            shown = follow(process, options.log, lambda seen: started + (options.seconds if seen else min(20, options.seconds)), started)
        finally:
            process.terminate()
            process.wait()
        if shown:
            return
        time.sleep(3)
    raise SystemExit('the app showed no screen: see the log')


if __name__ == '__main__':
    main()
