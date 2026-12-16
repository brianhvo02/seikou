# NAS

A NAS server (see [Self-hosting](self-hosting.md)) holds your discs and serves them to the player. You pair a device with it once. After that you browse a library, play, and pick up where you stopped, from any paired device.

This page is for people who use a NAS. Someone else usually runs it and gives you a code or link.

## Pair a device

You need a pairing code or an invite link from the NAS owner.

- **Code:** on the first screen, type the code (it looks like `XXXX-XXXX-XXXX`), give the device a name, and choose **Pair**. A code lasts 10 minutes. If it says "That code didn't work. Codes last 10 minutes; ask for a new one.", ask for another.
- **Link or QR:** open the link, or scan the QR code with your phone's camera. The player opens with the code already filled in. Choose **Pair** to finish. If the link names a server or pairing service other than the player's own, the player first asks you to confirm it ("This link pairs with: … Only continue if you trust them."). An invite lasts 3 days.
- If your browser asks about **local network access**, allow it. Pairing waits until you answer. If the NAS is reached over Tailscale at home, being on the tailnet gives the direct route. Without it the player falls back to WebRTC.

When paired, the first screen shows who you are paired as, with **Open from NAS** and **Forget this NAS**. While you browse the NAS, that line moves to the foot of the page, and **Open disc folder** stays in the bar at the top, beside **Help**. A device can be paired with one NAS at a time: pairing again replaces it.

"Use another rendezvous" under the code field is for a NAS that runs its own pairing service. Most people never need it.

## The library

**Open from NAS** shows the **Library**:

- A search box (English, romaji or Japanese titles).
- **Audio**, **Subtitles** and **Country** filters under the search box, on the front page and the Series and Movies shelves (see Filters below).
- **Series**, **Movies** and **Music** shelves, with a letter index to jump along a long list.
- **Continue watching** and **Recently added** on the front page, above every series and movie from A to Z. Click either heading to fold that row away; the device remembers it.
- **Browse by folder instead** at the bottom, for discs the NAS has not filed under a title.

**Filters.** **Audio** keeps the titles with a release that has a soundtrack in that language, **Subtitles** those with a release that has subtitles in it, and **Country** those with a release from that country. A release's languages include those of its bonus discs. Each list shows how many titles each choice would leave; choose **Any** to drop one filter. Filters set together must all be true of one release: Japanese audio and English subtitles finds a title only when one of its releases has both, not a Japanese release beside an English-subtitled one. The filters sit just under the search box and scroll with the list. While a filter is set, Continue watching and Recently added are hidden, the shelf counts follow the filters, and **Clear filters** shows everything again; the Music shelf is never filtered. A title opened from a filtered list shows the release that matches first, on the title, its seasons and its extras alike, with a line saying so ("Showing editions from the US") and **Show all** to see the title as you normally do; matching releases are marked **Matches** on the edition switch. A related title that doesn't match opens as usual, and an address whose filters a title doesn't match says "No edition of this title matches these filters." A filter never changes your own choice of release; choosing a release yourself drops the filters from that title. Filters stay in the address, so Back, a reload or a bookmark keeps them. A Blu-ray's languages are those of its main title, not of its menus or extras. The filters need the NAS updated to this version; with an older NAS they don't appear.

The NAS files each disc under a title by itself. A series has seasons, each with an **Episodes** tab and a **Discs** tab, plus **Extras**. A watched mark shows how far you are in each episode. Where a disc keeps its episodes in one long playlist (a play-all), each episode starts at its own place in it and playback runs on into the next; those episodes share one saved place, so starting a later one directly forgets where you were in an earlier one.

**Seasons with parts.** AniList lists each broadcast run as its own entry, so a season split in two ("Ember Blade Season 3" and "Ember Blade Season 3 Part 2") would count as two seasons and push every later season's number up by one. The NAS shows such a split as one season with parts: **Season 3 · Part 1** and **Season 3 · Part 2**, each part keeping its own row, discs and episodes (episodes are numbered from 1 within each part), and later seasons keep the numbers people know. It groups two entries only when two things agree: a community list of AniList to TMDB seasons puts both in the same TMDB season, and one entry's name carries a part marker such as "Part 2" or "2nd cour". When they disagree, or the list has nothing on the entries, they stay separate seasons, as they were before. A series whose AniList chain the NAS can't follow in full (an entry missing in the middle, a branching chain, or a series not yet settled), or one where you filed a disc under a season number no AniList entry has, isn't grouped at all and keeps its seasons numbered by their place in the chain.

