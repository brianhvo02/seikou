# Playing discs

## Disc menus

Most discs open to their own menu. Blu-ray has two kinds, and the player runs both:

- **HDMV menus** (the classic kind) are drawn and run by the player. They take keys, mouse clicks and touch.
- **BD-J menus** (Java) run in the player's own Java engine and are drawn over the video. They take keys, mouse and touch too.

Discs with MPEG-2 or VC-1 video (many older discs, concerts and TV shows) play with a picture in every browser: browsers can't decode those formats, so the player decodes them itself. Interlaced ones are deinterlaced like any other (see Deinterlacing below). The decoder is downloaded the first time such a disc plays and kept for offline use after that. On a device that can't run it, such a disc plays without a picture (see [Troubleshooting](troubleshooting.md)).

If the browser cannot run BD-J (it lacks something BD-J needs), the first screen says so, and such a disc opens to a list of its playlists.

A DVD (a `VIDEO_TS` folder or a DVD `.iso`) opens to its menu, which the arrow keys and Enter, a click or a tap work as on a DVD player; **Top Menu** (or M) calls its title menu and **Pop-up** (or P) its menu, and a disc whose menu offers to resume goes back to where the title was. If the menu can't run ("This DVD's menus couldn't run … Choose a title to play."), the list of its titles opens instead; **Titles** in the control bar opens that list any time. The menu comes in your menu language when the disc has it (see Disc preferences). Its MPEG-2 video plays with a picture as above, deinterlaced, and its Dolby Digital, LPCM, DTS and MPEG audio (MP2) sound play in every browser. Only decrypted discs play: the player does not remove a DVD's copy protection (CSS), as it doesn't a Blu-ray's. A disc with several camera angles plays its first.

An HD DVD (a folder with `HVDVD_TS` and `ADV_OBJ`, or an HD DVD `.iso`) opens to a list of its titles, each under the name the disc gives it, the longest first: its menus are programs the player doesn't run yet, and a notice says so until you pick a title. A title plays with its chapters (named, where the disc names them), its audio tracks and its subtitles under the disc's own names for them, and it resumes like any other disc. H.264 video plays in every browser; VC-1 and MPEG-2 video play through the same decoder as on a Blu-ray (above), and interlaced video is shown as it is, not deinterlaced. Dolby Digital and Dolby Digital Plus sound plays. Dolby TrueHD and DTS tracks are read too, but no disc with them has been tried yet. A track in another format (DTS-HD among them) is greyed out in the Audio menu. Picture-in-picture commentary, the disc's extras that run inside its menus, and standard-content HD DVDs (discs with no `ADV_OBJ` playlist, which are rare) don't play. Only decrypted discs play.

A Video CD or Super Video CD (a `.cue` with its `.bin` files, or a folder copied from the disc with `MPEGAV` or `MPEG2` in it) opens to a list of its tracks, **Track 1** on, in disc order. Pick one and it plays; at its end the next track starts, so a film on one disc plays through. A track's entry points are its chapters, and a track resumes like any other disc. The picture (MPEG-1 on a Video CD, MPEG-2 on a Super Video CD) plays through the same decoder as MPEG-2 on a Blu-ray (above), a Video CD's at 4:3, a Super Video CD's deinterlaced; the sound is MPEG audio, and a second soundtrack, where a track has one, is in the Audio menu. A disc with its own menus (playback control, on Video CD 2.0 and Super Video CD) says "This disc's own menus can't be shown here yet, so its tracks are listed instead." A film on two discs is two images: open the second when the first ends. Not read yet: a Super Video CD's chapters and subtitles (the page says so when you open one; no such disc has been tried), still-picture tracks, and a CD-i disc's own program.

**Back** (the ‹ button at the top left, shown with the controls) closes what is playing and returns to where you opened it; your place is saved as usual. It stays out of the way while a disc menu is on screen, so it never covers a menu's own buttons; from a menu, the browser's Back, or **Open another disc** in the **Titles** list, leaves the disc. Beside it is what is playing: the series with the episode under it when you opened it from a title on your NAS, otherwise the disc's name.

