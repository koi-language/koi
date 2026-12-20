/**
 * Generate Audio Action — Text-to-speech, speech-to-text, sound effects.
 *
 * Delegates to the provider factory which auto-selects the best available
 * audio provider for the requested kind from the active catalog.
 *
 * Modes:
 *   - "speech" (default): Convert text to audio → saves to file (TTS)
 *   - "transcribe": Convert audio file to text (STT)
 *   - "sfx": Synthesise a sound effect from a free-form prompt → saves to file
 *
 * The dynamic catalog refresh below republishes the `mode` enum using the
 * gateway's canonical names (`tts`, `transcribe`, `sfx`); execute() accepts
 * either the legacy `speech` literal or the canonical `tts`.
 *
 * Permission: 'generate_audio' (individual permission for audio generation)
 */

import { resolve as resolveModel } from '../../llm/providers/factory.js';
import { fetchMediaCapabilities } from '../../llm/providers/gateway.js';
import { findVoice } from '../../state/voice-registry.js';
import { _uploadVideoRef } from './generate-video.js';
import { exportMediaCopy } from './util/export-copy.js';

import fs from 'fs';
import os from 'os';
import path from 'path';
import { channel } from '../../io/channel.js';

// The provider namespace of a model slug = everything up to the last
// segment: `fal-ai/minimax/voice-clone` and `fal-ai/minimax/speech-2.8-hd`
// share `fal-ai/minimax`. Used to tell whether a cloned voice (minted by
// one provider model) can be spoken by the agent's chosen TTS model.
function _providerNamespace(slug) {
  if (typeof slug !== 'string' || !slug.includes('/')) return null;
  return slug.trim().split('/').slice(0, -1).join('/') || null;
}

// Container extensions we treat as VIDEO for transcription: Whisper wants
// audio, so a video's audio stream is extracted before upload.
const _TRANSCRIBE_VIDEO_EXTS = ['.mov', '.mp4', '.webm', '.mkv', '.avi', '.m4v', '.mpg', '.mpeg', '.wmv', '.flv'];

// Extract the audio stream of a video into a small temp file (mono 16 kHz AAC —
// what Whisper-class ASR wants) so the SOURCE VIDEO can be transcribed directly.
// Returns the temp path; the caller unlinks it. Uses the bundled/pinned ffmpeg.
async function _extractAudioForTranscribe(videoPath) {
  const { ensureFfmpeg } = await import('../../media/ffmpeg-installer.js');
  const { spawn } = await import('child_process');
  const bins = await ensureFfmpeg();
  const out = path.join(
    os.tmpdir(),
    `koi-transcribe-${path.basename(videoPath, path.extname(videoPath)).replace(/[^A-Za-z0-9_-]/g, '')}-${Date.now()}.m4a`,
  );
  await new Promise((resolve, reject) => {
    const proc = spawn(bins.ffmpeg, [
      '-hide_banner', '-y', '-i', videoPath,
      '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'aac',
      out,
    ]);
    let err = '';
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg audio extraction failed (exit ${code}): ${err.slice(-400)}`));
    });
  });
  return out;
}

// The sound of a video at full quality (44.1 kHz, 192 kbps AAC), for the
// models that re-voice or clean it: a clip's audio can be a video's own
// track, and those models take audio. Returns the temp path; caller unlinks.
async function _extractAudioFull(videoPath) {
  const { ensureFfmpeg } = await import('../../media/ffmpeg-installer.js');
  const { spawn } = await import('child_process');
  const bins = await ensureFfmpeg();
  const out = path.join(os.tmpdir(), `koi-voice-src-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.m4a`);
  await new Promise((resolve, reject) => {
    const proc = spawn(bins.ffmpeg, ['-hide_banner', '-y', '-i', videoPath, '-vn', '-ar', '44100', '-c:a', 'aac', '-b:a', '192k', out]);
    let err = '';
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg audio extraction failed (exit ${code}): ${err.slice(-400)}`));
    });
  });
  return out;
}

