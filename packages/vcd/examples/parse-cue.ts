// SPDX-License-Identifier: LGPL-3.0-or-later
// Parse the cue sheet of a Video CD image and list its tracks.
import { VcdMissingFileError, VcdParseError, parseCue } from '@seikou/vcd';

const CUE = `FILE "Lantern Road (Track 1).bin" BINARY
  TRACK 01 MODE2/2352
    INDEX 01 00:00:00
FILE "Lantern Road (Track 2).bin" BINARY
  TRACK 02 MODE2/2352
    INDEX 00 00:00:00
    INDEX 01 00:02:00
`;

export default async function example(): Promise<void> {
  // #region parse
  const cue = parseCue(new TextEncoder().encode(CUE));
  for (const track of cue.tracks) {
    console.log(`track ${track.number}: ${track.mode} in "${track.file}", starting at sector ${track.index1} of the file`);
  }
  // #endregion parse

  // #region error
  try {
    parseCue(new TextEncoder().encode('not a cue sheet'));
  } catch (error) {
    if (error instanceof VcdParseError) console.log(error.message);
  }
  // #endregion error

  // #region missing
  const missing = new VcdMissingFileError(cue.tracks[1].file);
  console.log(missing.file, '-', missing.message);
  // #endregion missing
}