A Super Audio CD (an `.iso` image, picked with **Open disc image**, dropped on the page or opened from a NAS) opens to its album, listed under the disc's title. Pick it and the whole album plays, one track into the next with no gap; the disc's track names are its chapters, so **Next chapter** and **Previous chapter** skip tracks, and the seek bar and resume work as on any disc. The caption at the bottom left names the album and the track playing. The disc's sound is converted for your speakers; a disc with both a stereo and a 5.1 mix has them in the **Audio** menu as **Stereo** and **5.1 surround**, and seeking or switching between them keeps your place. A phone starts in stereo, and where a disc's 5.1 mix is compressed (too heavy for a phone to decode in time) and the disc also has a stereo mix, offers only Stereo. Where the two mixes start a track a fraction of a second apart, the chapters follow the mix that plays. Some discs have a few seconds of silence between tracks; they play as part of the album.

There is no picture, so a visualizer follows the music. Choose it under **Display → Visualizer** (the button that is **Video output** for a film; **Night mode** and **Sound** are there too): **Beam** (the default) is one line of light, with a filament lifting out of it at each pitch that sounds (bass at the left, treble at the right), the line thickening and glowing with the volume; **Score** writes what sounds now at a bright line near the right edge and lets it drift left, higher notes higher up, so a melody draws its shape; **Off** leaves a plain background. The choice is kept on the device. When your system asks for reduced motion and you have not chosen, it starts Off. On a slow device the drawing steps down to a simpler picture to keep up, judged against the screen's own refresh rate (so a phone in Low Power Mode, whose screen refreshes 30 times a second, is not taken for a slow one). Fast forward, rewind, slow motion, frame step and Picture in Picture are not there for an album, and neither are Subtitles or Shaders. Only decrypted images play, and the disc's other text (performers, composers) isn't shown.

The control bar has:

- **Top Menu** and **Pop-up**, when the disc has them. They also work on an episode opened straight from a NAS library or a play link, on a Blu-ray with HDMV menus: the disc's menu opens knowing the audio and subtitles in use, and its own resume goes back to the episode. Such an episode ends by itself (with **Up next** on a NAS) until you choose something in the disc's menu; from then on the disc decides what plays next, as when it is played through its menus. The menu starts fresh there, so a disc that marks what you watched earlier shows none of it.
- **Remote**, an on-screen remote with arrows, OK, number keys, Top Menu and Pop-up. It is useful on a phone.
- **Titles** (HDMV and DVD) or **Playlists** (BD-J and others): choose what to play from a list. The main feature is marked.

A disc may block something at a given moment. The player then says "The disc doesn't allow this here." and the button is greyed out. While you have paused, a Blu-ray's menu buttons don't respond: press Play first. When a disc holds a still picture, **Play** or **Next** moves on.

## Audio and subtitles

- **Audio** menu: pick a track. Supported: LPCM, AC-3, E-AC-3, DTS, Dolby TrueHD and DTS-HD. On a computer TrueHD and DTS-HD Master Audio play lossless, and the playing track is marked **lossless**; on a phone or tablet they play through their Dolby Digital or DTS core, marked **core**. A track the player cannot play is greyed out with its codec named. Press `A` to go to the next track.
- **Surround sound:** where the sound device has six or eight channels (a receiver over HDMI, a surround interface), the player plays 5.1 and 7.1 as they are; elsewhere it mixes to stereo. Atmos and DTS:X play as their 7.1 base, since a web page can't pass a stream on to a receiver. If voices go missing on a device that claims more channels than it has speakers, set **Video output → Sound** to **Always stereo** and reload the page.
- **Night mode:** for watching at low volume. **Video output → Night mode** (under **Settings** while an episode from the Encodes library plays) makes speech louder and loud effects quieter, on every kind of audio track, in stereo and surround. It eases in or out within a second or two of the switch and is kept for the device. This is the player's own processing; it doesn't use the night-listening data some Dolby tracks carry.
- **Angle** button: some Blu-rays hold a scene from more than one camera angle, or in more than one version. While such a part plays, an **Angle** button shows the angle and how many there are; click it, or press `G`, for the next one. The disc's own menu may choose the angle too. On most discs the picture changes within a few seconds with no break; on others, and with HDR video, playback pauses briefly as it does for an audio track. DVD angles are not played yet.
- **PiP** button: some Blu-rays carry a second, small video, such as a picture commentary, shown in a window over the film. While the disc has one for the scene, a **PiP** button turns it on and off; so does `I`, and often the disc's own menu. It is only there at Original quality.
- **2nd audio** button: the sound that goes with such a window (or a commentary on its own), which the disc keeps as a secondary audio track. Turning it on mixes it into the film's sound; `O` does the same, and the disc's own menu often turns it on together with the window. The sound pauses for a moment as it changes. It is only there at Original quality.
- **Subtitles** menu: Off, each subtitle track on the disc, and any file you add. Press `S` to cycle. Forced captions show even with subtitles off. Some discs carry text subtitles (drawn by the player in a font stored on the disc) and subtitles kept apart from the main video; both are listed with the other tracks. A DVD's subtitles are listed the same way, and its forced subtitles show with subtitles off too. After a jump forward, a DVD subtitle that started before the jump shows only if it was already read; otherwise the next one is the first to show. When a text subtitle track offers several styles, the menu also has a **Text style** group: As the disc sets it, or a larger, smaller, higher or lower version. Text that reads right to left or top to bottom is shown left to right.