const generateAudioAction = {
  type: 'generate_audio',
  intent: 'generate_audio',
  bannerKind: 'audio',
  bannerLabel: 'Generando audio',
  bannerIconId: 'generate-audio',
  description: 'REQUIRED FIRST: the `audio-generator` skill MUST be active before you use this tool — if it is not, activate it now. It tells you which model to pick (by mode/category) and how to use each one. Generate speech, transcribe audio, synthesise a sound effect, OR generate a music track. YOU MUST choose the model: the "model" param is REQUIRED — pick a slug from the Catalog table at the END of this description whose Categories match your mode (audio_tts for speech, audio_sfx for sound effects/Foley, audio_music for music, audio_transcribe for transcription). There is no auto-selection; omitting model (or passing "auto") is an error. Four modes: "speech" (alias "tts") converts text to audio (TTS); "transcribe" converts audio file to text (STT); "sfx" generates a sound effect / Foley / ambient clip from a free-form prompt — pass "videoFile" to land on a video-conditioned model (see catalog snapshot — picker routes to a slug that supports video conditioning when one is active) that synchronises the SFX to the visible action; "music" generates a music track / score / backing — text-only, NO video conditioning, use this when the user explicitly asks for music / soundtrack / score. Mode "voice-change" (speech→speech): re-speaks an existing recording with another voice, keeping its timing, intonation and emotion; fields: "audioFile" (required, the recording), "voice" (required: a preset name or a cloned-voice name), "model" (an `audio_voice_change` model), optional "extraParams" (the model\'s own knobs, see the audio-generator skill). Mode "isolate": the same recording with the voice kept and background noise / music removed; fields: "audioFile" (required), "model" (an `audio_isolation` model). Fields for speech mode: "text" (required), "saveTo" (OPTIONAL, file path — omit to save only in <project>/audio), optional "voice" (preset name OR cloned-voice name from create_voice), optional "outputFormat" (mp3|opus|aac|flac|wav|pcm), optional "speed" (0.25-4.0), optional "language" (ISO-639-1 — improves quality on multilingual providers like MiniMax), optional "emotion" (provider-dependent: happy / sad / angry / calm / surprised / disgusted / fearful / neutral), optional "pitch" / "volume" voice-acting knobs (provider-dependent — ignored by OpenAI). For transcribe mode: "mode" must be "transcribe", "audioFile" (required — path to an audio OR video file; a video\'s audio is extracted automatically, so pass the source clip directly), optional "language" (ISO code). Returns TIMESTAMPED segments (see below) — use them to cut precisely. For sfx mode: "mode" must be "sfx", "prompt" (required — describe the sound), "saveTo" (OPTIONAL, file path — omit to save only in <project>/audio), optional "videoFile" (path — enables video-conditioned model), optional "durationSeconds" (per-model range: see the `audio-generator` skill), optional "promptInfluence" (0..1, ElevenLabs only), optional "outputFormat", optional "seed". For music mode: "mode" must be "music", "prompt" (required — describe mood / genre / instrumentation / structure), "saveTo" (OPTIONAL, file path — omit to save only in <project>/audio), optional "durationSeconds" (per-model range: see the `audio-generator` skill), optional "outputFormat", optional "seed". Returns: { success, savedTo, format, fileSize } for speech / sfx / music; { success, text, segments, language } for transcribe — `segments` is a timestamped list `[{ start, end, text }]` (seconds) when the ASR provides it (Whisper/Wizper do). Use `segments` to place edits ON the pauses between phrases (never mid-word); the flat `text` alone loses the timing.',
  thinkingHint: (action) => {
    if (action.mode === 'transcribe') return 'Transcribing audio';
    if (action.mode === 'sfx') return 'Generating sound effect';
    if (action.mode === 'music') return 'Generating music';
    return 'Generating speech';
  },
  permission: 'generate_audio',

  schema: {
    type: 'object',
    properties: {
      mode:         { type: 'string', description: 'Mode: "speech" (text→audio, default), "transcribe" (audio→text), "sfx" (prompt→sound effect, optionally video-conditioned via videoFile), "music" (prompt→music track / score / backing — text-only, NOT video-conditioned), "voice-change" (an existing recording re-spoken by another voice: audioFile + voice), or "isolate" (the recording with background noise / music removed: audioFile).' },
      // Speech mode fields
      text:         { type: 'string', description: 'Text to convert to speech (speech mode)' },
      voice:        { type: 'string', description: 'Voice: preset name (alloy, echo, fable, onyx, nova, shimmer for OpenAI; provider-specific names for ElevenLabs / MiniMax) OR a cloned-voice name registered via create_voice. Default: alloy.' },
      outputFormat: { type: 'string', description: 'Audio format: mp3, opus, aac, flac, wav, pcm (default: mp3)' },
      speed:        { type: 'number', description: 'Speed multiplier: 0.25 to 4.0 (default: 1.0)' },
      saveTo:       { type: 'string', description: 'OPTIONAL file path where a COPY of the generated audio is also placed. The ORIGINAL is ALWAYS kept in <project>/audio/ so the creations drawer finds it (that is the response `savedTo`); pass saveTo only to ALSO drop a named copy at your path (returned as `exportedTo`). Not required in any mode.' },
      emotion:      { type: 'string', description: 'Voice emotion (MiniMax / ElevenLabs only): happy, sad, angry, calm, surprised, disgusted, fearful, neutral.' },
      pitch:        { type: 'number', description: 'Pitch offset in semitones (MiniMax: -12..12). Ignored by OpenAI.' },
      volume:       { type: 'number', description: 'Volume multiplier (MiniMax: 0..10, default 1.0). Ignored by OpenAI.' },
      // Sfx mode fields
      prompt:       { type: 'string', description: 'Free-form description of the sound effect (sfx mode) or music track (music mode) to synthesise. MANDATORY: write the prompt in English regardless of the user\'s language — audio models are trained on English-heavy descriptions and degrade with non-English prompts. NOTE: this does NOT affect the `text` field of speech mode — actual spoken dialogue / voice-over copy stays in the user\'s language because it is reproduced verbatim by the TTS voice.' },
      durationSeconds: { type: 'number', description: 'Target clip length in seconds (sfx mode). The accepted range is per-model and documented in the `audio-generator` skill. Omit to let the model auto-pick.' },
      promptInfluence: { type: 'number', description: 'How strictly to follow the prompt vs. take creative liberties (sfx mode, 0..1). ElevenLabs-specific; ignored elsewhere.' },
      loop:         { type: 'boolean', description: 'Render a seamlessly-looping clip (sfx mode). ElevenLabs sound-effects/v2 only — useful for ambient beds (rain, engine hum, drone) where you want a stitched loop. Ignored by other SFX adapters.' },
      seed:         { type: 'number', description: 'Optional reproducibility seed (sfx mode).' },
      videoFile:    { type: 'string', description: 'Optional path to a reference video (sfx mode). When provided, the router picks a video-conditioned model (e.g. mmaudio-v2) that synchronises the generated SFX / Foley to the visible action — preferred when adding audio to a silent video. The video is uploaded to fal storage automatically. Omit for prompt-only SFX (faster / cheaper).' },
      // Transcribe mode fields
      audioFile:    { type: 'string', description: 'Path to the file to transcribe (transcribe mode) — an audio OR a video file. If it is a video, its audio stream is extracted automatically, so you can pass the source clip directly. In voice-change / isolate mode: the recording to process.' },
      language:     { type: 'string', description: 'ISO-639-1 language code. Speech mode: enables MiniMax language_boost ("es" → Spanish, etc.) and helps multilingual TTS pick the right pronunciation. Transcribe mode: hint for the STT model (Whisper auto-detects when omitted).' },
      summary:      { type: 'string', description: 'OPTIONAL. One-line "what was this for" — pinned to this session\'s creations ledger so you can later list / recall it via `recall_creations` without searching the filesystem. Examples: "Narrator opening line in Spanish", "Stone door slam for shot 3". Keep it short and self-evident; the agent is the one who will read it back later. When omitted, the ledger falls back to the prompt / text — usable but less semantic.' },
      model:        { type: 'string', description: 'REQUIRED. The exact model slug to run — YOU choose it; there is no auto-selection. Pick a slug from the Catalog table at the END of this description whose Categories match your mode: speech/TTS → `audio_tts`; sound effect / Foley → `audio_sfx` (video-conditioned SFX needs an `audio_sfx` model that accepts a videoFile); music → `audio_music`; transcribe → `audio_transcribe`. For a cloned voice (from create_voice) pick the speech model that minted it. NEVER pick a model that lacks the category for your mode. See the audio-generator skill for what each category is for. Omitting this (or passing "auto"/empty) is an error — the tool will refuse.' },
      extraParams:  { type: 'object', description: 'OPTIONAL. Model-specific parameters this tool does NOT expose as first-class fields — an escape hatch for per-model knobs. Use the EXACT provider field name as the key (snake_case, as in the model\'s API), value as its API expects. Which extra params each model accepts is documented per model in the `audio-generator` skill; only send ones listed there. Keys travel verbatim to the provider; unknown keys are ignored. Does NOT override first-class params. Speech/sfx/music only (not transcribe).' }
    },
    required: ['model']
  },

  examples: [
    { intent: 'generate_audio', text: 'Hello, welcome to our product demo.', saveTo: '/tmp/welcome.mp3' },
    { intent: 'generate_audio', text: 'Narration for the video', voice: 'nova', outputFormat: 'wav', speed: 0.9, saveTo: '/tmp/narration.wav' },
    { intent: 'generate_audio', mode: 'transcribe', audioFile: '/tmp/recording.mp3', language: 'en' },
    { intent: 'generate_audio', mode: 'sfx', prompt: 'heavy wooden door slamming shut in a stone hallway, with a faint echo', durationSeconds: 3, saveTo: '/tmp/door-slam.mp3' },
    { intent: 'generate_audio', mode: 'sfx', prompt: 'crackling fire, collapsing wooden beams, distant shouts', videoFile: '/Users/me/clips/burning-house.mp4', durationSeconds: 6, saveTo: '/tmp/burning.mp3' },
    { intent: 'generate_audio', mode: 'music', prompt: 'epic orchestral score with rising tension, cellos and percussion, building to a crescendo', durationSeconds: 30, saveTo: '/tmp/score.mp3' },
  ],

  async execute(action, agent) {
    // Guard — see generate-image.js for rationale. `_internalDelegate` bypasses
    // it (a trusted non-agent caller like the GUI's voice preview, which builds
    // a schema-correct call itself), mirroring generate-image.
    if (action._internalDelegate !== true) {
      const { requireToolInfoFirst } = await import('../_require-tool-info-first.js');
      const _guard = await requireToolInfoFirst('generate_audio', agent);
      if (_guard) return _guard;
    }

    // `model` is REQUIRED for GENERATION modes (speech/sfx/music) — the
    // agent picks the slug (no auto-selection). TRANSCRIBE is exempt: it is
    // speech-to-text with a single STT model, not a creative model choice,
    // so forcing a slug there is pure friction.
    const _audioMode = (action.mode === 'tts' ? 'speech' : action.mode) || 'speech';
    if (_audioMode !== 'transcribe') {
      if (typeof action.model !== 'string' || !action.model.trim() || action.model.trim() === 'auto') {
        return {
          success: false,
          error: 'generate_audio: "model" is required for speech/sfx/music — pick an exact model slug from the Catalog table in this tool\'s description whose Categories match your mode (audio_tts for speech, audio_sfx for sound effects/Foley, audio_music for music). There is no auto-selection; "auto" and an empty value are not accepted. (Transcribe is exempt.)',
        };
      }
      action.model = action.model.trim();
      channel.log('audio', `Using agent-chosen model="${action.model}".`);
    }

    // Normalise the gateway's canonical kind names back to this tool's
    // legacy mode names. The dynamic catalog refresh below republishes
    // `mode` as one of the gateway kinds (`tts`, `transcribe`, `sfx`)
    // so the agent will sometimes pass `tts` even though the rest of
    // execute() is written around the older `speech` literal.
    const rawMode = action.mode || 'speech';
    const mode = rawMode === 'tts' ? 'speech'
      : rawMode === 'voice_change' ? 'voice-change'
      : (rawMode === 'isolation' || rawMode === 'audio-isolation' || rawMode === 'audio_isolation') ? 'isolate'
      : rawMode;

    const clients = agent?.llmProvider?.getClients?.() || {};

    // Resolve `voice` against the local registry: when the agent passes a
    // cloned voice (by name, our local id, OR the provider's own voice id)
    // we substitute the provider's actual voiceId before the TTS call.
    // Built-in presets ("alloy"/"nova"/"Wise_Woman"/…) don't match a
    // registry entry and pass through unchanged.
    //
    // Model handling: a provider voiceId is PROVIDER-scoped (any of that
    // provider's TTS models can speak it), NOT model-scoped. The slug that
    // MINTED the clone is a *voice-clone* model, which is NOT a TTS model —
    // locking the TTS call to it makes the gateway reject the request
    // ("not in audio_tts"). So we KEEP the agent's chosen TTS model as long
    // as it lives under the same provider namespace as the voice; we only
    // step in (with a clear error) when the agent picked a TTS model from a
    // DIFFERENT provider, where the voiceId simply won't resolve.
    let voiceOverride = null;
    let voiceDisplay = null; // friendly cloned-voice NAME for metadata (never the provider id)
    const modelOverride = action.model;
    if ((mode === 'speech' || mode === 'voice-change') && typeof action.voice === 'string' && action.voice.trim()) {
      const cloned = findVoice(action.voice);
      if (cloned) {
        voiceOverride = cloned.providerVoiceId;
        voiceDisplay = cloned.name;
        const voiceNs = _providerNamespace(cloned.modelSlug);
        const modelNs = _providerNamespace(modelOverride);
        if (voiceNs && modelNs && voiceNs !== modelNs) {
          return {
            success: false,
            error:
              `The cloned voice "${cloned.name}" was minted by provider "${voiceNs}"; its voice id only ` +
              `resolves within that provider. Pick a TTS (audio_tts) model under "${voiceNs}" for the ` +
              `"model" param and retry (you chose "${modelOverride}").`,
          };
        }
        channel.log(
          'audio',
          `generate_audio: resolved voice="${action.voice}" → providerVoiceId=${cloned.providerVoiceId} (keeping TTS model="${modelOverride}")`,
        );
      }
    }

    let resolved;
    try {
      resolved = resolveModel({ type: 'audio', clients, model: modelOverride });
    } catch (err) {
      return { success: false, error: err.message };
    }

    const instance = resolved.instance;

    // Pipe fal-status updates from the audio submit+poll loop straight
    // to the chat banner. The banner wrapper (action-registry) sets
    // _emitMediaStatus on the action; absent for nested calls or tools
    // run outside the GUI, in which case we no-op.
    const _onStatus = typeof action._emitMediaStatus === 'function'
      ? (info) => action._emitMediaStatus(info)
      : undefined;

    // Cost consent is handled UP FRONT by the media banner wrapper
    // (action-registry.js → preflightMediaCost), before the banner and any
    // request — so by this point the user has already approved. (transcribe is
    // exempt there too, since it's speech-to-text, not generation.)

    // ── Speech mode (TTS) ─────────────────────────────────────────────
    if (mode === 'speech') {
      const text = action.text;
      if (!text) throw new Error('generate_audio: "text" is required for speech mode');

      const voice = voiceOverride || action.voice || 'alloy';
      const outputFormat = action.outputFormat || 'mp3';
      const speed = action.speed || 1.0;

      // A voice SAMPLE for a picker (`preview: true`): cached on disk by
      // model + voice + line, never a project creation. Replaying it, in this
      // session or a later one, costs nothing.
      let previewPath = null;
      if (action.preview === true) {
        const { createHash } = await import('crypto');
        const key = createHash('sha1').update(`${resolved.model}|${voice}|${text}|${action.language || ''}`).digest('hex').slice(0, 20);
        previewPath = path.join(os.homedir(), '.koi', 'cache', 'voice-previews', `${key}.${outputFormat}`);
        if (fs.existsSync(previewPath) && fs.statSync(previewPath).size > 0) {
          return { success: true, mode: 'speech', savedTo: previewPath, cached: true };
        }
      }

      channel.log('audio', `generate_audio (speech): ${resolved.provider}/${resolved.model}, voice=${voice}, format=${outputFormat}, speed=${speed}, chars=${text.length}, text="${(action.text || '').substring(0, 100)}...", saveTo=${action.saveTo || 'default'}`);

      const result = await instance.speech(text, {
        ...(action.extraParams || action.extra_params ? { extraParams: action.extraParams || action.extra_params } : {}),
        voice,
        outputFormat,
        speed,
        // Forward optional voice-acting modifiers — MiniMax / ElevenLabs
        // honour them via their respective adapters, OpenAI ignores them.
        ...(action.language ? { language: action.language } : {}),
        ...(action.emotion ? { emotion: action.emotion } : {}),
        ...(typeof action.pitch === 'number' ? { pitch: action.pitch } : {}),
        ...(typeof action.volume === 'number' ? { volume: action.volume } : {}),
        ...(action.extra ? { extra: action.extra } : {}),
        ...(_onStatus ? { onStatus: _onStatus } : {}),
      });

      if (previewPath) {
        fs.mkdirSync(path.dirname(previewPath), { recursive: true });
        fs.writeFileSync(previewPath, result.audio);
        return { success: true, mode: 'speech', savedTo: previewPath, format: result.format, fileSize: result.audio.length };
      }

      // Save to disk. saveTo is OPTIONAL: the ORIGINAL always lands in
      // <project>/audio (the creations drawer indexes it); when a saveTo IS
      // given, an extra export COPY is placed there. MCP media tools never
      // pass saveTo, so REQUIRING it broke every generate_audio call through
      // the MCP bridge — hence the fallback auto-name here.
      const requestedSaveTo = action.saveTo ? path.resolve(action.saveTo) : null;
      const savePath = path.join(docDir('audio'),
        requestedSaveTo ? path.basename(requestedSaveTo) : `speech-${Date.now()}.${outputFormat}`);
      fs.mkdirSync(path.dirname(savePath), { recursive: true });
      fs.writeFileSync(savePath, result.audio);
      const exportedTo = requestedSaveTo ? exportMediaCopy(savePath, requestedSaveTo, { logTag: 'audio' }) : null;

      channel.log('audio', `Saved: ${savePath} (${result.audio.length} bytes)`);

      try {
        const { saveGeneratedAudio } = await import('../../state/media-library.js');
        await saveGeneratedAudio(savePath, {
          mode: 'speech',
          // The spoken TEXT is the one and only content field — no `prompt`
          // mirror (it painted the same paragraph twice in the Info panel).
          text,
          // Friendly voice for the panel: the cloned voice's registered NAME
          // (what the user asked for), never the provider's opaque id — that
          // one travels separately as providerVoiceId.
          voice: voiceDisplay || voice,
          ...(voiceOverride ? { providerVoiceId: voiceOverride } : {}),
          outputFormat: result.format || outputFormat,
          speed,
          ...(action.language ? { language: action.language } : {}),
          ...(action.emotion ? { emotion: action.emotion } : {}),
          ...(typeof action.pitch === 'number' ? { pitch: action.pitch } : {}),
          ...(typeof action.volume === 'number' ? { volume: action.volume } : {}),
          provider: resolved.provider,
          model: result?.model || resolved.model,
          fileSize: result.audio.length,
          ...(typeof result?.creditsCost === 'number' ? { creditsCost: result.creditsCost } : {}),
          ...(typeof result?.providerRequestId === 'string' ? { providerRequestId: result.providerRequestId } : {}),
          summary: typeof action.summary === 'string' ? action.summary : undefined,
        }, agent?.llmProvider || null);
        channel.log('audio', `Saved to media library: ${savePath}`);
      } catch (mlErr) {
        channel.log('audio', `Media library save failed (non-fatal): ${mlErr.message}`);
      }

      return {
        success: true,
        provider: resolved.provider,
        model: resolved.model,
        mode: 'speech',
        savedTo: savePath,
        ...(exportedTo ? { exportedTo } : {}),
        format: result.format,
        fileSize: result.audio.length,
        usage: result.usage,
      };
    }

    // ── Voice change (speech→speech: same performance, another voice) ──
    if (mode === 'voice-change' || mode === 'isolate') {
      const isolate = mode === 'isolate';
      const inputFile = action.audioFile;
      if (!inputFile) throw new Error(`generate_audio: "audioFile" is required for ${mode} mode (the recording to process)`);
      if (!isolate && !action.voice) throw new Error('generate_audio: "voice" is required for voice-change mode');
      if (typeof instance.changeVoice !== 'function') {
        return {
          success: false,
          error: 'Voice change and audio isolation are only available when signed in (gateway mode).',
          provider: resolved.provider,
        };
      }
      const src = path.resolve(inputFile);
      if (!fs.existsSync(src)) return { success: false, error: `generate_audio: audioFile not found: ${src}` };
      const voice = isolate ? undefined : (voiceOverride || action.voice);
      channel.log('audio', `generate_audio (${mode}): ${resolved.provider}/${resolved.model}${isolate ? '' : `, voice=${voice}`}, src=${src}`);
      // A video (a clip's sound can be its video's own track): send its audio.
      const fromVideo = _TRANSCRIBE_VIDEO_EXTS.includes(path.extname(src).toLowerCase());
      const sendPath = fromVideo ? await _extractAudioFull(src) : src;
      let result;
      try {
        result = await instance.changeVoice(fs.readFileSync(sendPath), {
          ...(voice ? { voice } : {}),
          ...(isolate ? { isolate: true } : {}),
          sourceFilename: path.basename(sendPath),
          ...(typeof action.seed === 'number' ? { seed: action.seed } : {}),
          ...(action.extraParams || action.extra_params ? { extraParams: action.extraParams || action.extra_params } : {}),
          ...(_onStatus ? { onStatus: _onStatus } : {}),
        });
      } catch (err) {
        channel.log('audio', `generate_audio (${mode}) failed: ${err?.message || err}`);
        throw err;
      } finally {
        if (fromVideo) { try { fs.unlinkSync(sendPath); } catch {} }
      }
      const fmt = result.format || 'mp3';
      const requestedSaveTo = action.saveTo ? path.resolve(action.saveTo) : null;
      const savePath = path.join(docDir('audio'),
        requestedSaveTo ? path.basename(requestedSaveTo) : `${isolate ? 'isolated' : 'voice'}-${Date.now()}.${fmt}`);
      fs.mkdirSync(path.dirname(savePath), { recursive: true });
      fs.writeFileSync(savePath, result.audio);
      const exportedTo = requestedSaveTo ? exportMediaCopy(savePath, requestedSaveTo, { logTag: 'audio' }) : null;
      channel.log('audio', `Saved: ${savePath} (${result.audio.length} bytes)`);
      try {
        const { saveGeneratedAudio } = await import('../../state/media-library.js');
        await saveGeneratedAudio(savePath, {
          mode,
          ...(voice ? { voice: voiceDisplay || voice } : {}),
          ...(voiceOverride ? { providerVoiceId: voiceOverride } : {}),
          sourceFile: src,
          ...(action.extraParams || action.extra_params ? { extraParams: action.extraParams || action.extra_params } : {}),
          outputFormat: fmt,
          provider: resolved.provider,
          model: result?.model || resolved.model,
          fileSize: result.audio.length,
          ...(typeof result?.creditsCost === 'number' ? { creditsCost: result.creditsCost } : {}),
          summary: typeof action.summary === 'string' ? action.summary : undefined,
        }, agent?.llmProvider || null);
      } catch (mlErr) {
        channel.log('audio', `Media library save failed (non-fatal): ${mlErr.message}`);
      }
      return {
        success: true,
        provider: resolved.provider,
        model: resolved.model,
        mode,
        savedTo: savePath,
        ...(exportedTo ? { exportedTo } : {}),
        format: fmt,
        fileSize: result.audio.length,
      };
    }

    // ── SFX mode (text→sound-effect, optionally video-conditioned) ────
    if (mode === 'sfx') {
      const prompt = action.prompt || action.text;
      if (!prompt) throw new Error('generate_audio: "prompt" is required for sfx mode');
      if (typeof instance.sfx !== 'function') {
        return {
          success: false,
          error: 'Sound-effect generation is only available when signed in (gateway mode). The current audio provider does not expose sfx().',
          provider: resolved.provider,
        };
      }

      // Guard: when a reference video is provided, the agent MUST have
      // visually inspected it (via read_file) before getting here, so the
      // prompt is grounded in what's on-screen rather than a guess from
      // the filename. Applies regardless of whether the selected audio
      // model is video-conditioned — the text-only fallback never sees
      // frames, and even mmaudio-v2 needs a specific prompt to know
      // which sounds to emphasise. See _require-video-seen.js for the
      // full rationale.
      if (action.videoFile) {
        const { requireVideoSeen } = await import('../_require-video-seen.js');
        const _videoGuard = requireVideoSeen('generate_audio', action.videoFile, agent);
        if (_videoGuard) return _videoGuard;
      }

      // Upload reference video FIRST. Threading the resulting URL into the
      // router (`hasVideoRef: true`) is what steers the picker to a video-
      // conditioned model (e.g. mmaudio-v2) instead of a text-only one.
      // We do the upload here rather than in instance.sfx() so callers
      // see a clean failure mode if the file is missing / unreadable
      // before the (slow) inference call kicks off.
      let videoUrl;
      if (action.videoFile) {
        videoUrl = await _uploadVideoRef(action.videoFile);
        if (!videoUrl) {
          return {
            success: false,
            error: `generate_audio: failed to upload reference video "${action.videoFile}". Check the path and that fal storage is reachable.`,
          };
        }
      }

      const outputFormat = action.outputFormat || 'mp3';
      channel.log(
        'audio',
        `generate_audio (sfx): ${resolved.provider}/${resolved.model}, format=${outputFormat}, ` +
        `duration=${action.durationSeconds ?? '-'}s, prompt="${String(prompt).substring(0, 100)}", ` +
        `saveTo=${action.saveTo}${videoUrl ? ` (video-conditioned)` : ''}`,
      );

      const result = await instance.sfx(prompt, {
        ...(action.extraParams || action.extra_params ? { extraParams: action.extraParams || action.extra_params } : {}),
        outputFormat,
        ...(typeof action.durationSeconds === 'number' ? { durationSeconds: action.durationSeconds } : {}),
        ...(typeof action.promptInfluence === 'number' ? { promptInfluence: action.promptInfluence } : {}),
        ...(typeof action.loop === 'boolean' ? { loop: action.loop } : {}),
        ...(typeof action.seed === 'number' ? { seed: action.seed } : {}),
        ...(videoUrl ? { videoUrl } : {}),
        ...(action.label ? { label: action.label } : {}),
        ...(action.extra ? { extra: action.extra } : {}),
        ...(_onStatus ? { onStatus: _onStatus } : {}),
      });

      // saveTo is OPTIONAL: the ORIGINAL always lands in <project>/audio (drawer
      // indexes it); a saveTo, when given, gets an extra export COPY. MCP
      // media tools don't pass saveTo, so requiring it broke the MCP path.
      const requestedSaveTo = action.saveTo ? path.resolve(action.saveTo) : null;
      const savePath = path.join(docDir('audio'),
        requestedSaveTo ? path.basename(requestedSaveTo) : `sfx-${Date.now()}.${action.outputFormat || 'mp3'}`);
      fs.mkdirSync(path.dirname(savePath), { recursive: true });
      fs.writeFileSync(savePath, result.audio);
      const exportedTo = requestedSaveTo ? exportMediaCopy(savePath, requestedSaveTo, { logTag: 'audio' }) : null;
      channel.log('audio', `Saved: ${savePath} (${result.audio.length} bytes)`);

      try {
        const { saveGeneratedAudio } = await import('../../state/media-library.js');
        await saveGeneratedAudio(savePath, {
          mode: 'sfx',
          prompt,
          outputFormat: result.format || outputFormat,
          ...(typeof action.durationSeconds === 'number' ? { durationSeconds: action.durationSeconds } : {}),
          ...(typeof action.promptInfluence === 'number' ? { promptInfluence: action.promptInfluence } : {}),
          ...(typeof action.loop === 'boolean' ? { loop: action.loop } : {}),
          ...(typeof action.seed === 'number' ? { seed: action.seed } : {}),
          ...(action.videoFile ? { videoFile: action.videoFile } : {}),
          ...(videoUrl ? { videoConditioned: true } : {}),
          provider: resolved.provider,
          model: result?.model || resolved.model,
          fileSize: result.audio.length,
          ...(typeof result?.creditsCost === 'number' ? { creditsCost: result.creditsCost } : {}),
          ...(typeof result?.providerRequestId === 'string' ? { providerRequestId: result.providerRequestId } : {}),
          summary: typeof action.summary === 'string' ? action.summary : undefined,
        }, agent?.llmProvider || null);
        channel.log('audio', `Saved to media library: ${savePath}`);
      } catch (mlErr) {
        channel.log('audio', `Media library save failed (non-fatal): ${mlErr.message}`);
      }

      return {
        success: true,
        provider: resolved.provider,
        model: resolved.model,
        mode: 'sfx',
        savedTo: savePath,
        ...(exportedTo ? { exportedTo } : {}),
        format: result.format,
        fileSize: result.audio.length,
        usage: result.usage,
      };
    }

    // ── Music mode (text→music track / score / backing) ───────────────
    // Text-only: no video conditioning. For Foley / SFX synchronised to
    // a clip use mode='sfx' with a videoFile (mmaudio-v2) — that's the
    // path that watches the source frames.
    if (mode === 'music') {
      const prompt = action.prompt || action.text;
      if (!prompt) throw new Error('generate_audio: "prompt" is required for music mode');
      // saveTo is OPTIONAL (like speech/sfx): the original always lands in
      // <project>/audio (see below). The MCP path never passes saveTo, so
      // REQUIRING it here broke every music call through MCP.
      if (typeof instance.music !== 'function') {
        return {
          success: false,
          error: 'Music generation is only available when signed in (gateway mode). The current audio provider does not expose music().',
          provider: resolved.provider,
        };
      }

      const outputFormat = action.outputFormat || 'mp3';
      channel.log(
        'audio',
        `generate_audio (music): ${resolved.provider}/${resolved.model}, format=${outputFormat}, ` +
        `duration=${action.durationSeconds ?? '-'}s, prompt="${String(prompt).substring(0, 100)}", saveTo=${action.saveTo || 'default'}`,
      );

      const result = await instance.music(prompt, {
        ...(action.extraParams || action.extra_params ? { extraParams: action.extraParams || action.extra_params } : {}),
        outputFormat,
        ...(typeof action.durationSeconds === 'number' ? { durationSeconds: action.durationSeconds } : {}),
        ...(typeof action.seed === 'number' ? { seed: action.seed } : {}),
        ...(action.label ? { label: action.label } : {}),
        ...(action.extra ? { extra: action.extra } : {}),
        ...(_onStatus ? { onStatus: _onStatus } : {}),
      });

      // saveTo is OPTIONAL: the ORIGINAL always lands in <project>/audio (drawer
      // indexes it); a saveTo, when given, gets an extra export COPY. MCP
      // media tools don't pass saveTo, so requiring it broke the MCP path.
      const requestedSaveTo = action.saveTo ? path.resolve(action.saveTo) : null;
      const savePath = path.join(docDir('audio'),
        requestedSaveTo ? path.basename(requestedSaveTo) : `music-${Date.now()}.${outputFormat}`);
      fs.mkdirSync(path.dirname(savePath), { recursive: true });
      fs.writeFileSync(savePath, result.audio);
      const exportedTo = requestedSaveTo ? exportMediaCopy(savePath, requestedSaveTo, { logTag: 'audio' }) : null;
      channel.log('audio', `Saved: ${savePath} (${result.audio.length} bytes)`);

      try {
        const { saveGeneratedAudio } = await import('../../state/media-library.js');
        await saveGeneratedAudio(savePath, {
          mode: 'music',
          prompt,
          outputFormat: result.format || outputFormat,
          ...(typeof action.durationSeconds === 'number' ? { durationSeconds: action.durationSeconds } : {}),
          ...(typeof action.seed === 'number' ? { seed: action.seed } : {}),
          provider: resolved.provider,
          model: result?.model || resolved.model,
          fileSize: result.audio.length,
          ...(typeof result?.creditsCost === 'number' ? { creditsCost: result.creditsCost } : {}),
          ...(typeof result?.providerRequestId === 'string' ? { providerRequestId: result.providerRequestId } : {}),
          summary: typeof action.summary === 'string' ? action.summary : undefined,
        }, agent?.llmProvider || null);
        channel.log('audio', `Saved to media library: ${savePath}`);
      } catch (mlErr) {
        channel.log('audio', `Media library save failed (non-fatal): ${mlErr.message}`);
      }

      return {
        success: true,
        provider: resolved.provider,
        model: resolved.model,
        mode: 'music',
        savedTo: savePath,
        ...(exportedTo ? { exportedTo } : {}),
        format: result.format,
        fileSize: result.audio.length,
        usage: result.usage,
      };
    }

    // ── Transcribe mode (STT) ─────────────────────────────────────────
    if (mode === 'transcribe') {
      // Accept an audio OR a video file (agents pass the source clip directly).
      const inputFile = action.audioFile || action.videoFile;
      if (!inputFile) throw new Error('generate_audio: "audioFile" is required for transcribe mode (an audio or video path)');

      const resolvedPath = path.resolve(inputFile);
      if (!fs.existsSync(resolvedPath)) {
        return { success: false, error: `File not found: ${inputFile}` };
      }

      // A video → extract its audio stream first (Whisper wants audio bytes).
      const isVideo = _TRANSCRIBE_VIDEO_EXTS.includes(path.extname(resolvedPath).toLowerCase());
      let transcribeSrc = resolvedPath;
      let tmpAudio = null;
      if (isVideo) {
        channel.log('audio', `generate_audio (transcribe): extracting audio from video ${path.basename(resolvedPath)}`);
        tmpAudio = await _extractAudioForTranscribe(resolvedPath);
        transcribeSrc = tmpAudio;
      }

      channel.log('audio', `generate_audio (transcribe): ${resolved.provider}, file=${path.basename(transcribeSrc)}`);

      try {
        // Pass a BUFFER (not a stream): the gateway rejects non-Buffer input.
        const audioBuf = fs.readFileSync(transcribeSrc);
        const result = await instance.transcribe(audioBuf, {
          language: action.language,
          sampleFilename: path.basename(transcribeSrc),
        });

        return {
          success: true,
          provider: resolved.provider,
          model: result.model || resolved.model,
          mode: 'transcribe',
          text: result.text,
          // Timestamped segments [{ start, end, text }] when the ASR returns
          // them (Whisper/Wizper do) — this is what makes precise, on-the-pause
          // cutting possible instead of eyeballing.
          segments: result.segments,
          language: result.language,
          usage: result.usage,
        };
      } finally {
        if (tmpAudio) { try { fs.unlinkSync(tmpAudio); } catch { /* best-effort temp cleanup */ } }
      }
    }

    throw new Error(`generate_audio: unknown mode "${mode}" — use "speech", "transcribe", "sfx", "music" "voice-change" or "isolate"`);
  }
};

