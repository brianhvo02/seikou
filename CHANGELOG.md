# Changelog

What changes in Seikō from one version to the next. The newest version is on top.

There are two channels. **Stable** is <https://bluray.pages.dev> and the server image `ghcr.io/brianhvo02/bluray-server:latest`; it changes only when a version is released. **Beta** is <https://beta.bluray.pages.dev> and the image tag `beta`; it gets every change first, listed under **Unreleased** until the next version. The beta site is a separate site to your browser, so it is paired with your NAS on its own, and keeps its own settings. To run your own server on either channel, see [Run your own server](docs/self-hosting.md).

## Unreleased

### Added

- **Apple TV, lossless sound.** TrueHD and DTS-HD tracks are decoded whole in the Apple TV app, by decoders built into it; the core plays where the full track can't be decoded.
- **Apple TV, surround sound.** On a receiver or soundbar that takes 5.1 or 7.1, the Apple TV app plays a disc's surround track with each channel from its own loudspeaker. Switching the sound system on while a disc plays takes effect at the next disc opened.
- **Playback controls in the Apple TV app:** while a disc plays, the remote skips ten seconds with Left and Right, scans while either is held, and scrubs with a swipe. A bar shows the time and the chapter, and a panel lists chapters, sound, subtitles and quality. Select now shows the bar, where it opened a disc's pop-up menu before; hold Select to open that menu. Back asks before it stops.
- **Apple TV, interlaced video:** the Apple TV app now deinterlaces interlaced discs (1080i, 480i and 576i in H.264) at Original quality, as the site does: live footage is shown at 60 or 50 pictures a second, and film carried in an interlaced stream at its own 24, with the television asked for that rate. Moving edges no longer show combs.
- **Apple TV, the picture behind a disc's menu:** the Apple TV app now shows the still picture a disc's Java menu puts behind itself, and shows the film in the part of the screen such a menu gives it. A menu that stood on black, or had the film playing over all of it, now has its picture behind it and the film in its window. (A menu that shows only a part of the film's picture gets the whole picture in the window for now.)

### Fixed

- **Dull Java menus on Ultra HD discs:** an Ultra HD disc with HDR video stores the colours of a Java menu in the HDR format too, and Seikō showed them as they were stored: grey, dark and washed out. They now have their colours, as subtitles and other menus already did.
- **Apple TV, dull subtitles and menus on Ultra HD discs:** in the Apple TV app, the subtitles and menus of an Ultra HD disc with HDR video came out grey and washed out, Java menus most of all. The app now reads their colours as the disc means them.
- **White lines beside HDR video, again:** in Chrome, thin white lines could still flash at the left and right edges of HDR video on some discs. The player now trims a sliver off the picture's edges there, which removes them.

## 1.5.0 — 2026-12-26

### Added

- **3D Blu-rays in 3D:** **Video output → 3D** shows a 3D Blu-ray's two views **Side by side** or **Top and bottom**, for a 3D television or projector, or as an **Anaglyph** for red and cyan glasses, which needs no 3D display. It is off until you choose one, and a 3D disc plays in 2D as before. Both views are decoded in the browser, so it needs the disc at Original quality and a fast enough device; where it can't keep up, or the second view can't be read, the film plays in 2D and says why. A disc's subtitles sit at the depth the disc gives them; menus sit at the depth of the screen. Interlaced 3D, 3D menus and headsets are not supported yet.
- **Super Audio CD:** a Super Audio CD image (an `.iso`, decrypted) now opens: pick it with **Open disc image**, drop it on the page, or open it from the NAS. Seikō lists the album under the disc's own title and plays its tracks one into the next, with the disc's track names as chapters. Where the disc has both a stereo and a 5.1 mix, you choose between them in the **Audio** menu; seeking and resuming where you stopped work as on any disc. There is no picture, so a visualizer follows the music: **Beam** (a line of light with a filament lifting at each pitch that sounds) or **Score** (the notes as streaks scrolling by), or **Off**, under **Display → Visualizer** (for an album the **Video output** button is called **Display**, and holds the Visualizer, **Night mode** and **Sound**). The NAS lists these images with an **SACD** label and files them on the Music shelf. The NAS and the site both need updating. On a phone the stereo mix starts, and where a disc's 5.1 mix is compressed (DST) and it also has a stereo mix, only Stereo is offered.
- **Slow motion on HDR discs:** the **Slow** button and `/` now work on HDR discs too, where slow motion was not available.
- **An Apple TV app, a first version you build yourself:** it pairs with your NAS, shows the library as the site does, and plays Blu-rays with their menus, resuming where you or another device stopped. It is not in the App Store and there is nothing to download: you build it from the source with Xcode on a Mac and install it on your own Apple TV. It has no seeking or sound and subtitle menus yet. [What it does, and how to build it](https://github.com/brianhvo02/seikou/tree/main/tvos).
- **For developers:** `PlayerSnapshot` in `@seikou/engine` has `programWaiting`: a disc's program is holding a still or counting down a timer and will go on by itself, so nothing playing then doesn't mean the disc is over.

### Changed

- **Disc images in `Disc 1` and `Disc 2` folders:** images of a release's discs that sit in folders named for their place in the set, under one release folder, are now filed as one release (this applies to Blu-ray and DVD images under Music too), where they were filed under the folder names. Super Audio CD images lying side by side in one folder are filed as one release when each is named only for its place in the set (`CD1.iso`, `CD2.iso`), and as a release each otherwise. Once the NAS is updated, its next library scan matches every disc again. A music release whose discs are grouped differently now gets a new place in the library, so an old link or bookmark to it no longer opens; your own choices for each disc are kept, and where two discs you had given different release names now make one release, the first disc's name is used.

### Fixed

- **Menu pictures that never appeared:** a disc menu whose buttons switch its pictures on by their own commands, such as a chapter menu with a picture for each chapter, now shows them. Before, the picture's place stayed empty.
- **A disc that seemed to load for ever:** when a disc's own program tried to play something with no video in it and then had nothing more to do, the player stayed on its loading state. The disc's list of titles now opens.
- **Smoother playback from a NAS:** the player could drop the part of the film it was about to read to make room for what came after, and fetch it again. It now keeps it, so less is downloaded twice.
- **Java menus (BD-J), speeds:** a menu's own fast forward, fast reverse and slow motion buttons now work, played the way Seikō's do, and the disc is told when you use Seikō's.

## 1.4.0 — 2026-12-24

### Added

- **The NAS lines up two releases of a season:** when a season has two Blu-ray editions and one has a language the other lacks (a Japanese release and a US one with a dub), the NAS now works out overnight, by comparing the pictures, how each episode of one sits against the same episode of the other. Owners see how far it has got under the season's editions: "Other-release tracks: 9 lined up, 2 waiting". This is the groundwork only: playing the other release's dub and subtitles comes in a later version. `LINEUPS=off` turns it off.
- **Owners can pick the Anime Tosho release for a season themselves:** **＋ Subtitles** on a season or movie screen now has **Search Anime Tosho…**. Open a release, say which episode each file goes to (or skip it), tick the tracks, choose between lining them up with the disc and the release's own timing, and the NAS fetches them in the background for everyone paired. Find fansubs and the nightly pass then leave those episodes alone. Needs a NAS on this version.
- **Choose how an Anime Tosho subtitle is timed:** after you pick a track in the player's **Search Anime Tosho…**, it asks whether to line it up with the disc or use the release's own timing, moved by the seconds you type. A track on its own timing shows as soon as it is fetched, and **Also get the other episodes** follows the same answer. Needs a NAS on this version; with an older one the track is lined up as before.
- **The player says what is playing**, at the top beside Back while the controls show: the series with the episode's number and name under it (following the time through a disc that plays its episodes in one go), a film's name, or the disc's own name for a disc opened from a folder, an image or a link.
- **The NAS library says how many discs it holds**, beside its heading, each disc counted once however many titles list it. The owner's NAS settings give the same total under **Drives**.
- **Filter the library by language and country:** **Audio**, **Subtitles** and **Country** pickers under the search box narrow the NAS library to titles with a release that fits, each choice showing how many titles it leaves. Filters set together must fit one release. A title opened from a filtered list shows the matching release first, without changing the one you picked for yourself, and the filters stay in the address for Back, reloads and bookmarks. Needs the NAS updated.
- **A BD-J disc whose Java code breaks Java's safety rules is stopped from running that code, and the player says so.**

### Changed

- **The name is written Seikō:** the page title, the installed app's name, the logo, the help pages, the developer site and the encoder now spell it with the long o. An encoder paired from now on is listed as "Seikō encoder on …"; ones already paired keep their names.
- **The library says a filter is on after you scroll.** Once the filters have scrolled away, a small marker at the top of the library says how many are set; choose it to go back to them, or its **×** to clear them.
- **A smaller server image, and much smaller updates.** The self-hosted server image is about 530 MB unpacked (from about 765 MB) and a first download about 200 MB (from about 275 MB). An update that changes only the server now downloads about 1 MB instead of about 190 MB, because ffmpeg's layer stays the same from one version to the next until it is refreshed for Debian's security updates (the update to this version still downloads the whole image once).
- **The DVD label on a title follows its main discs:** a title whose seasons are Blu-rays no longer shows **DVD** because a bonus disc is one. Each disc still shows its own label. Needs the NAS updated.
- **Blu-ray Java menus respond faster and start sooner**, most of all where the browser runs without its JavaScript compiler (Lockdown Mode on iPhone, iPad and Mac).

### Fixed

- Searching for a title in a disc's **Where it is listed** panel no longer fails with "429 (lookup-busy)" on a NAS that also searches TMDB, and shows what AniList and TMDB found even when a title's names don't contain the words typed.
- **Each language named once.** A release whose discs spell a language two ways (French as `fre` on a DVD and `fra` on a Blu-ray) read "French and French dubs" in the edition switch, and Tibetan or Maori showed two chips on a title card; each language now shows once, as the filters list it.
- **A release whose discs sit in two parts of a season** lists the languages of all its discs, keeps the country of the discs that came first in its name and for the preferred release, and is found by the **Country** filter under either part's country. Needs the NAS updated.
- **Each season's own release details.** An edition tag used on two seasons, or a disc filed under two titles, now shows each place's own languages, country and name, where it showed the first place's for both. Needs the NAS updated.
- **A disc's languages are its film's.** Some discs listed only English, or no subtitles, because their languages were read from a long reel of menu or bonus clips; they are now read from the main title. Needs the NAS updated, and shows up as its next scans read each Blu-ray again.
- **An edition's country follows its folder's tag.** A release whose folder is tagged with a country (`[JP]`, `(USA)`, `.JPN.`) is labelled with it; a Japanese disc that carries only English titles was labelled US. Needs the NAS updated. Without a tag, the film's own languages decide where they can: Japanese subtitles on a disc of Japanese and English alone mean Japan, and English with only French or Spanish beside it means the US. An owner's own choice of country still wins.

## 1.3.0 — 2026-12-16

### Added

- **Episode lists for discs that keep their episodes in one play-all.** A season of such discs (most Japanese volumes) now has its Episodes tab: each episode starts at its own place in the playlist, shows its own progress, and can carry subtitles and fansubs. Needs the NAS updated, and shows up after its next scan has read the discs again. Episodes of one disc share one saved place, so jumping ahead to a later episode drops the place in an earlier one.
- **A disc in more than one place:** a disc can be listed in more than one season or film, each with its own episodes: for a volume that holds the end of one season and the start of the next, or a disc with two movies (each optionally on its own playlist). Owners have **Where this disc is listed…** on every disc row. Needs the NAS updated.
- **Audio tracks kept in a separate file on the disc** can be chosen and played; they were listed as unplayable.
- **Movies in the library's list:** the NAS library's front page lists series and movies together from A to Z (movies were only on their own shelf).
- **Fold Continue watching and Recently added:** click either heading in the library to fold that row away or bring it back; the device remembers.
- **The name goes home:** the Seikō name at the top left returns to the first screen from any NAS screen.
- **NAS settings in groups:** People, Library, Titles to check, Away from home and Subtitles, with a list of them to jump between; adding a device and Rescan each have their own panel.
- **Arrow keys and TV remotes on every page:** outside the player, the arrow keys (a remote's D-pad) move between buttons, links and cards, OK or Enter presses one, and the remote's Back key goes back. A small ‹ › pair beside the name at the top steps back and forward through the pages you visited.
- **Subtitles for every episode of a long title:** on a NAS disc whose title plays several episodes in one go, one Anime Tosho pick now loads a track for each episode, each lined up with its own episode and placed at its start; stored subtitles attached to the title's chapters load together the same way. The set comes back on a resume. The Anime Tosho part needs the NAS server on this version.
- **Join two titles yourself:** on a series title, an owner's **Join with another title…** makes it one title with another AniList series of the library, in the order you choose, for shows AniList doesn't link. **Separate shows** undoes it. Needs the NAS server on this version.
- **A typed subtitle delay:** in the Subtitles menu, click a subtitle file's timing shift to type it, in seconds (`-1.25`) or milliseconds (`350ms`), instead of stepping 100 ms at a time.
- **A Back button in the player:** a ‹ button at the top left, shown with the controls, closes what is playing and returns to the screen you opened it from. It hides while a disc menu is on screen.
- **3D and DVD labels in the NAS library:** a title with a 3D Blu-ray or a DVD among its discs shows a short `3D` or `DVD` label beside its HDR label, and each copy of a disc shows its own. The labels sit side by side on one line, each only as wide as its text (they used to stretch across the card). A NAS reads each Blu-ray once more to learn whether it is 3D, so the `3D` label appears over its next scans.
- **More discs file themselves.** A new disc on the NAS is now filed without asking in five more cases: a name that fits one anime and otherwise only live-action works, in a library that is mostly anime; a folder that says `Season 2` beside the first season's name; a volume's folder holding one disc, whatever the disc is called; a folder of discs whose names end in 1, 2, 3; and a DVD in a folder of its own inside a Blu-ray set, which goes to that title's extras. Discs you filed yourself stay where you put them.

### Fixed

- **A season's discs no longer split into two editions over one repeated episode.** Where a disc ends on an episode and the next disc opens with it again (its extended cut, say), the NAS showed the first of the two as a separate one-disc edition, so the season looked like it was missing a disc.
- **A song or chapter picked from a pop-up menu no longer sends some discs back to the beginning.** A menu button that jumps to a chapter now ends there, as on a player; before, the commands after the jump ran too, and on some concert discs they restarted the title.
- **Movies are marked in the library's combined list** with a small Movie tag, and the top bar on a phone puts the back and forward buttons, theme and help on a row of their own.
- **Subtitles kept in a separate file on the disc** follow that file's own timing and the right file for each part of a playlist, as a player reads them.
- **Playlists that mix kinds of video** (a film item and an interlaced or standard-definition one, say) play each part with its own decoder and deinterlacing; before, the first part's settings were used throughout.
- **Arrow keys and remotes no longer get stuck:** the theme switch, a quality list, a column of drop-downs and the season tabs each held the arrow keys so a remote could not leave them, and an arrow pressed while reading jumped to the top of the page. Arrows now move over every control (OK or Enter picks), go only to what is on screen, and Back closes an open dialog.
- **Joining a title that is already joined:** a title joined by hand to one that was already two shows could land between them; it now follows the whole title. Needs the NAS server updated.
- **Back and Forward after a link within a help page** kept the wrong state; they count it now.
- **A season released on the web shows as a series:** a title AniList files as a web release (ONA) with several full-length episodes was shown as a film, apart from its later seasons. It is now a series, with its seasons together. Needs the NAS server updated.
- **Unsorted is in order:** the owner's Unsorted list goes by folder and disc name (Disc 2 before Disc 10), whichever drive a disc is on, so one show's discs sit together.
- Encoder: ticking **Replace them on the NAS** at the very moment the file names arrived could leave it unticked.

## 1.2.1 — 2026-12-11

### Fixed

- NAS Unsorted: **Apply to the other discs** now takes the number at the end of each disc's folder name (`SHOW_2`, `SHOW2_4`) as its volume or disc, for the discs named like the one you filed, and reads a volume from a disc's own title (`… 第2巻`); such discs were left unfiled.
- NAS library: a season folder that carries the season's own years after the season (`Show Name S02 1988-1989 1080p…`) no longer leaves discs in Unsorted with no title found; those years were read as the show's.
- NAS: the server keeps answering while it matches the whole library again after an update (it could stop for a minute, so pages failed to connect), and that matching takes about a fifth of the time.
- NAS Unsorted: filing a disc as a volume with **Apply to the other discs** now numbers the others by their place in the folder when their names carry no volume (`SHOW_1`, `SHOW_2`…), where it left them all unfiled.
- NAS library: release folders named with dots, a year and a season (`Show.Name.1997.S06.1080p…`), disc folders named `Show.Name.S06D03.COMPLETE…`, and `COMPLETE` and `MULTi` releases of films are now filed under their title, season and disc. The year used to be read as part of the name, and `S06D03` wasn't read at all, so these went to **Unsorted**.
- NAS library: a disc packed one folder down (a `BDMV` folder holding its own `BDMV` and `CERTIFICATE` folders, as some downloads come) is listed and filed under the name of the folder above it. Before, the NAS passed it over.

## 1.2.0 — 2026-12-10

### Added

- **Languages in the NAS library:** each copy of a disc lists its audio and subtitle languages, and every title shows the languages of its discs: as short codes on the grid (filled for audio, outlined for subtitles) and spelled out in the list view.
- **Subtitle downloads with progress in the encoder's subtitle helper:** The encoder's subtitle helper downloads a release episode by episode, shows its progress, and lets you line up an episode as soon as its subtitles arrive.
- **A season's subtitles from one Anime Tosho pick:** After picking an Anime Tosho track, the Subtitles menu can get the same track for the season's other episodes, with progress.
- **The next episode fetched ahead in the encoder's subtitle helper:** On a NAS disc, the encoder's subtitle helper fetches the next episode while you line one up.
- **Copy track settings in the encoder's Details:** The encoder's Details can copy one episode's track settings to every episode.
- **A typed nudge in the encoder's subtitle helper:** The encoder's subtitle helper takes a typed nudge, in seconds or milliseconds.
- **Select all tracks in the encoder's subtitle helper:** the Match episodes step has Select all and Deselect all, so the encoder's subtitle helper can tick or untick every episode's tracks at once.
- **Encoder remuxes:** the encoder can make remuxes, the disc's video and audio copied as they are (H.264, and HEVC with its HDR10 and Dolby Vision kept; Dolby TrueHD with Atmos, DTS-HD Master Audio, High Resolution and DTS:X, Dolby Digital and DTS; LPCM as FLAC) with the chosen subtitles, fonts and chapter names, named and laid out as a release folder with its extras.
- **Dual-audio remuxes from the command line:** when a Japanese disc and a US disc of a show are labelled and their episodes titled alike, a remux also takes the US disc's English dub and English subtitles, lined up to the Japanese picture by matching the two discs' frames (logo cards left out), with tracks named after each disc's label and `Dual-Audio` in the release name. An episode whose two versions differ mid-episode is refused, naming the time.
- **A second disc in remuxes:** in the encoder app, labelling a Japanese and a US disc (JPBD, USBD) on their Episodes pages makes a remux carry the US disc's English dub and subtitles too, lined up by matching pictures; the queue dialog says where each episode's English tracks come from, and the job page how they were lined up.
- **Remuxes to the NAS from the command line:** `seikou-encode encode … --remux --nas` sends each episode to the NAS's remux folder as it is finished, deleting it on this computer once the NAS has it; a file already there is replaced only with `--replace`. In the encoder app, a Remux profile can send to the NAS the same way (queue it with "The NAS (remux folder)"; a file the NAS has needs "Replace them on the NAS"), and a failed upload resumes with Retry.
- **Remuxes in the encoder app:** a settings profile can make remuxes; queueing one asks for the release name (remembered for the show) and shows the folder and file names before anything is written, and the Episodes page marks an episode as an extra with its label.
- **Colour keys for Java menus:** the red, green, yellow and blue keys of a remote, as four buttons on the on-screen remote and as `R`, `G`, `Y` and `B` on the keyboard while a Java-menu disc plays (there `G` is green, not the next angle).
- **Fast forward and fast reverse:** the ⏪ and ⏩ buttons (or `<` and `>`) run through a disc at 2 times the speed, and each further press doubles it up to 32 times. Pictures are shown in turn with no sound; Play or Space goes back to normal speed. A disc can forbid it, as on a player.
- **Next and previous frame:** while paused, the ▮▶ and ◀▮ buttons (or `.` and `,`) show the next picture or the one before.
- **Slow motion:** the **Slow** button while paused (or `/` at any time) plays at half speed with no sound, and each further press halves it down to a sixteenth. Play or Space goes back to normal speed. Not available on HDR discs yet.

### Fixed

- **Title screens with a banner:** a long name no longer runs under the banner, and the poster sits on the banner's edge in front of it rather than behind it.
- **Subtitles from single-file releases:** searching Anime Tosho during playback, and the NAS's nightly fansub pass, again find the subtitle tracks of a release that holds one episode file; Anime Tosho now lists those tracks with the release rather than with its file, so such releases said "No subtitle tracks in this release".
- **Java menus (BD-J), picture and sound:** a menu that shows the film in a small window now gets it there, at the size and place it asks for, where Seikō used to play it full screen under the menu. Sounds a menu loads itself are heard, JPEG pictures a menu loads are shown, and a menu that asks to be told when the film reaches a time is told.
- **Java menus (BD-J):** a key now reaches the disc as a press when it goes down and a release when it comes up, as a remote's does; a video a menu stopped starts again where it was when the menu asks; and the disc is told the speed it is really played at.
- **Disc images whose clips are marked as real-time files:** some Blu-ray images mark every file in their stream folder this way, and Seikō read them as not being files at all, so the disc opened with nothing to play. They are read as ordinary files now.
- **Resume and menus on Blu-rays that play everything through a variable:** many discs never name a playlist outright in their program; they load a variable with its number and play that. Seikō could not tell which title such a film belonged to, so a film opened from the library, or resumed from a place saved that way, played with no program behind it and the pop-up menu did nothing. It now reads the number the program loads, so these films play under their title with the pop-up menu working.
- **Top Menu after a resume or a start from the library:** on some discs the menu depends on set-up the disc does when it first starts, and without it the menu ended at once: the film stopped and nothing came up. Worse, the place saved at that moment made every later Resume do the same. Seikō now starts the disc from its beginning when that happens, so you get its menu (after the disc's opening logos), and a place saved in the broken state resumes under the right title again.
- **Blu-ray menus:** when a disc updates a menu that is on screen, the menu stays on its page and on the button you had selected; it used to start over at its first page.

## 1.1.0 — 2026-12-04

### Added

- **HD DVD:** a folder or disc image with `HVDVD_TS` now opens, from your own drive and from the NAS. Seikō lists the disc's titles under the names the disc gives them and plays the one you pick, with its chapters, audio tracks and subtitles (also under the disc's names), seeking and resume. The disc's own menus are not run yet, and the NAS serves HD DVDs at Original quality only; update the NAS as well as the site to see HD DVDs in its library. Decrypted discs only, as with Blu-rays and DVDs.
- **Video CD and Super Video CD:** a disc image (a `.cue` file with its `.bin` files) now opens: pick the files together with **Open disc image** (the button that was **Open .iso**), drop them on the page, or open the folder that holds them. Seikō lists the disc's tracks and plays the one you pick, then the next, with chapters where the disc marks them, a second soundtrack where there is one, seeking and resume. The NAS lists these images too, with a **Video CD** or **Super VCD** label, and serves them at Original quality; it needs the NAS server and the site both updated. A disc's own menus (playback control) are not run yet, and a Super Video CD's chapters and subtitles are not read yet.
- **MPEG audio on DVDs:** a DVD's MP2 sound track now plays; before, it was greyed out in the Audio menu.
- **Show subtitles**, a new disc preference: **Auto** shows a disc's subtitles when they are in your subtitle language and the sound is in another; **As the disc sets** leaves it to the disc. It is in **Disc preferences** with the languages.
- **Night mode:** louder speech and quieter effects for watching at low volume, on every kind of audio track. Turn it on under **Video output → Night mode** (under **Settings** for an episode from the Encodes library); it applies while playing and is kept for the device.
- **Picture-in-picture video:** a Blu-ray's secondary video (a picture commentary or storyboard in a small window) now plays. A **PiP** button appears while the disc has one for the scene (the `I` key does the same), and the disc's own menus can turn it on too. Its sound (the disc's secondary audio) is mixed into the film's with the **2nd audio** button or `O`. Both need Original quality.
- **Camera angles:** a Blu-ray with a multi-angle part now plays the angle you choose. An **Angle** button appears while such a part is on screen (the `G` key does the same), and the disc's own menus can choose the angle too. Where the disc allows it the picture changes without a break; elsewhere there is a brief pause.
- **For developers:** `@seikou/matroska` can list a video track's frame times and key frames without reading the frames (`frameTimes` on an opened file), for tools that step through a video frame by frame.

### Changed

- **Changing subtitles on a Blu-ray** no longer interrupts the picture and sound: picking another subtitle track, or turning subtitles on or off, takes effect at once and the subtitle on screen at that moment shows straight away. Text subtitle tracks and the few subtitle tracks kept in a separate file on the disc still pause briefly.
- **Blu-ray menus keep a player's timing.** A pressed button shows its pressed picture (and plays its animation and click) before it acts, a menu that chooses for you after a while now does, a menu that is meant to go away at a set moment does, and a menu appears at the moment the disc sets, not a little early.
- **Play, Pause and chapter buttons on discs with Java menus:** where such a disc handles these keys itself (its own pause screen, its own chapter list), the buttons now go to the disc's program, as a remote's keys do on a player. Where the disc doesn't take them, the player acts as before.
- **What a disc forbids, on discs with Java menus:** where such a disc blocks pause, seeking, chapter skips or track changes at a given moment (over a warning or a menu, usually), the player now refuses them with "The disc doesn't allow this here." and greys the buttons, as it already did on other Blu-rays. Before, they always worked there.
- **Disc menus while paused:** a Blu-ray's menu buttons don't respond while you have paused, as on a player; the player says so. Press Play first. Top Menu still works.
- **Skipping into a protected part:** where a disc marks a part of a playlist as not to be jumped into, a seek or chapter skip from elsewhere now lands at that part's start, as on a player.
- **Titles a disc closes to you** no longer appear in the player's title list: some discs mark titles (a warning screen, a piece of a menu) that only the disc itself may start, and a Blu-ray player doesn't offer them either.
- **Starting audio and subtitles:** a disc now starts on tracks chosen as a Blu-ray player chooses them. With an audio language set in **Disc preferences**, a surround track in that language wins on a surround system; a track Seikō can't play is never the starting one; and a disc with several parts keeps your subtitles on or off from one part to the next.
- **What discs are told about the player:** a disc can ask the player what it and the screen can do, and choose what to play from the answer. Seikō used to answer yes to everything. It now says what is true: no 3D, HDR10 only on a screen that shows HDR, never Dolby Vision or HDR10+, and stereo sound on a stereo output. A few Ultra HD or 3D discs may show a warning or a different version where they used to start; adding `?capabilities=all` to the address answers as before.
- **Disc menus behind an episode:** an episode opened from the library, a play link or a resume now has the Blu-ray's own menus behind it (on discs with classic HDMV menus). Top Menu and the pop-up menu work and know the audio and subtitles in use, and the menu's own resume returns to the episode. The episode still ends with Up next; once you choose something in the disc's menu, the disc decides what follows.

### Fixed

- **Blu-ray menus:** a menu no longer jumps back to its first button when the disc repeats it, and an arrow key toward a button that isn't there keeps the button you were on.
- **Standard-definition Blu-rays:** menus and subtitles now cover the picture exactly and keep their colours.
- **ASS subtitles, uneven outlines on turned text:** an outline that is wider one way than the other (`\xbord`, `\ybord`) now turns with the text. Before, it stayed wider along the screen's sides however the text was turned. This applies to text that stays still; animated text is drawn the faster way, as before.
- **Saved data on discs with Java menus:** when you close such a disc or leave its menu, its program now gets a moment to finish and save (a bookmark, your settings) before it is stopped, as on a player. Before, it was cut off, and what it saves at that moment was lost.
- **Menus that time out:** a Blu-ray menu that sets a timer (to start the film, or go back to another menu, after a while with no choice made) now does so. Before, the timer never ran and the menu stayed.
- **Still pictures:** while a disc holds a still picture, **Play** or **Next** now moves on, where the disc allows it. Before, a still that had no time limit could only be left through the disc's menu.
- **Resume:** resuming a Blu-ray you were playing through its menus now continues the disc's own program where it was, so what happens when the episode ends, and what its menus remember, is what the disc would have done had you never left. Top Menu also works again after a disc resumes straight into its video.
- **Blu-ray subtitles after a seek:** a subtitle is no longer drawn from a partial update when playback starts in the middle of one (after a seek or a change of subtitle track); it appears from its next complete picture, as on a player. Pixels a disc marks with the reserved transparent colour stay transparent.
- **Blu-ray subtitles across a join:** a subtitle that continues from one part of the disc into the next (at a seamless join, where the disc marks it as continuing) now stays on screen. Before, it was cut off at the join.
- **Menu button animation:** animated buttons in Blu-ray menus now move at the speed the disc asks for. Before, most ran too fast, and buttons a disc marks as not animated cycled through their pictures.
- **Sound after a seek:** a seek could play a brief moment of sound from the place it left before the new place's sound began. It no longer does.
- **HDR video without HDR:** when HDR video plays on the player's canvas (a video shader set is on, Video output is Always the canvas, or the browser's video player failed), the player now converts it to normal brightness and colour itself. Before, it looked dim, or washed out with shaders on. Chrome and Safari now show the same picture.
- **Black picture in Safari on a Mac:** HDR video on an HDR screen showed a black picture in Safari 26 on a Mac, with only subtitles and menus visible, or nothing at all. The picture and the menus show again; subtitles and menus there are drawn at the page's normal white for now.
- **White lines beside HDR video:** in Chrome, thin white lines could flash at the left and right edges of HDR video when the picture didn't fill the window's width. They are gone.
- **Subtitle and menu colours on Ultra HD discs:** an Ultra HD disc with HDR video stores the colours of its subtitles and menus in the HDR format too. Seikō read them as ordinary colours, so white subtitles came out grey and colours were a little off. They are now read as the disc means them, both over HDR video and when the picture is shown without HDR.
- **Damaged disc files:** a Blu-ray whose index, menu program, playlist or clip information file is damaged or missing now opens from the spare copies the disc keeps in its `BACKUP` folder. The NAS's library scan (a disc's HDR badge, playlists and languages) and the encoder read those copies too.
- **20-bit LPCM sound:** a Blu-ray whose uncompressed (LPCM) track is 20-bit now plays it. Before, it played without sound, with a notice.
- **Dolby Digital sound:** the quietest detail of Dolby Digital and Dolby Digital Plus tracks (AC-3 and E-AC-3) is now decoded exactly. Before, a faint hiss was added under very quiet passages and silence; it is now about 17 dB lower.

## 1.0.0 — 2026-12-02

The first numbered version. Everything Seikō does at 1.0.0, by area:

### Added

- **Blu-ray and DVD in the browser:** decrypted discs, as folders or `.iso` images, played on your device with nothing uploaded. Safari, Chrome and Firefox on computers, iPhone, iPad and Android; installable, and it works offline.
- **Video:** H.264, HEVC, MPEG-2 and VC-1, deinterlaced where needed; HDR10, HDR10+ and Dolby Vision shown in HDR on screens that can; mpv video shaders and Anime4K; Picture in Picture and fullscreen.
- **Sound:** LPCM, Dolby Digital and Digital Plus, DTS, and Dolby TrueHD and DTS-HD Master Audio lossless on computers; stereo, 5.1 and 7.1.
- **Menus:** Blu-ray HDMV and BD-J (Java) menus, and DVD menus, with keys, mouse, touch and an on-screen remote.
- **Subtitles:** the disc's own (including forced and text subtitles), your SRT and ASS files with their fonts, subtitle sets for a whole season, and fansubs found for you.
- **Disc preferences:** the audio, subtitle and menu languages, country and region discs start with.
- **Your NAS:** pair devices to a Seikō server and play its discs from anywhere, through a direct WebRTC route when the network allows; people and invites, each with their own places and disc saves.
- **The library:** discs filed by title with art and episode names, season parts, spin-offs, editions and volumes, music, and Continue watching and Up next.
- **Quality levels:** smaller re-encodes made on the NAS's GPU for slow connections and phones.
- **Encodes:** AV1 episodes from the Seikō encoder, uploaded to the NAS and played like discs.
- **Run your own server:** a published Docker image and compose files (see [Run your own server](docs/self-hosting.md)).
- Version numbers. Help shows which version of the site you are on, and NAS settings shows the site's and the NAS's.
- This changelog, under Help.
- A beta channel: <https://beta.bluray.pages.dev> and the server image tag `beta` get changes before everyone else.
- **Start from beginning** on a Continue watching card, beside **Resume**.
