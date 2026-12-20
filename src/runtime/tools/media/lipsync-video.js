/**
 * Lipsync Video Action — re-articulate the lips of an EXISTING video so it
 * appears to speak a new audio track (dub / re-voice a clip). Everything else
 * in the source (framing, motion, background, dimensions, length) is
 * preserved; only the mouth changes. Produces a NEW video.
 *
 * This is NOT the avatar tool: avatar animates a still face IMAGE, this takes
 * a real VIDEO. Distinct tool, distinct backend route (/media/video/lipsync),
 * distinct model bucket (video_lipsync → veed/lipsync/v2).
 *
 * Inputs:
 *   - video (required): file path to the source clip.
 *   - audioFile (required): file path to the new audio track.
 *   - optional saveTo / label / timeoutMs / pollIntervalMs.
 *
 * Same flow as generate_video: kicks off the provider job, polls
 * internally until terminal, downloads the URL, saves to the media library,
 * and returns the final result. Pass `wait: false` to run as a background koi
 * job and use await_job / get_job_status to retrieve it.
 *
 * Permission: 'generate_video' (shares the video budget — same fal queue,
 * same billing path).
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import { resolve as resolveModel } from '../../llm/providers/factory.js';
import { fetchMediaCapabilities } from '../../llm/providers/gateway.js';
import { saveVideoFromUrl, _pollUntilTerminal, _resolveTimeoutMs, _stashJobMetadata, getJobMetadata, clearJobMetadata, _probeVideoDurationSec, _probeVideoSpec } from './generate-video.js';
import { exportMediaCopy } from './util/export-copy.js';
import { channel } from '../../io/channel.js';

const DEFAULT_POLL_INTERVAL_MS = 8000;

async function _ffmpegRun(args) {
  const { ensureFfmpeg } = await import('../../media/ffmpeg-installer.js');
  const { spawn } = await import('child_process');
  const bins = await ensureFfmpeg();
  await new Promise((resolve, reject) => {
    const proc = spawn(bins.ffmpeg, ['-hide_banner', ...args]);
    let err = '';
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}: ${err.slice(-300)}`))));
  });
}

/**
 * The clip's window of [video] (videoInMs..videoOutMs), and the sound laid
 * over it: [audioParts] = [{ path, srcMs, lenMs, atMs }] mixed in place
 * (atMs from the window start), padded / cut to the window. Temp files go
 * into [temps] for the caller to remove.
 */
async function _cutWindow(video, action, temps) {
  const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const inMs = Number.isFinite(action.videoInMs) ? action.videoInMs : 0;
  const outMs = Number.isFinite(action.videoOutMs) ? action.videoOutMs : null;
  const out = { video, audio: null };
  if (outMs != null) {
    const v = path.join(os.tmpdir(), `koi-lipsync-v-${tag}.mp4`);
    temps.push(v);
    await _ffmpegRun(['-y', '-ss', (inMs / 1000).toFixed(3), '-t', ((outMs - inMs) / 1000).toFixed(3), '-i', video,
      '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p', v]);
    out.video = v;
  }
  const parts = (Array.isArray(action.audioParts) ? action.audioParts : [])
    .filter((x) => x && typeof x.path === 'string' && fs.existsSync(x.path) && Number(x.lenMs) >= 50);
  if (parts.length) {
    // The sound runs the whole video: the window's length, else the given
    // audioLenMs (the full file), else up to the last piece.
    const lenMs = outMs != null ? outMs - inMs
      : Number(action.audioLenMs) > 0 ? Number(action.audioLenMs)
      : Math.max(...parts.map((x) => Number(x.atMs || 0) + Number(x.lenMs)));
    const a = path.join(os.tmpdir(), `koi-lipsync-a-${tag}.wav`);
    temps.push(a);
    const args = ['-y'];
    for (const x of parts) args.push('-ss', (Number(x.srcMs || 0) / 1000).toFixed(3), '-t', (Number(x.lenMs) / 1000).toFixed(3), '-i', x.path);
    const chains = parts.map((x, i) => `[${i}:a]aresample=48000,adelay=${Math.round(Number(x.atMs || 0))}:all=1[a${i}]`);
    const mix = parts.length > 1
      ? `${parts.map((_, i) => `[a${i}]`).join('')}amix=inputs=${parts.length}:normalize=0[m];[m]apad,atrim=0:${(lenMs / 1000).toFixed(3)}[out]`
      : `[a0]apad,atrim=0:${(lenMs / 1000).toFixed(3)}[out]`;
    args.push('-filter_complex', `${chains.join(';')};${mix}`, '-map', '[out]', '-ac', '2', '-c:a', 'pcm_s16le', a);
    await _ffmpegRun(args);
    out.audio = a;
  }
  return out;
}