import asyncCapable from '../_async-capable.js';
import { formatModelCatalog } from './_format-model-catalog.js';

import { docDir } from '../../state/doc-root.js';
// Wrap FIRST so the catalog refresh below mutates the registered object.
// asyncCapable spreads a fresh schema/description, so any in-place edit to
// the source `generateAudioAction` would land on a copy nobody reads.
const wrappedAction = asyncCapable(generateAudioAction);

// Fire-and-forget: rewrite the tool schema from the backend's active audio
// model set so the agent only ever sees parameters the backend can serve.
//
// Exposed as `_descriptionReady` so `get_tool_info` can await the rewrite
// before reading the description (otherwise the first lookup hits the
// static fallback before the catalog has populated the enums).
wrappedAction._descriptionReady = fetchMediaCapabilities('audio').then((caps) => {
  if (!caps) return;
  const props = wrappedAction.schema.properties;

  // mode: restrict to whichever audio kinds the backend actually serves.
  if (Array.isArray(caps.kinds) && caps.kinds.length) {
    props.mode = {
      type: 'string',
      enum: caps.kinds,
      description: `Mode: ${caps.kinds.map((k) => `"${k}"`).join(', ')}.`,
    };
  } else {
    delete props.mode;
  }

  if (!caps.anyTts) {
    delete props.text;
    delete props.speed;
    delete props.voice;
    delete props.emotion;
    delete props.pitch;
    delete props.volume;
  } else if (!caps.anyVoiceSelect) {
    delete props.voice;
  }

  if (!caps.anyTranscribe) {
    delete props.audioFile;
  }
  if (!caps.anyTts && !caps.anyTranscribe) {
    delete props.language;
  }

  if (!caps.anySfx) {
    delete props.prompt;
    delete props.durationSeconds;
    delete props.promptInfluence;
    delete props.seed;
  }

  // saveTo / outputFormat are shared between speech and sfx — only
  // strip them if NEITHER is available.
  if (!caps.anyTts && !caps.anySfx) {
    delete props.saveTo;
    delete props.outputFormat;
  }

  // `label` is no longer an INPUT parameter — the agent picks the model
  // directly; per-model labels are shown in the Catalog table for context
  // only. Never advertise it on the schema.
  delete props.label;

  // Append the active-models catalog so the agent can see — for the same
  // tool — which models cover tts, transcribe, sfx, voice_clone, music
  // and what each one's per-model knobs are.
  const catalog = formatModelCatalog(caps.models);
  if (catalog) wrappedAction.description += catalog;
}).catch(() => {});

export default wrappedAction;
