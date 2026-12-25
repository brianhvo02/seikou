import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactElement } from 'react';
import type { UoOp } from '@seikou/engine/hdmv/uo-mask';
import type { Chapter } from '@seikou/engine/nav/timeline';
import type { PlayerController, PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import { AudioMenu, type LevelAudio } from './AudioMenu';
import { ChapterMenu, EncodeSettingsMenu } from './EncodeMenus';
import type { LevelId } from '@seikou/nas/nas-api';
import type { LevelState } from './nas/level-session';
import { QualityMenu } from './QualityMenu';
import { ShaderMenu } from './ShaderMenu';
import { VideoOutputMenu } from './VideoOutputMenu';
import { deinterlaceSetting, videoOutputSetting } from './video-output';
import { applyStereoOutput, stereoSetting } from './stereo-output';
import { stereoPlayability } from './stereo-speed';
import { audioChannelsSetting } from './audio-channels';
import { nightModeSetting } from './night-mode';
import { visualizerSetting } from './visualizer';
import type { ShaderModel, ShaderModelState } from './shader-model';
import type { MkvListedTrack } from './mkv-pick';
import { SubtitleMenu, type StoredSubtitles, type SubtitleBatch } from './SubtitleMenu';
import type { ToshoSearch } from './ToshoSearch';
import { formatTime } from './format';

/**
 * Runs a transport button's action and, after a mouse or touch click, gives the focus back to the page, so Space
 * plays or pauses and does not press the button again. A click made with the keyboard (`detail` 0) keeps its focus.
 */
function afterPointer(e: MouseEvent<HTMLButtonElement>, action: () => void): void {
  action();
  if (e.detail > 0) e.currentTarget.blur();
}

const MASKED_TOOLTIP = "The disc doesn't allow this here";

interface SeekBarProps {
  readonly durationUs: number;
  readonly timeUs: number;
  readonly chapters: readonly Chapter[];
  /** The disc masks time search here. */
  readonly disabled: boolean;
  onSeek(timeUs: number): void;
}

/** How long a committed seek keeps the thumb at its target if the engine never reports getting there. */
const SEEK_SETTLE_MS = 3000;
/** The engine time counts as having reached a committed target within this distance. */
const SEEK_REACHED_US = 1_000_000;

/**
 * The seek slider over `durationUs` with a tick per chapter. A pointer drag moves the thumb and seeks once on release; a change by keyboard seeks at once (`onSeek`,
 * microseconds). After a seek the thumb holds the target until the engine's time reaches it, so it does not jump back while the
 * seek is in flight. `disabled` is the disc's UO mask forbidding seeks.
 */
function SeekBar({ durationUs, timeUs, chapters, disabled, onSeek }: SeekBarProps): ReactElement {
  // While dragging: the thumb position. After a commit: the target, held until the engine time gets there,
  // so the thumb doesn't jump back to the old time while the seek is in flight.
  const [heldUs, setHeldUs] = useState<number | null>(null);
  const max = Math.max(1, durationUs);
  const pointerDown = useRef(false);
  const dragUs = useRef<number | null>(null);
  const committedUs = useRef<number | null>(null);

  useEffect(() => {
    const target = committedUs.current;
    if (target === null || pointerDown.current) return;
    if (Math.abs(timeUs - target) < SEEK_REACHED_US) {
      committedUs.current = null;
      setHeldUs(null);
      return;
    }
    const timer = window.setTimeout(() => {
      if (committedUs.current !== target || pointerDown.current) return;
      committedUs.current = null;
      setHeldUs(null);
    }, SEEK_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [timeUs, heldUs]);

  const seek = (us: number): void => {
    committedUs.current = us;
    setHeldUs(us);
    onSeek(us);
  };
  const commit = (): void => {
    pointerDown.current = false;
    const us = dragUs.current;
    dragUs.current = null;
    if (us !== null) seek(us);
  };
  const cancel = (): void => {
    if (!pointerDown.current) return;
    pointerDown.current = false;
    dragUs.current = null;
    setHeldUs(committedUs.current);
  };
  return (
    <div className="seek-bar">
      <input
        type="range"
        aria-label="Seek"
        data-testid="seek"
        disabled={disabled}
        title={disabled ? MASKED_TOOLTIP : undefined}
        min={0}
        max={max}
        step={100_000}
        value={Math.min(heldUs ?? timeUs, max)}
        onChange={(e) => {
          const value = Number(e.target.value);
          if (pointerDown.current) {
            dragUs.current = value;
            setHeldUs(value);
          } else if (value !== committedUs.current) {
            // Chrome may fire a trailing `change` after pointerup; it repeats the committed value and is ignored.
            seek(value);
          }
        }}
        onPointerDown={() => {
          pointerDown.current = true;
        }}
        onPointerUp={commit}
        onPointerCancel={cancel}
        onBlur={cancel}
      />
      {durationUs > 0 &&
        chapters.map((c) => <span key={c.index} className="chapter-tick" style={{ left: `${(c.startUs / durationUs) * 100}%` }} />)}
    </div>
  );
}

interface ControlBarProps {
  readonly controller: PlayerController;
  readonly snapshot: PlayerSnapshot;
  readonly shaderModel: ShaderModel;
  readonly shaderState: ShaderModelState;
  readonly visible: boolean;
  onOpenPlaylists(): void;
  /** Absent where the browser has no fullscreen API: the button is not shown. */
  onFullscreen?(): void;
  /** Absent where the browser has no Picture in Picture for a video: the button is not shown. */
  onPictureInPicture?(): void;
  /** Top Menu / Pop-up and the remote send menu keys through the same UO check as the keyboard. */
  onMenuKey(key: 'topMenu' | 'popup'): void;
  readonly remoteOpen: boolean;
  onToggleRemote(): void;
  onMenuOpenChange(open: boolean): void;
  /** Subtitle files or fonts the user picked, as they go to the controller (the player keeps them for a resume). */
  onSubtitleFiles?(files: readonly File[]): void;
  /** Takes a pick of subtitle files in place of `controller.loadSubtitleFiles` (it expands MKVs first, then loads and remembers). */
  onPickSubtitleFiles?(files: readonly File[]): void;
  /** The other text tracks of the MKVs picked on this disc, and the pick of one. */
  readonly mkvTracks?: readonly MkvListedTrack[];
  onPickMkvTrack?(t: MkvListedTrack): void;
  /** A NAS disc's stored subtitles for the playing playlist, for the Subtitles menu; absent for other discs. */
  readonly storedSubtitles?: StoredSubtitles | null;
  /** A NAS disc's Anime Tosho search, in the Subtitles menu. */
  readonly toshoSearch?: ToshoSearch | null;
  /** The viewer's season batch of Anime Tosho picks, as a row in the Subtitles menu. */
  readonly subtitleBatch?: SubtitleBatch | null;
  /** A NAS disc's quality level: the Quality menu, and the Audio menu's original tracks at a re-encoded level. */
  readonly quality?: { readonly state: LevelState; onPick(level: LevelId): void; readonly audio: LevelAudio | null } | null;
  /**
   * An encoded episode: its Chapters and Settings menus, and Close where a disc has its playlists (an encode has none).
   * `countdown` is the person's Next episode countdown, null until the NAS has said.
   */
  readonly encode?: { readonly countdown: boolean | null; onCountdown(on: boolean): void; onClose(): void } | null;
  /** Opens Disc preferences from the Settings menu; without it a disc has no Settings menu. */
  readonly onPreferences?: () => void;
}

/**
 * The player's control bar: seek bar with chapter ticks, previous and next chapter, play and pause, time, mute and
 * volume, then the Audio, Quality (`quality`), Subtitles, Chapters (`encode`), Shaders, Video output (Display for an album; not for an
 * `encode`, whose AV1 always plays on the canvas) and Settings (`encode`) menus, and the buttons Top Menu and Pop-up
 * (when the disc has them), Remote (HDMV or BD-J), Titles or Playlists (Close for an encode), Picture in Picture (when `onPictureInPicture` is given) and Fullscreen (when `onFullscreen` is given). A control the disc's UO mask forbids is disabled with a
 * tooltip. `visible` false hides the bar with a CSS class and keeps it mounted. Everything is driven by `snapshot` and
 * the `controller`'s commands.
 */
export function ControlBar({ controller, snapshot, shaderModel, shaderState, visible, onOpenPlaylists, onFullscreen, onPictureInPicture, onMenuKey, remoteOpen, onToggleRemote, onMenuOpenChange, onSubtitleFiles, onPickSubtitleFiles, mkvTracks = [], onPickMkvTrack, storedSubtitles = null, toshoSearch = null, subtitleBatch = null, quality = null, encode = null, onPreferences }: ControlBarProps): ReactElement {
  const videoOutput = useSyncExternalStore(videoOutputSetting().subscribe, videoOutputSetting().get);
  const deinterlace = useSyncExternalStore(deinterlaceSetting().subscribe, deinterlaceSetting().get);
  const stereo = useSyncExternalStore(stereoSetting().subscribe, stereoSetting().get);
  const sound = useSyncExternalStore(audioChannelsSetting().subscribe, audioChannelsSetting().get);
  const night = useSyncExternalStore(nightModeSetting().subscribe, nightModeSetting().get);
  const nightSwitch = {
    on: night,
    onPick: (on: boolean): void => {
      nightModeSetting().choose(on);
      controller.setNightMode(on);
    },
  };
  const visualizerMode = useSyncExternalStore(visualizerSetting().subscribe, visualizerSetting().get);
  // a held still shows Play, which releases it
  // slow motion shows Play too, which returns to normal speed
  const slow = snapshot.scanRate > 0 && snapshot.scanRate < 1;
  const playing = (snapshot.engineState === 'playing' || snapshot.engineState === 'buffering') && !snapshot.stillHeld && !slow;
  const silent = snapshot.muted || snapshot.volume === 0;
  const masked = (op: UoOp): boolean => snapshot.uoMask.includes(op);
  const tip = (op: UoOp): string | undefined => (masked(op) ? MASKED_TOOLTIP : undefined);
  // Play during a fast forward or reverse only ends it: no disc operation
  const scanning = snapshot.scanRate !== 0;
  const playOp: UoOp | null = scanning ? null : playing ? 'pauseOn' : snapshot.engineState === 'paused' ? 'pauseOff' : snapshot.stillHeld ? 'stillOff' : null;
  const pauseMasked = playOp !== null && masked(playOp);
  const popupOp: UoOp = snapshot.menuActive && snapshot.popupAvailable ? 'popupOff' : 'popupOn';
  const hdmv = snapshot.indexTitles !== null;
  return (
    <div className={`control-bar${visible ? '' : ' hidden'}`} data-testid="control-bar">
      <SeekBar durationUs={snapshot.durationUs} timeUs={snapshot.timeUs} chapters={snapshot.chapters} disabled={masked('timeSearch')} onSeek={(us) => controller.seek(us)} />
      {!snapshot.audioOnly && (snapshot.engineState === 'paused' || scanning) && (
        <div className="transport-extra" data-testid="transport-extra">
          {snapshot.engineState === 'paused' && !scanning && (
            <>
              <button type="button" aria-label="Previous frame" data-testid="frame-back" disabled={masked('backwardPlay')} title={tip('backwardPlay')} onClick={(e) => afterPointer(e, () => controller.frameBack())}>
                ◀▮
              </button>
              <button type="button" aria-label="Next frame" data-testid="frame-step" disabled={masked('forwardPlay')} title={tip('forwardPlay')} onClick={(e) => afterPointer(e, () => controller.frameStep())}>
                ▮▶
              </button>
            </>
          )}
          {(snapshot.engineState === 'paused' || slow) && (snapshot.scanRate === 0 || slow) && (
            <button type="button" aria-label="Slow motion" data-testid="slow-motion" disabled={masked('forwardPlay')} title={tip('forwardPlay')} onClick={(e) => afterPointer(e, () => controller.slowMotion())}>
              Slow
            </button>
          )}
          {scanning && (
            <span className="scan-rate" data-testid="scan-rate" role="status">
              {slow ? `▶ ×1/${Math.round(1 / snapshot.scanRate)}` : `${snapshot.scanRate > 0 ? '⏩' : '⏪'} ×${Math.abs(snapshot.scanRate)}`}
            </span>
          )}
        </div>
      )}
      <div className="control-row">
        <button type="button" aria-label="Previous chapter" disabled={masked('skipBackToPreviousPoint')} title={tip('skipBackToPreviousPoint')} onClick={() => controller.prevChapter()}>
          ⏮
        </button>
        {!snapshot.audioOnly && (
          <button type="button" aria-label="Fast reverse" data-testid="rewind" disabled={masked('backwardPlay')} title={tip('backwardPlay')} onClick={(e) => afterPointer(e, () => controller.rewind())}>
            ⏪
          </button>
        )}
        <button
          type="button"
          aria-label={playing ? 'Pause' : 'Play'}
          data-testid="play-toggle"
          disabled={pauseMasked}
          title={pauseMasked ? MASKED_TOOLTIP : undefined}
          onClick={() => controller.togglePlay()}
        >
          {playing ? '⏸' : '▶'}
        </button>
        {!snapshot.audioOnly && (
          <button type="button" aria-label="Fast forward" data-testid="fast-forward" disabled={masked('forwardPlay')} title={tip('forwardPlay')} onClick={(e) => afterPointer(e, () => controller.fastForward())}>
            ⏩
          </button>
        )}
        <button type="button" aria-label="Next chapter" data-testid="next-chapter" disabled={masked('skipToNextPoint')} title={tip('skipToNextPoint')} onClick={() => controller.nextChapter()}>
          ⏭
        </button>
        <span className="time" data-testid="time">
          {formatTime(snapshot.timeUs)} / {formatTime(snapshot.durationUs)}
        </span>
        <span className="spacer" />
        <button type="button" aria-label={snapshot.muted ? 'Unmute' : 'Mute'} onClick={() => controller.toggleMute()}>
          {silent ? '🔇' : '🔊'}
        </button>
        <input
          type="range"
          aria-label="Volume"
          data-role="volume"
          min={0}
          max={1}
          step={0.05}
          value={snapshot.muted ? 0 : snapshot.volume}
          onChange={(e) => {
            if (snapshot.muted) controller.toggleMute();
            controller.setVolume(Number(e.target.value));
          }}
        />
        <AudioMenu
          tracks={snapshot.audioTracks}
          selected={snapshot.selectedAudio}
          disabledReason={tip('primaryAudioChange')}
          levelAudio={quality?.audio ?? null}
          decoding={snapshot.audioDecoding}
          onSelect={(i) => controller.selectAudio(i)}
          onOpenChange={onMenuOpenChange}
        />
        {snapshot.angleCount > 1 && (
          <button
            type="button"
            className="angle-button"
            data-role="angle"
            aria-label={`Angle ${snapshot.angle} of ${snapshot.angleCount}: next angle`}
            disabled={masked('angleChange')}
            title={tip('angleChange') ?? 'Next angle (G)'}
            onClick={() => controller.cycleAngle()}
          >
            Angle {snapshot.angle}/{snapshot.angleCount}
          </button>
        )}
        {snapshot.secondaryVideoAvailable && (
          <button
            type="button"
            className="angle-button"
            data-role="pip"
            aria-pressed={snapshot.secondaryVideoShown}
            aria-label={snapshot.secondaryVideoShown ? 'Hide the picture-in-picture video' : 'Show the picture-in-picture video'}
            disabled={masked('secondaryVideoEnableDisable')}
            title={tip('secondaryVideoEnableDisable') ?? 'Picture-in-picture video (I)'}
            onClick={() => controller.toggleSecondaryVideo()}
          >
            PiP {snapshot.secondaryVideoShown ? 'on' : 'off'}
          </button>
        )}
        {snapshot.secondaryAudioAvailable && (
          <button
            type="button"
            className="angle-button"
            data-role="secondary-audio"
            aria-pressed={snapshot.secondaryAudioOn}
            aria-label={snapshot.secondaryAudioOn ? 'Turn the secondary audio off' : 'Turn the secondary audio on'}
            disabled={masked('secondaryAudioEnableDisable')}
            title={tip('secondaryAudioEnableDisable') ?? 'Secondary audio, mixed into the sound (O)'}
            onClick={() => controller.toggleSecondaryAudio()}
          >
            2nd audio {snapshot.secondaryAudioOn ? 'on' : 'off'}
          </button>
        )}
        {quality && <QualityMenu state={quality.state} onPick={quality.onPick} onOpenChange={onMenuOpenChange} />}
        {!snapshot.audioOnly && (
        <SubtitleMenu
          subtitles={snapshot.currentPlaylistId !== null ? snapshot.subtitles : null}
          isMasked={masked}
          chapters={snapshot.chapters}
          nowUs={snapshot.timeUs}
          showingFile={snapshot.telemetry?.textFile ?? null}
          stored={storedSubtitles}
          search={toshoSearch}
          batch={subtitleBatch}
          onSelect={(choice) => controller.selectSubtitle(choice)}
          onTextStStyle={(i) => controller.selectTextStStyle(i)}
          mkvTracks={mkvTracks}
          onPickMkvTrack={(t) => onPickMkvTrack?.(t)}
          onLoadFiles={(files) => {
            if (onPickSubtitleFiles) return onPickSubtitleFiles(files);
            void controller.loadSubtitleFiles(files);
            onSubtitleFiles?.(files);
          }}
          onAddFonts={(files) => {
            void controller.addSubtitleFonts(files);
            onSubtitleFiles?.(files);
          }}
          onShift={(file, ms) => controller.shiftSubtitleFile(file, ms)}
          onStart={(file, startUs) => controller.setSubtitleStart(file, startUs)}
          onScale={(d) => controller.scaleSubtitles(d)}
          onRemove={() => controller.removeSubtitleFile()}
          onOpenChange={onMenuOpenChange}
        />
        )}
        {encode && <ChapterMenu chapters={snapshot.chapters} timeUs={snapshot.timeUs} onSeek={(us) => controller.seek(us)} onOpenChange={onMenuOpenChange} />}
        {!snapshot.audioOnly && <ShaderMenu model={shaderModel} state={shaderState} status={snapshot.shaders} dropWarning={snapshot.shaderDropWarning} onOpenChange={onMenuOpenChange} />}
        {!encode && (
          <VideoOutputMenu
            value={videoOutput}
            onPick={(path) => {
              videoOutputSetting().choose(path);
              controller.setVideoPath(path);
            }}
            deinterlace={deinterlace}
            onDeinterlace={(mode) => {
              deinterlaceSetting().choose(mode);
              controller.setDeinterlace(mode);
            }}
            stereo={{
              value: stereo,
              onPick: (mode) => {
                stereoSetting().choose(mode);
                void applyStereoOutput(controller, mode, () => stereoPlayability(controller), () => stereoSetting().get());
              },
            }}
            visualizer={
              snapshot.audioOnly
                ? {
                    value: visualizerMode,
                    onPick: (mode) => {
                      visualizerSetting().choose(mode);
                      controller.setVisualizer(mode);
                    },
                  }
                : undefined
            }
            sound={{ value: sound, playing: controller.audioOutputChannels, onPick: (v) => audioChannelsSetting().choose(v) }}
            night={nightSwitch}
            onOpenChange={onMenuOpenChange}
          />
        )}
        {encode ? (
          <EncodeSettingsMenu countdown={encode.countdown} night={nightSwitch} onCountdown={encode.onCountdown} onPreferences={onPreferences ?? (() => undefined)} onOpenChange={onMenuOpenChange} />
        ) : (
          onPreferences && <EncodeSettingsMenu onPreferences={onPreferences} onOpenChange={onMenuOpenChange} />
        )}
        {snapshot.indexTitles?.hasTopMenu && (
          <button type="button" data-testid="top-menu" disabled={masked('menuCall')} title={tip('menuCall')} onClick={() => onMenuKey('topMenu')}>
            Top Menu
          </button>
        )}
        {snapshot.popupAvailable && (
          <button type="button" data-testid="popup" disabled={masked(popupOp)} title={tip(popupOp)} onClick={() => onMenuKey('popup')}>
            Pop-up
          </button>
        )}
        {(hdmv || snapshot.bdjActive) && (
          <button type="button" aria-pressed={remoteOpen} aria-label="Remote" data-testid="remote-toggle" onClick={onToggleRemote}>
            Remote
          </button>
        )}
        {encode ? (
          <button type="button" data-testid="close-episode" onClick={encode.onClose}>
            Close
          </button>
        ) : (
          <button type="button" data-testid={hdmv ? 'titles' : undefined} onClick={onOpenPlaylists}>
            {hdmv ? 'Titles' : 'Playlists'}
          </button>
        )}
        {onPictureInPicture && (
          <button type="button" aria-label="Picture in Picture" data-testid="pip-button" onClick={onPictureInPicture}>
            ⧉
          </button>
        )}
        {onFullscreen && (
          <button type="button" aria-label="Fullscreen" onClick={onFullscreen}>
            ⛶
          </button>
        )}
      </div>
    </div>
  );
}