### Disc preferences

**Disc preferences** (on the start screen, and in the player's **Settings** menu) sets what discs start with: audio language, subtitle language, whether subtitles show, menu language, country and region. Each is **Auto** until you choose:

- **Audio** and **subtitles** on Auto leave it to the disc, which usually starts in its original language. Choose a language to have discs start in it where they have it, for example Japanese audio with English subtitles. With a language chosen, a disc starts on the track in it that suits your speakers (a surround track on a surround system) and never on one Seikō can't play.
- **Show subtitles** on Auto turns subtitles on when they are in your subtitle language and the sound is in another, as a player's Auto setting does. **As the disc sets** leaves them off until the disc or you turn them on.
- **Menu language** and **country** on Auto follow your browser's language.
- **Region** (A, B or C) on Auto follows the country. A disc locked to another region may refuse to play or show a region screen; set the region it was made for.

A change applies from the next disc you open; the Audio and Subtitles menus still switch tracks while one plays. Encoded episodes start on a chosen audio or subtitle language too, unless you are resuming one. With a NAS paired, your preferences follow you to every device paired as you.

### Your own subtitle files

Add `.srt`, `.ass` or `.ssa` files from the Subtitles menu (**Load subtitle files…**), or drop them on the player.

You can also pick or drop an `.mkv` file, such as a fansub release. Seikō reads only its text subtitle tracks (ASS, SSA and SRT) and the fonts attached to it, not the video, so a file on a network share is read quickly and nothing is uploaded. The track marked default loads, else the first in your subtitle language (see Disc preferences), else the first track, with the file's fonts, and the Subtitles menu lists the file's other text tracks to switch to. Picture subtitles (PGS) in an MKV aren't loaded. After that it works like any file you added: the timing shift and size apply, and the track comes back when you resume, with the file's fonts that fit in what Seikō keeps on the device (5 MB a font, 50 MB a disc).

- A text file that is not UTF-8 asks you to choose its encoding.
- ASS files use their own fonts if you add them (**Add fonts…**, or drop font files with the subtitles: `.ttf`, `.otf`, `.ttc`, `.woff`; WOFF2 fonts can't be used, so convert them to TTF or OTF first). A font the subtitles name but don't include (Arial or Times New Roman, say) is taken from your device when it has it. Computers, iPhones and iPads have the common ones (Arial, Times New Roman, Trebuchet MS, Verdana, Georgia, Courier New); Android phones and tablets usually don't. The menu lists any font that is still missing.
- Each file has a timing shift, in steps of 100 ms. `[` makes the subtitles earlier and `]` later. Click the shift shown between **−** and **+** to type one instead: seconds (`-1.25`), or milliseconds with `ms` (`350ms`), then Enter.
- **Size** in the menu makes the text smaller or larger (50% to 200%).
- **Remove subtitle files** clears them.

### Subtitles for several episodes

You can load one file per episode and place each at where its episode starts. With several files loaded, each file has a **Start** list: an episode start, a chapter, the current position, or **Not placed**. Pick where each file belongs and the player shows the right one at the right time. Files are placed automatically on play items of five minutes or more.

### Search Anime Tosho

On a disc opened from the NAS, the Subtitles menu has **Search Anime Tosho…**. It starts from the title's name; pick a release, a file and a subtitle track, and the player asks how it should be timed. **Line it up with the disc** has the NAS match the track against the episode's audio. **Use its own timing** skips that and places the track as the release timed it, moved by the seconds you type (negative for earlier), so it shows as soon as it is fetched; use it when you know the release already fits your disc. Either way the NAS fetches the track with its fonts. Picking the same track again with the other answer replaces it. The pick is listed for you alone, though the NAS keeps one copy of a track per episode, so your choice of timing is what anyone else who picks that same track next gets until they choose again. It comes back when you resume, and **Up next** carries it to the next episode when the next episode's file in the same release has a track of the same name. Otherwise Up next falls back as it does for any subtitle from the NAS: a stored subtitle in the same language, else the disc's own.

While the NAS gets a pick, a bar shows its two steps: **Downloading**, then **Lining up**. Once the pick is in, and when the release has a file with a track of the same name for other episodes of the season, **Also get the other 11 episodes** (with the count) asks the NAS to get that track for each of them in the background, the next episodes first. A row in the Subtitles menu then shows **Subtitles for 11 episodes** with a bar and how many are ready (**5 ready · 1 failed**), listing any episode that failed and why. **Stop** ends it; what is ready stays ready. When it has finished, **Dismiss** takes the row away. Up next then starts each episode with its subtitles ready. A season counts as one pick against your hourly allowance, and you can run one at a time. An encoded episode doesn't offer the other episodes yet.

When the title you are playing holds several episodes in one go (a disc that plays six episodes as one title), one pick loads them all. Where the NAS knows which episodes the title holds, it opens the right file and any track you pick loads for every episode. Where it doesn't, the menu says so: pick the file of the episode on screen, and the NAS counts the release's files before and after it. Either way the NAS lines each track up with its own episode, and the player puts each at its episode's start. A notice counts the episodes as they arrive, and says so when some got none (**Subtitles loaded for 5 of 6 episodes**), which happens when the release has no file or no track of that name for an episode. Each file has its own timing shift in the Subtitles menu, and the whole set comes back when you resume. Each episode counts as a pick against your hourly allowance. A title counts as several episodes when it is made of parts of 15 minutes or more.

Stored subtitles work the same way: on such a title, picking one that is attached to a chapter also loads the ones of the same name, language and uploader attached to its other chapters.

## Video shaders (Anime4K)

The **Shaders** menu applies an mpv-style video shader to make the picture sharper. Press `V` to cycle through the sets: Off, then Anime4K Mode A (HQ) and the other High-quality modes, then the Fast ones, then Off again.

- The set you choose is this device's own setting: it stays on for every disc you play here until you change it. A new device starts with shaders off, and resuming a place saved on another device doesn't switch one on.

- Anime4K's twelve modes come with the player (the Fast and High-quality sets). Nothing needs importing. A mode is downloaded the first time you pick it, then kept for offline use.
- You can add your own shader files with **Add shaders…** (a folder), **Add files…**, or an mpv `input.conf`. **Manage…** lists and removes what you added. If a file you added has the same name as a built-in one, yours is used.
- Shaders need WebGL2 in the browser. Without it the menu says "Not available on this device".
- A shader is heavy on the graphics chip. If frames are dropped, the menu shows a warning and suggests a Fast mode.
- Shaders run on the player's own canvas, so HDR video loses its HDR while a set is on (see HDR video below). Turning a set on during HDR video reopens it on the canvas at the same moment, and turning it off brings the HDR back.

## HDR video

HDR10 and HLG discs play through the browser's own video player, which shows HDR on a display that can show it. While HDR video plays on such a display, an **HDR** badge shows over the picture. Other discs play on the player's canvas as before.

- **Video output** in the control bar chooses how video is shown:
  - **Auto (HDR through the browser's video player)**, the default: HDR video goes through the browser's video player, the rest through the canvas. A disc whose video the browser can play only in its video player (HEVC in some browsers) goes there too.
  - **Always the video player**: every disc's video the browser's video player can play goes there.
  - **Always the canvas**: nothing does, and HDR video shows without its HDR.

  A change applies from the next playlist, not the one playing, and stays on this device until you change it again. Encoded episodes don't have it, since they always play on the canvas.
- On the canvas, HDR video is converted to normal (SDR) brightness and colour by the player: ordinary whites stay bright and only the highlights are toned down. There is no setting for it.
- A video shader set that can run here sends the video to the canvas, whatever Video output says. Video the canvas can't play here still goes to the browser's video player, without the shaders.
- Over HDR video on a display that shows HDR, subtitles and disc menus are drawn brighter than the rest of the page, at the brightness HDR video uses for white text, so they don't look grey beside the picture. This needs WebGPU in the browser (it has been seen working in Safari on an iPhone and in Chrome on a Mac); where it's missing, and in Safari 26 on a Mac, they stay at the page's white. How bright they come out depends on the browser and the display, and it hasn't been checked by eye on an HDR display yet.
- An Ultra HD disc with HDR video stores the colours of its subtitles and menus in the HDR format as well. The player reads them that way, over HDR video and when the picture is shown without HDR, so white text is white.
- If the browser's video player can't play a disc's HDR video, the player says "HDR video couldn't play in this browser, so it shows without HDR" and plays the rest of the disc on the canvas.
- A Dolby Vision disc plays its HDR10 picture. HDR10+ discs play as HDR10.
- Firefox doesn't show HDR video; use Chrome or Safari for HDR.

## 3D Blu-rays

A 3D Blu-ray carries a second view of the film beside the ordinary one. Seikou plays such a disc in 2D unless you choose a 3D output: **Video output → 3D** in the control bar.

- **Off** (the default): the disc plays in 2D.
- **Side by side** and **Top and bottom**: the two views in the two halves of the picture, each squeezed to fit. Set a 3D television or projector to the same mode and it shows one to each eye. On an ordinary screen you see two squashed copies.
- **Anaglyph**: the two views overlaid in red and cyan, for red and cyan glasses (red over the left eye). It needs no 3D display, and its colours are poor: it is a way to see the depth, not the best way to watch a film.

Things to know:

- Both views are decoded by the player itself, which takes a fast device. With a 3D output chosen, the player measures the device for a few seconds while no disc is playing (and again after an update to Seikou, and once a month); a device that can't be measured yet is given a try. Where it is too slow, falls behind while playing, or the decoder fails, the film plays in 2D with a notice.
- It needs the disc at **Original** quality: a lower quality level carries one view only, so it plays in 2D.
- Many 3D discs decide between their 2D and 3D film as they start. If the disc was already playing in 2D when you chose a 3D output, start it again.
- In Side by side and Top and bottom a disc's own subtitles sit at the depth the disc gives them; menus, subtitle files and the anaglyph picture are at the depth of the screen. Shaders, deinterlacing and the browser's video player are not used for a 3D film.
- Not supported yet: interlaced 3D (a few concerts and documentaries), a disc's own 3D menus and 3D subtitles, and headsets.

## Deinterlacing

Many older discs, and most live concerts and TV shows, are interlaced (480i, 576i and 1080i): each frame holds two moments, and moving edges show combing if the frames are drawn as they are. The player removes it by itself. Live footage plays at the field rate (59.94 pictures a second for a 29.97 frame disc), so motion stays smooth. Film and anime, which discs often store as 24 pictures a second spread over interlaced frames (3:2 pulldown, hard in the video or soft in its flags), are put back together as 23.976 whole pictures a second. The player decides this by itself, scene by scene.

- **Deinterlacing** in the Video output menu has **Auto** (the default) and **Off**. Off draws the frames as the decoder gives them. A change applies at once, reopening the playlist at the same time, and stays on this device until you change it again.
- It works on the canvas path, and where the browser has WebGL2. Without WebGL2, or if the graphics chip fails during a disc, the frames are drawn as they are. On a computer that draws WebGL in software (no graphics chip, as in many virtual machines), a simpler deinterlacer runs instead: it shows every field as a whole picture, but film isn't recognised, so film discs move with a slight judder. In Firefox on a Mac, H.264 discs are deinterlaced too, with slightly softer colour around moving edges, because Firefox's decoder has already mixed the two fields' colour.
- HDR discs are never affected: UHD discs are progressive.

## Picture in Picture and fullscreen

**Picture in Picture** (the ⧉ button in the control bar, where the browser has it: Safari, Chrome) shows the video in a small window over other apps and pages. **Fullscreen** (⛶, or `F`) fills the screen with the whole player: subtitles, menus and controls.

- Picture in Picture shows the video alone. Subtitle files you added (SRT or ASS) are given to the video as plain captions, without their styling and without signs, and show where the browser draws a video's captions in Picture in Picture (on an iPhone they have been seen only while the window's controls show); the disc's own subtitles and disc menus stay on the page. The player says which the first time. Its play, pause, skip and seek controls drive the player, whose sound stays in step with the picture. When a playlist ends, the disc moves on as it does on the page, also while you are in another tab or app.
- It needs H.264 or HEVC video. MPEG-2 and VC-1 discs, encoded episodes, and a playlist with video shaders on can't use it, and the player says why. The video output setting **Canvas** keeps it off too.
- When the video is drawn on the canvas (most H.264 discs, under Auto), the first tap moves the playlist to the video element at the same place, then opens Picture in Picture. If that takes longer than the browser allows after a tap (about a second in Safari on iPhone), the player asks you to tap Picture in Picture once more. When Picture in Picture closes, the playlist goes back to the canvas at the same place. Meanwhile an interlaced disc (1080i and the like) is shown as the browser decodes it, not deinterlaced by the player; it is deinterlaced again once it is back on the canvas.
- Where a browser can't make the page fullscreen but can show a video fullscreen (Safari on some iPhones), Fullscreen shows the video alone in the system's player, the same way, with the same limits. It waits while a disc menu is shown, and closes when a menu comes up so you can use it.

## Controls

### Keyboard

| Key | Does |
| --- | --- |
| Space | Play or pause |
| Left, Right | Back or forward 10 seconds |
| `>`, `<` | Fast forward or fast reverse; press again to go faster (2, 4, 8, 16, 32 times). Space or the Play button goes back to normal speed |
| `.`, `,` | While paused: the next frame, or the one before |
| `/` | Slow motion at half speed, with no sound; press again for a quarter, an eighth and a sixteenth. Space or the Play button goes back to normal speed |
| Up, Down | Volume up or down |
| `F` | Fullscreen |
| `A` | Next audio track |
| `G` | Next camera angle |
| `I` | Picture-in-picture video on or off |
| `O` | Secondary audio (a picture-in-picture commentary's sound) on or off |
| `S` | Next subtitle choice |
| `V` | Next video shader set |
| `[`, `]` | Subtitle file earlier or later by 100 ms |
| `M` | Top menu |
| `P` | Pop-up menu |

While a disc menu is shown, the arrow keys, Enter and the number keys `0` to `9` go to the menu instead. On a disc with Java menus, `R`, `G`, `Y` and `B` are the remote's red, green, yellow and blue keys (so `G` is not the camera angle there; use the **Angle** button).

### Mouse

Click the picture to play or pause. On a disc menu, click goes to the menu. Move the mouse to show the control bar. Over a disc menu the bar shows only when the pointer is near the bottom edge, so it does not cover the menu.

### Touch

- Tap the picture to show or hide the controls.
- Double-tap the left or right third to go back or forward 10 seconds.
- On a disc menu, a tap on the picture goes to the menu. A tap on the black bands around the picture, a tap that hits no button, or a press held for half a second shows the controls instead.
- If a BD-J menu ignores taps, the player says "This disc's menu doesn't respond to taps here. Use the remote." and opens the on-screen remote.

### Remote and media keys

The on-screen **Remote** has arrows, OK, `0` to `9`, Top Menu and Pop-up. Play, pause and 10-second skips also work from your device's media controls (lock screen, headset keys) where the browser supports them.

## Resume

A disc remembers where you stopped, per playlist (on a DVD or an HD DVD, per title). The next time you open it:

- You are asked **Resume at m:ss** or **Start from beginning**, with the device and time you stopped. On a disc, **Start from beginning** opens it as if for the first time, with its intro and menu, and forgets where you stopped, so the next open doesn't ask again. On an episode, it plays the episode from the start with the audio and subtitles you had.
- A place in the first 30 seconds (or first 5% of a short playlist) asks nothing and plays from the start. So does a place near the end: a finished playlist starts over.
- If the disc is not the same as when you stopped, only **Start from beginning** is offered ("This disc has changed since you stopped.").

The place is saved every 10 seconds while playing and when you pause, seek or close. It includes the audio and subtitle choice and the volume (not the shader set, which belongs to the device). On a Blu-ray played through its menus it also includes where the disc's own program was, so after a resume the disc carries on as it would have: what follows the episode, and what its menus remember, are the same. The pop-up menu comes back closed. A folder you open from your own drive keeps its place on that device. A NAS keeps places per person (see [NAS](nas.md)).

A playlist makes a place when you launched it yourself (an episode or a link), when it is the disc's main title, or when it lasts five minutes or more. Menu loops never do.
