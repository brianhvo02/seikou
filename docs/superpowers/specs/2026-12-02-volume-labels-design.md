# Volume labels

Status: design, 2026-12-02, approved by the owner in conversation.

## Why

A release sold as volumes with more than one disc each (Vol.1 Disc 1, Vol.1 Disc 2, Vol.2 Disc 1…) shows today as
"Disc 1, Disc 2, Disc 3…", and filing such a disc by hand asks the owner for that running number. The owner doesn't want
to do that arithmetic. They are about to refile the whole library from zero, so the filing form matters most.

## Goals

1. A disc row reads like the box: "Vol.2 · Disc 1 · Episodes 7–12", or "Vol.3 · Episodes 13–18" for a volume with
   one disc; a set numbered only by disc still reads "Disc 2".
2. The filing form (Unsorted and "File differently") takes an optional **Volume** beside **Disc**; with a volume, Disc
   is the disc within that volume. The NAS works out the running number.
3. Nothing stored changes meaning: a choice without a volume is read as today.

## Design

- **Reading a volume from names** (`discVolume` in `packages/titles/src/volume.ts`): the disc's last path segment (an
  `.iso` suffix dropped) parsed with `parseName`; a volume there gives `{ volume, disc }` (disc null when the name has
  none); a disc number there under a parent segment that names only a volume (`Volume 2/Disc 1`) gives the pair; a box
  (`BOX 1/Disc 2`) or anything else gives null.
- **The choice:** `OwnerChoice` `title` gains `volume?: number` (1 to 1000). With it, `disc` is the disc within the
  volume (null: a volume of one disc). `owner.json` validation, the choice route and the client accept it; an older NAS
  refuses a choice that carries it (400), so the NAS is deployed with the app.
- **Running numbers:** in each season (a catalogue target) where at least one filed disc's choice names a volume, the
  discs with a known volume (the choice's, else read from names for a disc the matcher filed) are numbered by their
  (volume, disc) pairs in order, starting at 1; equal pairs share a number (copies, or two editions' discs, which
  editions then tells apart as before). Discs without a known volume keep their numbers. A season with no volume choice
  is numbered as today.
- **Labels:** a slot whose first copy has a known volume (the choice's; for a disc the matcher filed, read from names;
  never for an owner choice without a volume) is labelled `Vol.V · Disc D`, or `Vol.V` without a disc; any other slot as
  today.
- **Apply to the rest of this folder** with a volume: each other disc of the folder takes the volume and disc read
  from its own names (its folder's, else its disc titles', else the number at the end of its folder name when the rest of the name is the filed disc's: the volume, or the disc when the choice has one); one whose names give none is skipped (`no-number`), unless no disc in the folder names a volume or a number and the volume filed is one disc: then the volumes go by place.
- **Form:** Volume and Disc fields, prefilled from the disc's names when they give a volume.

## Accepted cost

A missing disc in the middle (Vol.1 Disc 2 not on the NAS) shifts the running numbers after it by one until it
arrives, so episode ranges guessed for later discs can be off; the labels stay right. Asking for "discs in this volume"
would avoid it at the cost of more typing, which the owner declined.

## Not in scope

Free renaming of discs; volume labels in the Encodes library.