If a grouping is wrong, an owner can fix it. On a series screen, the menu on a season row offers **Part of Season N** (the season of the entry just before it in AniList's chain) or **Its own season**, and the choice is kept. On the first season, and on every row of a series that isn't grouped, the menu has no part choices, since one there would change nothing, and such series aren't listed in **Season parts** either; a row whose season follows exactly one earlier season of the title in AniList's chain still has a menu, with **Split off as its own title** (see Spin-offs below). **NAS settings** has a **Season parts** section listing the links that need a look (the signals disagree, or a name says "Part 2" and the list has no data), with the same two buttons; links you have decided move to a **Decided** list where you can change them again. When you file a disc under an AniList title in **Unsorted**, the season field becomes a list of the chain's seasons by their labels, with the parts named. The numbers the NAS stores in your choices are positions in the AniList chain, not season labels, so changing a grouping or a refreshed list relabels seasons and never moves a disc, a subtitle or a place.

**Spin-offs.** AniList sometimes links two different shows as prequel and sequel, and then one show would be filed as seasons of the other. The NAS splits such a link by itself when it is confident: the two entries' names are unrelated, and either TMDB lists them as different shows or the prequel started airing after its sequel. A sequel with a subtitle ("Ember Blade: Ashes") shares a name prefix and is never split. The split-off part becomes its own title with its seasons counted from 1, and the two titles list each other under **Related**. If some evidence points to a spin-off but not enough, the NAS leaves the show as it was and lists the link for an owner. **NAS settings** has a **Spin-offs** list beside **Season parts**: each row shows the two titles and why the NAS noticed the link, with **Spin-off** and **Same show** buttons; links you have decided move to a **Decided** list where you can change them again. On a split-off title, an owner sees a line "Split from …" with **Same show** to undo it, and the menu on a season row of a series offers **Split off as its own title**. Splitting changes only what is shown: the numbers the NAS stores for filed discs, subtitles, saved places and encoded episodes don't change, so undoing a split moves nothing. Fansub tracks and the Encodes library follow the split, so an encoded spin-off is its own show.

**Joined shows.** Sometimes a film or a special sits between two seasons in AniList, and then the later season would show as a separate title that starts again at Season 1. The NAS joins the two into one title when it is confident: the names are related, TMDB lists both as the same show, and the earlier one aired first. The later season then continues the numbering ("Season 2"), and the film or special appears under **Related** (it has no disc of its own, so it doesn't open). The later title's old link still opens the joined title. If some evidence points to the same show but not enough, the NAS leaves the two apart and lists the link for an owner. **NAS settings** has a **Joined shows** list beside **Spin-offs**: each row shows the two titles and why the NAS noticed the link, with **Same show** and **Separate shows** buttons; links you have decided move to a **Decided** list where you can change them again. On a joined title, an owner sees "Joined with …" with **Separate shows** to undo it. The menu on a season row offers **Not the same show as the season before** for the first join of a title; **NAS settings** covers the rest. Joining changes only what is shown: the numbers the NAS stores for filed discs, subtitles, saved places and encoded episodes don't change, so undoing a join moves nothing.

**Joining two titles yourself.** When AniList relates two series in no way the NAS can follow (no film or special between them), an owner can still make them one title: on a series title, **Join with another title…** finds another series in the library, asks which of the two comes first, and joins them. The second one's seasons are numbered on from the first's, as with any joined show. It works between AniList series; a film, a TMDB title or a title of your own can't be joined, and a title that already follows another can't follow a second one. **Separate shows** on the joined title undoes it, and **NAS settings → Joined shows → Decided** lists it as **Joined by you**. As with every join, nothing is moved or re-filed.

**Shows that start after Season 1.** When AniList starts a later title of a show on its own, and TMDB counts that title as Season 2 (or later) of the show, the title is numbered the way the show is: its seasons read **Season 2 · Part 1**, **Season 2 · Part 2**, **Season 3**, and so on. This happens only when nothing marks it as a separate show: it has no **Joined shows** link to the earlier title, or the link is waiting for you to decide (the names are related and nothing known says otherwise). It doesn't happen when you chose **Separate shows** for its link, or when the link isn't one the NAS would ask you about: the names are unrelated or can't be compared, TMDB lists the two as different shows, or the earlier one aired after the later one. It also doesn't happen while a spin-off is split from the title. The numbers stored for your discs don't change.

**A disc in more than one place.** A disc is filed under one title. Some discs belong in more than one: two films on one disc (a double feature), or a volume that holds the last episode of one season and the first episodes of the next. An owner can list such a disc in up to eight places: open any of its seasons or films, and on the disc choose **Where this disc is listed…**. The place it is filed in now comes first. **Add a place** finds another title, in the library or on AniList and TMDB; for a series, pick the season. For each season, say which of the disc's episodes it holds, counted in order on the disc: for that volume, **Episodes 1 to 1** in the first season and **Episodes 2 to 3** in the next. Each season then lists the disc with only those episodes, so both seasons count their episodes right. A disc that ends a season is listed last in that season, and one that starts a season is listed first. When a season's episodes run past what the NAS finds on the disc for that season, the panel says so. A film opens the whole disc from its menu; to have a film's page play one playlist straight away, pick that playlist by its length. **Save places** needs two places or more; **One place only** undoes it. Nothing is moved on the NAS. Save also keeps the place the disc is filed in now as your choice for it, so a later match can't move it. The encoder app sees the disc only in the place it is filed in.

**Re-filed discs.** A disc you filed under "Season 2" of the later title, or under a part of a season that has since been split in two, may now belong in a different season. When the NAS is sure where it belongs, it shows the disc there and marks it **Re-filed** with the reason (owners see the mark). Your saved choice is never rewritten: the choice stays as you made it, and only where the disc is shown changes. **NAS settings** lists these under **Re-filed discs**. Each automatic one has **Keep as filed**, which puts the disc back where you filed it and keeps it there. Where the NAS can see the disc may belong elsewhere but isn't sure, it lists a suggestion instead and moves nothing. A suggestion with one clear place has **Move it**, which files the disc there as a new choice of yours, and **Keep as filed**; one without a clear place has only **Keep as filed**, and names the season it means where it can ("Suggested: Season 2"). Filing that disc again clears **Keep as filed**.

The list of AniList to TMDB seasons is [Fribb's anime-lists](https://github.com/Fribb/anime-lists), which states no licence (see [Credits](credits.md)). The NAS downloads it at start when it has no copy or the copy is over a week old, then weekly, and keeps the last copy if a download fails. The `ANIME_LISTS_URL` setting names another address; empty turns it off, and then only your own **Part of Season N** choices group seasons. See [Self-hosting](self-hosting.md).

**Editions.** The same season often comes from more than one release: a US box and a Japanese one, or a first pressing and a remaster. Two copies of a disc with the same number would be confusing in one list, so the NAS keeps each release as an **edition** and shows one at a time.

How editions form. A release is a set: the folder a run of discs sits in (a box folder, or a folder holding "Volume 1" and "Volume 2"). A second edition starts when a set has a disc whose number is already taken by a disc of another set, or covers episodes another set already covers. Two sets numbered differently (one by disc, "Disc 1–2", the other by volume, "Vol.1–6") are numbered each on its own when each holds two discs or more and neither sits in the other's folder; a lone disc beside them, or a set folder inside another, keeps one numbering for the whole season, and discs numbered two ways there go to **Unsorted** with no disc number. Bonus and extras discs never start an edition: a disc with "Bonus", "Extras", "Special" or "特典" in its folder name, or with no playlist of 15 minutes or more, stays with the release it sits beside. A film's second release with its own feature disc is its own edition, while a "Special Features" folder joins its film.

Which one you see. A season with two or more editions shows an **edition switch** above its discs and episodes. Each entry reads like "Japan · 6 discs" with the languages the edition holds below it ("English dub, English subs", or "Japanese only"). The NAS shows the preferred edition first: the owner's pick, else Japan for a title from AniList and the US for any other, else the first edition it saw (a title opened from a filtered list shows a matching edition first instead, see Filters). Picking another entry shows its discs and episodes, and the choice is yours alone: it is kept for you, per title, on every device you use, and doesn't change what anyone else sees. Saved places, Up next and stored subtitles stay with the disc they belong to, so watching one edition never moves your place in another. An owner who uploads a subtitle to an episode uploads it to the edition on screen.

Every disc row shows its episode range ("Disc 2 · Episodes 7–12") where the NAS knows the episodes. A release sold as volumes reads like the box ("Vol.2 · Disc 1 · Episodes 7–12", or "Vol.3" for a volume of one disc) when the disc's folder name says its volume, or when the owner filed it with one. When you file a disc in **Unsorted**, **Volume** and **Disc** are separate boxes, filled in from the folder name when it names a volume: type them as printed on the box, and the NAS works out the order of the season's discs. "Apply to the other discs in this folder" then files each with the volume and disc its own name gives. If a disc in the middle of a set is missing, the episode ranges of the discs after it can be off until it arrives.

Owner tools. On a title with two or more editions, the **Editions** section of the title screen lets an owner **Rename** an edition and set its **region**, **Merge** it into another (when the NAS split a release that is really one), **Move** a disc from the edition on screen to another (or **Back to automatic**, which gives the disc back to the NAS's own sort), **Make preferred** (the edition everyone sees first), and **Automatic preferred**, which gives the choice of preferred edition back to the NAS's rule. The section lists the discs of the edition on screen; to move discs of another edition, open the season (for a series) and pick that edition on its switch first. A tool that files discs for you can name the edition too.

**DVDs.** The NAS lists DVDs (`VIDEO_TS` folders and DVD `.iso` images with a UDF file system, as nearly all are; an ISO 9660-only image isn't listed) beside Blu-rays and files them under titles the same way; a DVD shows a **DVD** label in the folder browser, on the screen before playing and on its disc row in a title's seasons and extras. A bonus DVD that can't be filed by itself, sitting in a box's folder beside that box's Blu-ray discs, is filed under the Blu-rays' title as an extra; elsewhere it goes to **Unsorted** for the owner to file. DVDs play as they do from your own drive (see [Playing discs](playing-discs.md)), and resume, Continue watching and stored subtitles work for them too.

**HD DVDs.** The NAS lists HD DVDs (`HVDVD_TS` folders with their `ADV_OBJ` folder beside them, and HD DVD `.iso` images) beside Blu-rays and DVDs and files them under titles by their folder names and title lengths, as it files a Blu-ray; an HD DVD shows an **HD DVD** label in the folder browser, on the screen before playing and on its disc row. A standard content HD DVD (one with no playlist in `ADV_OBJ`) isn't listed, because the player doesn't open those yet. HD DVDs play as they do from your own drive (see [Playing discs](playing-discs.md)), with resume and Continue watching. A NAS lists HD DVDs only to a player new enough to open them: on an older build of the site they don't appear at all, so update the site (or use the beta site) if a disc you expect is missing.

**Video CDs.** The NAS lists Video CD and Super Video CD images: a `.cue` file with the `.bin` files it names beside it. An image alone in its folder is listed as that folder, the way a disc folder is; where one folder holds several images, each is listed inside it under its cue sheet's name. Each shows a **Video CD** or **Super VCD** label, and is filed under a title by its folder name, as a Blu-ray is. Cue sheets of other things (a music rip, an image of another kind of disc) are passed over. An image is listed once all of its files have been still for an hour, like any disc. Video CDs play as they do from your own drive (see [Playing discs](playing-discs.md)): the disc's tracks are listed, and the list comes with the disc, so nothing of the image is read until you pick a track. Like HD DVDs, they are listed only to a player new enough to open them.

HDR discs carry a badge: **DV** (Dolby Vision), **HDR10+** or **HDR10**, as the disc itself records it. A title shows the best of its discs, so a film you have on UHD and on Blu-ray shows the UHD's badge, and each disc in its list shows its own. The folder browser and the screen before playing show the same badges beside **UHD** and **ISO**. On the same line a title shows **3D** when one of its discs is a 3D Blu-ray and **DVD** when one is a DVD, and each disc in its list shows its own (**HD DVD**, **VCD** and **SVCD** too). A 3D disc plays as its 2D picture.

Each disc in a season lists its languages: a speaker marks a language it has audio in, a caption box one it has subtitles in, and after four the rest are counted. On the library grid a title shows every language of its discs as short codes, filled for audio and outlined for subtitles (point at one for its name); the list view spells them out. These come from the disc's main title (on a DVD or HD DVD, its longest), and a NAS on an older version sends none.

If the owner has not opened the library to everyone, you see the folders only. Owners also see an **Unsorted** shelf (discs the NAS could not file) and a settings button.

When a drive isn't there at a scan (unplugged, or not mounted yet), the NAS keeps listing the discs it had, so a drive that is briefly away doesn't empty the library. If a drive is gone for good, an owner opens **NAS settings**, finds it under **Drives** marked "Not found at the last scan", and picks **Forget its discs**. If the drive comes back later, the next scan lists its discs again.

## Encodes

The **Encodes** tab, beside **Discs** on the NAS screens, lists episodes encoded with the Seikou encoder: one MKV file per episode, with AV1 video, Opus audio, ASS and PGS subtitles, and named chapters. Episodes are grouped by show. An anime tagged with AniList is grouped by AniList: a show's seasons, then its films and other entries. A series tagged with TMDB shows its seasons in order, a TMDB film is a show of its own, and one of your own titles shows its seasons, or its episodes as one row. TMDB titles are named from TMDB when the NAS has a TMDB key, your own titles by the names you gave them; otherwise a show takes the name the encoder wrote into its files. **Continue watching** and **Up next** on this tab work as they do for discs, and places on encodes are kept apart from places on discs.

### Setting it up (owner)

Set `ENCODES_MOUNT` in the NAS's `.env` to a folder on the host and redeploy (see [Self-hosting](self-hosting.md)). Without it the tab shows "No encodes yet" and a link here. Episodes reach the folder in two ways:

- **Uploaded from the encoder.** Pair the Seikou encoder with the NAS as an owner device: make an owner pairing code in the admin screen and type it on the encoder's **Settings**, under **Your NAS**, with the NAS's address (`https://…/bluray/api/`), or paste the pairing link. The encoder then lists the NAS's discs in its library beside its own, marked NAS, and fetches only what it works on. On its **Episodes** page, choose each episode's AniList entry and number; then, when you queue the encode, choose **The NAS (Encodes library)** as where the episodes go. Each episode is uploaded as soon as it is encoded and removed from the encoder's computer once the NAS has filed it. The upload goes over HTTPS (not over the WebRTC route) and can resume after a break, and the NAS checks the file's size and hash before filing it in its title's folder, as `<AniList id>/<episode>.mkv` for an anime. Uploading the same episode again (a re-encode) replaces the old file once the new one is complete.
- **Placed by hand.** Copy MKVs the encoder wrote into the folder. The NAS reads their tags when it starts, looks at the folder again every 10 minutes, so files you copy in appear without a restart, and keeps an index.

The NAS reads each file's tags: its title, the episode number, the episode title, and the disc and playlist it was encoded from. A file names its title by an AniList id, or by a TMDB series with a season number, a TMDB film, or one of your own titles (with a season number if you like); a name the encoder wrote in the file is used when the NAS has no other. A file whose tags name no title or no episode number (a TMDB series without a season names none) is listed under **Not filed**, for owners only. Uploads are refused while the folder is missing (a drive that isn't mounted, say).

Reading the folder never moves or deletes anything. An owner's **Delete** on an episode removes that episode's file from the folder. If another copy of the same episode is still in the folder, that copy is listed next.

### Watching

Choosing an episode opens a short pre-flight with **Play**, or **Resume at m:ss** and **Start from beginning** if you stopped part-way. In the player:

- **Top Menu** and **Pop-up** open the disc's own menus on a Blu-ray with HDMV menus, though the episode was opened without them (see [Playing discs](playing-discs.md)). If you choose something there, the disc decides what follows the episode instead of **Up next**.
- **Chapters** in the control bar lists the episode's chapters by name and jumps to one.
- **Skip opening** shows during a chapter named Opening and jumps to the next chapter. **Skip ending** does the same during an Ending that has more after it.
- **Next episode** shows during an Ending that nothing follows, or during a Preview after the Ending, and at the end of the episode. It opens the next episode of the show (the next number in the same season or entry, then the next season; never after a film), keeping your audio and subtitle choices by language. There is none after the show's last episode.
- **Next episode countdown** in the player's **Settings** menu starts the next episode by itself after 10 seconds. The bar drains as it counts, and **Cancel** stops it. The setting is yours and follows you to your other devices.
- **Subtitles** offers the episode's own tracks, subtitles stored on the NAS for the disc and playlist the episode came from (see below), **Search Anime Tosho…**, and your own files.

### Devices that can't play AV1

Encodes use AV1 video, decoded by the browser. Current Chrome, Edge and Firefox decode it. Safari decodes it only on devices with AV1 hardware: iPhone 15 Pro, Macs with an M3 chip, and later. On a device without it the player says so and opens nothing; the NAS doesn't convert encodes for such devices.

## Playing

Choosing a disc opens a pre-flight screen. It measures your connection and shows:

- **Resume at m:ss** and **Start from beginning**, if you stopped part-way (see [Playing discs](playing-discs.md)).
- A **Quality** list, when the NAS can re-encode (below).
- **Play**, or, when your connection is slower than the disc needs, what to do about it.

### Slow connections

The player compares your connection with what the disc needs:

- Fast enough: **Play** starts at once.
- A short wait: it buffers silently, then plays.
- A longer wait: it says "About N minutes before it can play straight through" and offers **Wait** or **Play now with pauses**.
- If the device cannot hold enough ahead, it says so and offers only **Play now with pauses**.

While waiting you see "Buffering… N%". You can switch to **Play now with pauses** at any time.

### Quality levels

If the NAS has a graphics card for it, it can re-encode a disc to a lower quality as you watch. The Quality list can offer **Original**, **1080p**, **1080p HEVC**, **1080p HDR**, **1080p SDR** and **Phone** (720p), each with a note such as "plays now", "about N minutes" or "plays with pauses". A level your browser cannot play is greyed out with the reason. Phones and small screens start on **Phone**.

During playback the **Quality** menu switches level at the same place. A badge reads `<level> · re-encoded on the NAS`. If the NAS is busy re-encoding for others, the player says "The NAS is busy re-encoding for others. This will play at original quality." or "The NAS is busy. Try again in a few minutes."

The audio track menu on a re-encoded level reopens the level with that track. When the disc itself changes the audio track (from its menu, for example), the level reopens with that track too. The track picked before playback is kept unless the disc chooses another.

DVDs are offered at **Original** only: their MPEG-2 video is small enough to play from the NAS as it is. HD DVDs are offered at **Original** only too, for now: the NAS doesn't re-encode them, so one needs a connection as fast as the disc. Video CDs and Super Video CDs are offered at **Original** only: a whole disc is smaller than a few minutes of a Blu-ray. Discs with MPEG-2 or VC-1 video can play at **Original** too, decoded by the player itself. The player measures how fast the device decodes these formats once, a few seconds after the NAS library first shows on a paired device with no disc open, and keeps the answer on the device for 30 days. If a pre-flight needs the answer before then, it measures there (this can take up to about 20 seconds; the pre-flight says it is checking the device, and Play waits for it). A device fast enough starts at Original. A slower one starts on a re-encoded level, with Original still in the list to pick by hand. If the player's decoder fails or can't keep up during playback, it switches to a re-encoded level by itself, at the same place.

## Continue watching and Up next

Places are saved per person on the NAS, so each paired person has their own. **Continue watching** at the top of the library shows each unfinished disc and an **Up next** card for the episode after the last one you finished. Episodes show how far you are. A card, like opening the disc or episode itself, offers **Resume at m:ss** or **Start from beginning**, as described in [Playing discs](playing-discs.md).

## Music

The **Music** shelf lists artists. An artist has releases, and a release opens like any other disc. A release with several discs opens its title page, listing them, first. The letter index works here too.

## Subtitles stored on the NAS

The owner can upload `.srt` and `.ass` files, with their fonts, to the NAS and attach them to an episode or to one chapter of a playlist. In the player's **Subtitles** menu, a **From the NAS** group lists the ones for what you are playing, with their language. Pick one and it loads like a file you added yourself. A stored subtitle you used comes back when you resume a disc.

An encoded episode offers the stored subtitles of the disc and playlist it was encoded from: one attached to its episode, moved to the episode's start, and one attached to the chapter the episode starts at. Others are not offered. A stored subtitle or Anime Tosho pick you used on an encode comes back when you resume it, and **Next episode** and **Up next** pick the same language (or the same release's track) for the next episode. The Anime Tosho search doesn't offer **Also get the other episodes** on an encoded episode yet (see [Search Anime Tosho](playing-discs.md#search-anime-tosho)).

Owners upload from a season or movie screen. A file must be an `.srt`, `.ass` or `.ssa` up to 5 MB.

**From release MKVs.** Pick one or more `.mkv` files in the same upload (for example from the NAS's network share) and the form lists each file with the episode guessed from its name (change it if it is wrong) and its text subtitle tracks, the English and other wanted-language ASS ones ticked. The browser reads only the subtitle tracks and fonts, not the video, and shows progress; a file with no text tracks says so. Press **Upload** and each ticked track is stored as its own subtitle, named from the release group in the file's name and the track's name, with its fonts (a font a season's files share is stored once; fonts the NAS can't use, such as WOFF2, or past 50 MB an upload are left out, and the episode's mark says **no fonts**). The NAS keeps the track as released and lines it up with the disc's audio, as it does a fansub, one title at a time, so viewers don't see it until that is done. If it can't be lined up it shows at the release's own timing, and the episode's panel says so. **Line up again** and **Use original timing** work on it as on a fansub. SRT tracks are stored at the release's own timing. Picture subtitles (PGS) aren't taken. **NAS settings** lists every stored subtitle under **Subtitle uploads**, with the ones no longer attached to anything (their disc is gone) first, and each can be deleted there.

## Fansubs

The NAS can find fansub subtitles for your discs, as ranked by SeaDex (seadex.moe) and extracted by Anime Tosho (animetosho.net), line them up with your own disc's audio and attach them to the episodes for everyone paired. Owners only start it; viewers just pick the result in the **Subtitles** menu, in the **From the NAS** group.

- On a season or movie screen an owner presses **Find fansubs** (**Find fansubs again** once it has run). The NAS works through the title's seasons, fetches the chosen release's subtitle tracks and fonts, and lines each episode up. It runs one title at a time.
- Each episode row shows a mark for what was found: **lined up** (with the shift it took, such as **lined up · +1.2 s**, when there was one), **split at m:ss · check** (the timing changes partway through, worth a look), **no fonts** (the release carried none, so the text shows in a default font), **couldn't line up · set by hand**, **lined up on another disc** (the episode now plays from a different disc than the one the track was lined up on), or **not found**. The row itself plays. The **Fansubs for episode N** button beside it opens a panel with the episode's tracks: **Line up again**, **Use original timing** (the track as released, with no alignment) and a timing offset.
- An episode that has a subtitle uploaded from a release MKV is left alone: **Find fansubs** and the nightly pass attach, replace and delete nothing there, and the episode's mark shows it as attached. Delete the upload to let Find fansubs have the episode.
- Running again keeps your edits. Tracks you deleted stay deleted unless you answer yes to **Bring back the tracks you deleted?**.
- A nightly pass does the same for titles with none yet. It only runs at night: it starts if the scan ends at 18:00 or later, or before `FANSUB_WINDOW_END` (08:00 by default), and stops at that time. It pauses while a disc is being read or a quality level is encoding. A title where nothing was found is tried again after 30 days; one that hit a service error, the next night.
- **Fansub languages** on the admin screen sets which subtitle languages are kept. English is always included.

Anime Tosho skips most torrents over 25 GB and never mirrors private trackers, so a title can come back with nothing.

Fansubs and **Search Anime Tosho…** work on Blu-ray discs only for now; a DVD's, an HD DVD's or a Video CD's episodes get none.

## Playing from outside the home

The player first tries the NAS's HTTPS address. If that fails within 2 seconds it connects over WebRTC, which needs nothing installed and works from another network (mobile data too).

If a direct connection fails altogether, the owner can turn on a Cloudflare relay in **NAS settings**, under **Relay**. While you watch over it, a "Relayed" badge shows. It is off until the owner enables it, it stops at the free monthly allowance unless the owner allows paid use, and an owner sees that month's usage there.

## Links

A link to a title or an episode opens it on a paired device. A link the device cannot open says why: "This link is for a NAS this device isn't paired with. Ask its owner to send you an invite.", or that the NAS does not have it, or that the owner has not opened the library to this device (you can still browse by folder).

## If something goes wrong

See [Troubleshooting](troubleshooting.md): a device that is no longer paired, a lost connection, a busy NAS.
