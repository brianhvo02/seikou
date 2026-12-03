# Honest capabilities

Date: 2026-12-03. Status: built; no Ultra HD or 3D disc program has been watched taking a different path yet.

## Why

A disc's program asks the player what it and its display can do, through status registers, and picks playlists,
audio tracks and warnings from the answers. Seikou answered as libbluray does, and libbluray answers yes to
everything: a 3D disc was told the player and the display are 3D, an Ultra HD disc got every UHD and HDR bit (Dolby
Vision and HDR10+ included) whatever the screen, and PSR15 claimed surround for every codec on every device.
libbluray marks those values `TODO`: an application is meant to set them. The audit of Seikou against real players
lists this as A1, A2, A4 and A7 (`docs/real-player-audit.md`).

## What a disc is told now

`packages/engine/src/disc/capabilities.ts` (`applyCapabilities`) replaces `applyDiscProfile` in the player:

| Register | libbluray | Seikou |
| --- | --- | --- |
| PSR15, audio capability | surround for every codec | surround when the output has more than two channels, else stereo only; the DTS-HD extension and MLP not supported where only cores are decoded (phones and tablets) |
| PSR21 to PSR24 and PSR31 on a 3D disc | prefers 3D, a 3D display, every 3D ability, profile 5 | untouched: a 2D player (profile 2), which a 3D disc plays its 2D picture on |
| PSR31 on an Ultra HD disc | profile 6 | the same |
| PSR25, UHD capability | all ones | `0x01`: plays Ultra HD |
| PSR26, UHD display capability | all ones | `0x01` (takes an Ultra HD picture), plus `0x02` (HDR10) while the display reports HDR |
| PSR27, HDR preference | all ones | `0x01`: HDR10 |
| PSR28, SDR conversion preference | 0 | 0 |

The registers follow the facts while a disc is open: the page's `(dynamic-range: high)` (told to the engine before a
disc opens, and on every change), the audio output's channels, the memory profile.

## Sources

The BD-ROM specification is not public and libbluray has no bit definitions for PSR25 to PSR28. The meanings used
are the ones Kodi's Blu-ray input sets (`DVDInputStreamBluray.cpp`, `ApplyUHDCapabilities`, in the fork at
github.com/pannal/xbmc, pull request 65), which its developers arrived at on retail discs: PSR25 `0x01` base, `0x02`
Dolby Vision, `0x04` HLG, `0x20` HDR10+; PSR26 `0x01` a 2160-line display, `0x02` HDR10, `0x04` Dolby Vision, `0x08`
HLG, `0x10` HDR10+; PSR27 `0x01` HDR10, `0x02` Dolby Vision, `0x20` HDR10+. They report a studio's BD-J framework that
tests PSR26's bit 0 and its HDR bits separately and plays a "UHD not available" playlist without them, and another
disc that shows a 4K warning. PSR15's fields are libbluray's `BLURAY_ACAP_*`. That a player's 3D registers describe
its real display comes from Panasonic's patents (audit A1).

## Decisions for the owner to check

- **PSR26's Ultra HD bit is always set**, whatever the screen's size. Seikou scales the picture to the window, as a
  player's output scales it for a 1080p television, and the only public report says discs refuse to play without the
  bit. What a real player reports on a 1080p television is not known.
- **On an SDR screen an Ultra HD disc is told the display has no HDR.** The video still plays (the browser maps it to
  the screen). A disc whose program insists on an HDR display may show its warning or another playlist; the report
  above suggests some do. `?capabilities=all` (below) is the way out, and the troubleshooting page says so.
- **A 3D disc sees a 2D player.** Discs made for both play their 2D picture; a disc that carries only a 3D program
  path may stop at its own "needs a 3D player" screen, where before it started and showed one eye's picture.
- **A stereo output says "stereo only" for every codec**, so a disc's program may pick a stereo track where it has
  one. Seikou's own track choice does not read PSR15 (the audit's D4 is not built).
- **The Ultra HD profile is claimed even where the browser can't decode HEVC**; such a disc fails at its video with
  the usual notice either way.
- **`?capabilities=all`** (not saved, for the page's life) tells discs what libbluray tells them, as before. It is
  `PlayerDeps.capabilities: 'libbluray'`, which the libbluray comparisons also use, so no golden changed.

## Approaches considered

1. **Leave libbluray's values and add per-disc overrides.** Nothing breaks, nothing is honest, and every disc that
   branches wrongly needs finding by hand.
2. **Real answers by default, libbluray's behind a switch (chosen).** What a player does; the switch covers a disc
   that refuses, and keeps the goldens.
3. **Real answers with a saved device setting for each ability** (as players' HDR and 3D output settings). More than
   is known to be needed; the switch can grow into it.

## Tests

`disc/capabilities.test.ts` (each register, a 3D and an Ultra HD index, a display change writes only PSR26),
`player.test.ts` "Player capability registers" (PSR15 follows the memory profile and the output while a disc is
open), `player-controller.test.ts` (the display state is sent before a disc opens).
