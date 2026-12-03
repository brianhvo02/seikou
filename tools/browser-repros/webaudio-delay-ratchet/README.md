# Web Audio output delay grows after a stall and is never reported (Safari)

A page for reproducing one WebKit behaviour, with a recorder that measures it. Nothing here is part of the player.

## What happens

When an `AudioContext`'s rendering thread is held up once (here an `AudioWorkletProcessor` blocks in `process()`;
a paused or busy page process does the same), everything that page plays afterwards leaves the speakers later by
the length of the stall. The delay is the longest stall so far. It lasts until the tab is closed.
`AudioContext.outputLatency` and `getOutputTimestamp()` keep reporting what they did before, so a page that
schedules sound against a picture has no way to see it.

Measured on Safari 26.6.2, macOS 26.6.2, built-in output at 48 kHz, on 2026-12-03. Each tick was scheduled from
`getOutputTimestamp()` to leave the output on a multiple of 500 ms of the wall clock; "late" is how far after
that instant the tick appeared in a recording of Safari's output.

| After | Tick late by | `outputLatency` |
| --- | --- | --- |
| start | 32 ms | 15.63 ms |
| a 300 ms stall | 330 ms | 15.63 ms |
| a second 300 ms stall | 330 ms | 15.63 ms |
| a 700 ms stall | 730 ms | 15.63 ms |
| a 100 ms stall | 730 ms | 15.63 ms |
| a 1200 ms stall | 1229 ms | 15.63 ms |
| `suspend()` then `resume()` | unchanged | 15.63 ms |
| closing every context and making new ones | unchanged | 15.63 ms |
| reloading the page | unchanged | 15.63 ms |
| the page opened in a new window | 32 ms | 15.63 ms |

A context made after the stall is exactly as late as the one that was stalled (0 ms between the left and right
ticks), so the delay is not kept by the context.

## Upstream

WebKit bug [293296](https://bugs.webkit.org/show_bug.cgi?id=293296), "Underruns in WebContent Process audio thread
lead to extra latency" (opened 2025-05-20, reopened; a fix landed as 295323@main and the bug was reopened as blocked
by bug 294045), describes this. As of 2026-12-03 nothing from this page has been added to it.

## By ear

Serve this folder (`python3 -m http.server 4301 --bind 127.0.0.1`), open
`http://127.0.0.1:4301/webaudio-delay-ratchet/` in Safari and follow the steps on the page: after a stall the tick
is heard well after the square lights.

## Recording it

`tap.swift` records what WebKit's GPU process sends to the output through a CoreAudio process tap (macOS 14.2 or
later; the terminal needs the "System Audio Recording" permission), and prints the wall-clock time of its first
sample.

```sh
swiftc -O tap.swift -o tap
./tap 30 out.f32        # while the page plays; press the stall buttons meanwhile
```

`out.f32` is interleaved 32-bit float stereo. The left channel is context A and the right is context B. A tick's
lateness is `(firstSampleEpoch + its time in the file) mod 0.5 s`; the longer ticks sit on multiples of 2 s, which
tells a 730 ms delay from a 230 ms one.