const lipsyncVideoAction = {
  type: 'lipsync_video',
  intent: 'lipsync_video',
  bannerKind: 'video',
  bannerLabel: 'Sincronizando labios',
  bannerIconId: 'generate-video',
  description:
    'Lip-sync an EXISTING video to a new audio track: re-articulates the on-screen mouth so the person appears to speak the given audio, preserving everything else (framing, motion, background, dimensions, length). Use to dub / re-voice a clip you already have — NOT to animate a still photo (that is generate_video in avatar mode: startFrame + audioFile + a video_avatar model). Blocks internally until the video is ready and returns { success, savedTo, url, error? } — no second call is needed. Pass wait=false to run as a background koi job (use await_job / get_job_status).\n' +
    '\n' +
    'Required:\n' +
    '  - "video": absolute file path to the source clip whose lips get re-synced.\n' +
    '  - "audioFile": absolute file path to the new audio track (mp3 / wav / ogg / flac / aac / m4a / opus).\n' +
    '\n' +
    '  - "model": the lip-sync model (video-generator skill, "How lip-sync works"). Dedicated models (default fal-ai/sync-lipsync/v3) redraw only the mouth; Seedance 2.5/2.6 Reference, MiniMax H3 / H3 Max Reference and HappyWan Edit Video regenerate the whole take with the video + voice as references (only when the user picks one or wants the take redone). The tool measures the source and the result keeps its length and resolution: never pass those.\n' +
    '\n' +
    'Optional:\n' +
    '  - "saveTo": directory (or full file path) where a COPY of the finished video is saved. The original always stays in <project>/videos/.\n' +
    '  - "label": ranking hint for the model picker.\n' +
    '  - "timeoutMs" / "pollIntervalMs": tuning knobs for the internal poll loop (defaults: 1200000 ms / 8000 ms).\n' +
    '\n' +
    'Returns: { success, savedTo?, exportedTo?, url?, error?, provider, model, status }. On failure, `error` carries the verbatim provider message.',
  thinkingHint: 'Lip-syncing video',
  permission: 'generate_video',

  schema: {
    type: 'object',
    properties: {
      video:          { type: 'string', description: 'Absolute path to the source video whose lips get re-synced.' },
      audioFile:      { type: 'string', description: 'Absolute path to the new audio track the video should lip-sync to.' },
      videoInMs:      { type: 'number', description: 'Optional: use only this window of the video, from this ms of the file (with videoOutMs).' },
      videoOutMs:     { type: 'number', description: 'Optional: end (ms of the file) of the window of the video to use.' },
      muteResult:     { type: 'boolean', description: 'Optional: drop the sound from the result (the audio already plays elsewhere, e.g. on the timeline).' },
      audioParts:     { type: 'array', items: { type: 'object' }, description: 'Optional, instead of audioFile: pieces of audio laid over the video, [{ path, srcMs, lenMs, atMs }] (atMs from the window start, or from the file start when no window); mixed into one track, silence elsewhere.' },
      audioLenMs:     { type: 'number', description: 'With audioParts and no window: the length of the mixed track (the whole video), so the sound matches the video end to end.' },
      saveTo:         { type: 'string', description: 'Where to place a COPY of the final video (a directory, or a full video file path). The original always stays in <project>/videos/ (returned as `savedTo`); the copy is returned as `exportedTo`.' },
      timeoutMs:      { type: 'number', description: 'Max wall-clock to wait for the provider in ms (default 1200000 = 20 min).' },
      pollIntervalMs: { type: 'number', description: 'Poll cadence in ms (default 8000, clamped to [2000, 30000]).' },
    },
    required: ['video'],
  },

  examples: [
    {
      intent: 'lipsync_video',
      video: '/Users/me/clips/spokesperson.mp4',
      audioFile: '/Users/me/voiceovers/spanish-dub.mp3',
    },
  ],

  async execute(action, agent) {
    // Guard — see generate-image.js for rationale.
    const { requireToolInfoFirst } = await import('../_require-tool-info-first.js');
    // The visor's own call (a timeline clip's lip-sync button) knows the tool.
    const _guard = action._internalDelegate ? null : await requireToolInfoFirst('lipsync_video', agent);
    if (_guard) return _guard;

    let videoPath = action.video;
    let audioPath = action.audioFile;
    // A timeline clip: only its window of the video, and the sound laid over
    // that window (audioParts: pieces of audio clips placed in it).
    const temps = [];
    const windowed = Number.isFinite(action.videoInMs) && Number.isFinite(action.videoOutMs) && action.videoOutMs > action.videoInMs;
    if (windowed || Array.isArray(action.audioParts)) {
      if (!videoPath) return { success: false, error: 'lipsync_video: "video" is required' };
      try {
        const cut = await _cutWindow(path.resolve(videoPath), action, temps);
        videoPath = cut.video;
        if (cut.audio) audioPath = cut.audio;
      } catch (err) {
        for (const t of temps) { try { fs.unlinkSync(t); } catch {} }
        return { success: false, error: `lipsync_video: could not cut the clip window: ${err.message}` };
      }
    }
    if (!videoPath) return { success: false, error: 'lipsync_video: "video" is required' };
    if (!audioPath) return { success: false, error: 'lipsync_video: "audioFile" (or "audioParts") is required' };

    const resolvedVideo = path.resolve(videoPath);
    if (!fs.existsSync(resolvedVideo)) {
      return { success: false, error: `Video not found: ${videoPath}` };
    }
    const resolvedAudio = path.resolve(audioPath);
    if (!fs.existsSync(resolvedAudio)) {
      return { success: false, error: `Audio file not found: ${audioPath}` };
    }

    const clients = agent?.llmProvider?.getClients?.() || {};
    let resolved;
    try {
      resolved = resolveModel({ type: 'video', clients, model: action.model });
    } catch (err) {
      return { success: false, error: err.message };
    }
    const instance = resolved.instance;
    if (typeof instance.generateLipsync !== 'function') {
      return {
        success: false,
        error: 'Lip-sync is only available when signed in (gateway mode). The current video provider does not expose generateLipsync.',
        provider: resolved.provider,
      };
    }

    // The video's length: models that lip-sync by regenerating the take
    // (reference-to-video) need it to make the take the same length.
    let durationSeconds = null;
    try { durationSeconds = await _probeVideoDurationSec(resolvedVideo); } catch { /* unknown */ }
    // ...and its resolution (short side), so the regenerated take keeps it.
    let resolution = null;
    try {
      const spec = await _probeVideoSpec(resolvedVideo);
      const side = spec ? Math.min(spec.width, spec.height) : 0;
      if (side > 0) resolution = side <= 480 ? '480p' : side <= 720 ? '720p' : side <= 1080 ? '1080p' : '4k';
    } catch { /* unknown */ }
    const videoBuf = fs.readFileSync(resolvedVideo);
    const audioBuf = fs.readFileSync(resolvedAudio);
    for (const t of temps) { try { fs.unlinkSync(t); } catch {} }
    channel.log(
      'video',
      `lipsync_video: video=${path.basename(resolvedVideo)} (${(videoBuf.length / 1024).toFixed(0)}KB), ` +
      `audio=${path.basename(resolvedAudio)} (${(audioBuf.length / 1024).toFixed(0)}KB)`,
    );

    const abortSignal = agent?.abortSignal;
    const reportProgress = typeof agent?.reportProgress === 'function' ? agent.reportProgress : null;

    // Cost consent handled up front by the media banner wrapper.
    reportProgress?.(0.02, 'Submitting to provider…');
    let submitted;
    try {
      submitted = await instance.generateLipsync(videoBuf, audioBuf, {
        videoFilename: path.basename(resolvedVideo),
        audioFilename: path.basename(resolvedAudio),
        label: action.label,
        ...(durationSeconds > 0 ? { durationSeconds } : {}),
        ...(resolution ? { resolution } : {}),
        abortSignal,
      });
    } catch (err) {
      return { success: false, provider: resolved.provider, error: err.message || String(err) };
    }
    if (!submitted?.id && !submitted?.url) {
      return {
        success: false,
        provider: resolved.provider,
        model: submitted?.model,
        error: 'Lipsync submission returned no job id and no URL.',
      };
    }

    const generationParams = {
      kind: 'lipsync',
      model: submitted.model,
      provider: submitted.provider || resolved.provider,
      videoPath: resolvedVideo,
      audioPath: resolvedAudio,
      saveTo: action.saveTo || null,
    };
    if (submitted.id) _stashJobMetadata(submitted.id, generationParams);

    channel.log('video', `lipsync_video: queued id=${submitted.id} model=${submitted.model}`);

    const _emitBannerStatus = typeof action._emitMediaStatus === 'function'
      ? action._emitMediaStatus
      : null;
    const _onPollTick = _emitBannerStatus
      ? (latest) => {
          const rawLc = typeof latest?.rawStatus === 'string' ? latest.rawStatus.toLowerCase() : '';
          let falStatus = null;
          if (rawLc) {
            if (/(progress|process|running|generat|render|encod|upscal|active|start)/.test(rawLc)) falStatus = 'IN_PROGRESS';
            else if (/(queue|pending|wait|submit|creat|accept|init)/.test(rawLc)) falStatus = 'IN_QUEUE';
          }
          falStatus ??= latest?.status === 'pending' ? 'IN_QUEUE'
            : latest?.status === 'processing' ? 'IN_PROGRESS'
            : null;
          if (falStatus) {
            _emitBannerStatus({
              falStatus,
              queuePosition: typeof latest?.queuePosition === 'number' ? latest.queuePosition : undefined,
            });
          }
        }
      : null;

    const final = await _pollUntilTerminal(instance, submitted, {
      abortSignal,
      reportProgress,
      onTick: _onPollTick,
      timeoutMs: _resolveTimeoutMs(action),
      pollIntervalMs: typeof action.pollIntervalMs === 'number' && action.pollIntervalMs > 0
        ? action.pollIntervalMs
        : DEFAULT_POLL_INTERVAL_MS,
    });

    if (final.status === 'failed') {
      if (submitted.id) clearJobMetadata(submitted.id);
      return {
        success: false,
        provider: resolved.provider,
        model: final.model || submitted.model || resolved.model,
        id: final.id || submitted.id,
        status: 'failed',
        error: final.error || 'Provider reported failure with no error message.',
      };
    }
    if (final.status === 'pending') {
      return {
        success: false,
        provider: resolved.provider,
        model: final.model || submitted.model || resolved.model,
        id: final.id || submitted.id,
        status: 'pending',
        error: final.error || 'Timed out waiting for provider to finish.',
      };
    }

    let savedTo = null;
    let exportedTo = null;
    let saveError = null;
    if (final.url) {
      reportProgress?.(0.95, 'Downloading video…');
      const sr = await saveVideoFromUrl(final.url, {
        provider: resolved.provider,
        model: final.model || submitted.model || resolved.model,
        id: final.id || submitted.id,
      });
      savedTo = sr.path;
      saveError = sr.error;
      // The sound already plays from the timeline: the result keeps only the
      // picture, or the voice would sound twice.
      if (savedTo && action.muteResult) {
        const tmp = `${savedTo}.mute.mp4`;
        try {
          await _ffmpegRun(['-y', '-i', savedTo, '-an', '-c:v', 'copy', tmp]);
          fs.renameSync(tmp, savedTo);
        } catch (err) {
          try { fs.unlinkSync(tmp); } catch {}
          channel.log('video', `lipsync_video: mute failed (kept with sound): ${err.message}`);
        }
      }
      if (savedTo && channel.canPresentResources?.()) {
        channel.presentResource({ type: 'video', path: savedTo });
      }
      if (savedTo) {
        try {
          const params = { ...generationParams };
          if (final.model) params.model = final.model;
          const { saveGeneratedVideo } = await import('../../state/media-library.js');
          await saveGeneratedVideo(savedTo, params, agent?.llmProvider || null);
          channel.log('video', `Saved to media library: ${savedTo}`);
        } catch (err) {
          channel.log('video', `Media library save failed (continuing): ${err.message}`);
        }
        if (action.saveTo) {
          exportedTo = exportMediaCopy(savedTo, action.saveTo, { logTag: 'video' });
        }
      }
    }
    if (submitted.id) clearJobMetadata(submitted.id);

    reportProgress?.(1, 'Done');
    return {
      success: true,
      provider: resolved.provider,
      model: final.model || submitted.model || resolved.model,
      id: final.id || submitted.id,
      status: 'completed',
      url: final.url,
      ...(savedTo ? { savedTo } : {}),
      ...(exportedTo ? { exportedTo } : {}),
      ...(saveError ? { saveError } : {}),
    };
  },
};

// Auto-disable when no lipsync-capable model is active in the catalog: the
// sole signal is at least one model row carrying the Koi-owned
// `video_lipsync` category.
fetchMediaCapabilities('video').then((caps) => {
  if (!caps) return;
  if (!caps.hasLipsync) {
    lipsyncVideoAction.description =
      'Unavailable: no active model carries the `video_lipsync` category.';
  }
}).catch(() => {});

import asyncCapable from '../_async-capable.js';
export default asyncCapable(lipsyncVideoAction);
