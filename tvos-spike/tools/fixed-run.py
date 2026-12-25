# SPDX-License-Identifier: LGPL-3.0-or-later
# TV_DISC=<library check id> [TV_DEVICE=<name>] python3 -I fixed-run.py <log> [key ...]
# Launches the app on the Apple TV, opens the disc by its folders' names (read from the library check's private map,
# never printed) and presses a fixed key sequence three seconds apart, so two builds meet the same pages.
# TV_ARGS: more launch arguments (--java-thread). A launch that lands behind the home screen is made again.
import os, subprocess, sys
log = sys.argv[1]
keys = sys.argv[2:] or 'right ok down down down down right ok right right'.split()
path = ''
for l in open(os.path.expanduser('~/.cache/bluray-web/bdj-library/map.tsv'), encoding='utf8'):
    f = l.rstrip('\n').split('\t')
    if f[0] == os.environ.get('TV_DISC', ''): path = '/'.join(f[3].split('/')[3:])
args = ['xcrun', 'devicectl', 'device', 'process', 'launch', '--device', os.environ.get('TV_DEVICE', 'Apple TV'), '--console', '--terminate-existing', 'dev.seikou.spike.bench', '--ui-after', '6', 'openpath ' + path]
args += os.environ.get('TV_ARGS', '').split()
t = 45
for k in keys: args += ['--key-after', str(t), k]; t += 3
import time
for attempt in range(3):
    out = open(log, 'wb'); p = subprocess.Popen(args, stdout=out, stderr=subprocess.STDOUT)
    time.sleep(5)
    if b'left the screen' not in open(log, 'rb').read():
        time.sleep(t + 3 - 5); p.terminate(); break
    p.terminate(); p.wait(); time.sleep(3)

