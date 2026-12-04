# Getting started

Seikō opens a decrypted Blu-ray, DVD or HD DVD (a folder or an `.iso` image), a Video CD or Super Video CD (a disc image), and a Super Audio CD (an `.iso` image), in your browser. Nothing is uploaded: the disc is read on your device.

The player's address is now `bluray.pages.dev`; it used to be `bluray-web.pages.dev`, which is gone. What a browser keeps (NAS pairings, recent discs, the places of local discs, imported shaders, disc saves from a local folder) stayed with the old address, so pair again at the new one. Places and disc saves kept on a NAS belong to your person there and come back once this device is paired as you again; ask the NAS owner for a code for your person if you can't make one yourself.

## Browsers

| Browser | Supported |
| --- | --- |
| Safari 26 on macOS, iOS and iPadOS | Yes |
| Chrome and Firefox on desktop (current release and the two before it) | Yes |
| Chrome on Android | Yes |
| Firefox on Android | No |

Other Chromium browsers such as Edge may work but are not tested.

The player needs WebCodecs, AudioWorklet and a few other modern features. A browser without them shows "This browser is missing: …" on the first screen and the Open button stays off.

## Light and dark

The switch at the top of the page, beside **Help**, sets the look: **Auto** follows your device's light or dark setting, **Light** and **Dark** keep one look whatever the device says. On a phone it shows as three icons. The choice is kept on this device only, and a new device starts on Auto. The player itself is always dark, so the page turns dark while a disc is open and back when you close it.

## Open a disc

You need a Blu-ray, DVD or HD DVD disc as a folder or an `.iso` image, already decrypted (the player does not remove copy protection). The folder is the one that contains `BDMV` (a Blu-ray), `VIDEO_TS` (a DVD) or `HVDVD_TS` and `ADV_OBJ` (an HD DVD). The `BDMV` or `VIDEO_TS` folder itself works too; for an HD DVD pick the folder that holds both of its folders. A Video CD or Super Video CD opens from its disc image: a cue sheet (`.cue`) with the `.bin` files it names, picked together or as the folder that holds them. A folder copied from a mounted Video CD (the one with `MPEGAV` in it) opens too. A Super Audio CD opens from its `.iso` image, as ripping programs write it.

1. Open the player and choose **Open disc folder** (or **Open disc image** for an `.iso`, or for a `.cue` with its `.bin` files: select them all), or drag the folder or the image's files onto the page.
2. Pick the whole disc folder, including `BDMV/STREAM` and `BDMV/CLIPINF` on a Blu-ray. If files are missing the player lists them.
3. The disc's own menu appears, as it would on a player. If the disc has no usable menu, you get a list to choose from (see [Playing discs](playing-discs.md)). A DVD shows its menu the same way. An HD DVD always opens to a list of its titles, a Video CD to a list of its tracks, and a Super Audio CD to its album.

Notes:

- Dropping a folder needs a browser that supports it. If a drop is refused with "Drop the disc folder itself (the folder that contains BDMV or VIDEO_TS), or a disc image: one .iso, or a .cue with its .bin files.", drop the folder or one image, not a file inside the folder.
- On iPhone and iPad, Safari copies the whole folder before the player can read it. A full disc from a USB drive can take an hour or more, and the page says "Waiting for the files…" meanwhile.
- An image opens in place: nothing is copied or unpacked. Chrome lists an `.iso` under Recent discs like a folder (a `.cue` with its `.bin` files is listed there only when you open the folder that holds them). On iPhone and iPad, Safari copies the whole image first, as it does a folder.

## Recent discs and resume

Chrome (and other browsers that let sites keep folder permissions) list **Recent discs**, folders and images, on the first screen. A disc you stopped part-way shows "Resume at m:ss". Choosing it offers **Resume** or **Start from beginning**.

Safari and Firefox do not keep folder permissions, so you pick the folder each time. Safari also clears a site's data after 7 days without a visit, which would clear your saved places. Adding the player to your Home Screen or Dock avoids that, and the first screen reminds you.

## Install the app

The player installs as an app (a "progressive web app"):

- Chrome on desktop and Android: use the install option in the browser's menu or address bar.
- Safari on iPhone and iPad: Share, then **Add to Home Screen**. On an iPhone whose Safari can't make a page fullscreen, the Fullscreen button shows the video alone in the system's player instead (see [Picture in Picture and fullscreen](playing-discs.md#picture-in-picture-and-fullscreen)).
- Safari on Mac: File, then **Add to Dock**.

## Getting around with a remote or the arrow keys

The **Seikō** name at the top left goes back to the first screen from any NAS screen.

Every page outside the player works with a TV remote's D-pad or a keyboard's arrow keys: an arrow moves to the nearest button, link or card in that direction, and **OK** or **Enter** presses it. The remote's **Back** key goes back a page. An arrow moves only to something on screen; when the next thing that way is out of view, the page scrolls instead and the next press reaches it. A text box keeps Left and Right for typing until the caret is at an end (Up and Down leave it), and open menus and sliders keep their own arrow keys. A choice in a group (Light or Dark, a quality level) is picked with **OK** or **Enter**, not by moving onto it, and **OK** opens a drop-down list. **Back** closes an open dialog first. In the player the arrows seek and work disc menus, as before (see Playing discs).

Once you have moved between pages, a small **‹ ›** pair beside the name at the top goes back and forward through the pages you visited, for the installed app and TVs, where the browser shows no buttons of its own.

## Offline use

After the first visit the player works with no network: the app is cached, and a disc folder is read from your own drive. When a new version is downloaded, a bar says "A new version is ready." with a **Reload** button. It waits until nothing is playing.

A few things need a network: a NAS, the first use of a built-in video shader, and the first disc with MPEG-2 or VC-1 video (DVDs included), whose decoder is downloaded when it first plays (see [Playing discs](playing-discs.md)). After that, each is kept for offline use.

## Versions and the beta site

The help pages' About section says which version of Seikō this site runs, and [What's changed](../CHANGELOG.md) lists what each version brought. `beta.bluray.pages.dev` gets changes before they are released here. Your browser treats it as a separate site, so it has its own NAS pairings, settings and recent discs: pair it with your NAS again to use it.

## Next

- [Playing discs](playing-discs.md): menus, tracks, subtitles, disc preferences, shaders, HDR video, deinterlacing, controls.
- [NAS](nas.md): play from a server that holds your library.
- [Troubleshooting](troubleshooting.md)
