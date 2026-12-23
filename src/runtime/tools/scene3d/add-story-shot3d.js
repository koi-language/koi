/**
 * add_story_shot3d — the timeline's "Add a video" on a story montage: a new
 * shot at the end of the story, with its 3D straight away, laid on the
 * montage. It continues the last shot's 3D (same set and cast, one more
 * camera starting where the last one ended); a story with no 3D yet gets a
 * predefined set (an open floor to the horizon, one camera at eye height). Nothing is invented: no characters, no action; the user or
 * the agent fills it in later. GUI-driven, hidden from the agent.
 */

import fs from 'node:fs';
import { storyboardPath } from './_store.js';
import { ensureStoryTimeline, findStoryTimeline, sequenceIdOfScene } from './_story-timeline.js';
import { getTimeline, lastCanvas } from '../../state/timelines.js';
import { readDocJson, stringifyDocJson } from '../../state/project-paths.js';
import saveScene3d from './save-scene3d.js';
import updateScene3d from './update-scene3d.js';
import { listScenes, readScene } from './_store.js';

const _isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

const _ASPECTS = { '16:9': 16 / 9, '9:16': 9 / 16, '1:1': 1, '4:5': 4 / 5, '4:3': 4 / 3, '3:4': 3 / 4, '21:9': 21 / 9, '2.39:1': 2.39 };
function _nearestAspect(r) {
  let best = '16:9';
  for (const [k, v] of Object.entries(_ASPECTS)) if (Math.abs(Math.log(v / r)) < Math.abs(Math.log(_ASPECTS[best] / r))) best = k;
  return best;
}

function _mint(prefix, taken) {
  for (let i = 1; ; i++) if (!taken.has(`${prefix}${i}`)) return `${prefix}${i}`;
}

export default {
  type: 'add_story_shot3d',
  intent: 'add_story_shot3d',
  hidden: true,
  description: 'GUI: add a blank shot (open floor + one eye-height camera) at the end of a story, with its 3D, on its montage.',
  permission: 'write',

  schema: {
    type: 'object',
    properties: {
      storyboardId: { type: 'string' },
      durationMs: { type: 'number' },
      ifEmpty: { type: 'boolean' },
      // The story's Explorer: a NEW sequence (its own place, so its own open
      // floor) at the end, named so; or one more shot in a given sequence.
      newSceneTitle: { type: 'string' },
      storyboardSceneId: { type: 'string' },
      // With newSceneTitle: the story sequence (a group of scenes, the
      // story's `sequences`) the new scene joins, placed after its last scene.
      sequenceId: { type: 'string' },
    },
    required: ['storyboardId'],
  },

  async execute(params) {
    const sbId = String(params?.storyboardId || '').trim();
    const fp = storyboardPath(sbId);
    if (!sbId || !fs.existsSync(fp)) return { success: false, error: `add_story_shot3d: no story "${sbId}".` };
    let sb;
    try { sb = readDocJson(fp); } catch (e) { return { success: false, error: `add_story_shot3d: ${e.message}` }; }
    if (!_isObj(sb)) return { success: false, error: 'add_story_shot3d: unreadable story.' };
    const durationMs = Math.max(1000, Math.round(Number(params.durationMs) || 5000));

    // 1. The story: a new shot at the end of its last scene (a first scene
    //    when it has none). Numbers run across the whole story.
    if (!Array.isArray(sb.scenes)) sb.scenes = [];
    // Seeding a new story's first shot: only when it really has none (the GUI
    // may ask while the file is still being read).
    if (params.ifEmpty === true && sb.scenes.some((sc) => (sc?.shots || []).length)) {
      return { success: true, skipped: true };
    }
    const sceneIds = new Set(sb.scenes.map((s) => s?.id).filter(Boolean));
    const shotIds = new Set(sb.scenes.flatMap((s) => (s?.shots || []).map((x) => x?.id)).filter(Boolean));
    // The 3D of the clip the new one follows: the last 3D clip on the
    // montage (what the user sees right before "Add a video"), else the 3D
    // of the story's last shot still in the montage. The new shot is one
    // more camera in that same set (same place, same cast, the clock going on).
    let host = null;
    const newTitle = typeof params.newSceneTitle === 'string' ? params.newSceneTitle.trim() : '';
    const inScene = !newTitle && typeof params.storyboardSceneId === 'string'
      ? sb.scenes.find((sc) => sc?.id === params.storyboardSceneId) || null
      : null;
    if (params.storyboardSceneId && !newTitle && !inScene) {
      return { success: false, error: `add_story_shot3d: no sequence "${params.storyboardSceneId}" in the story.` };
    }
    if (newTitle) {
      // A new sequence is a new place: no host, the predefined set (2b).
    } else if (inScene) {
      // That sequence's 3D: the scene its last shot in the montage plays in.
      const ids = new Set((inScene.shots || []).map((x) => x?.id).filter(Boolean));
      const scenes = listScenes().filter((m) => m.storyboard?.id === sbId).map((m) => readScene(m.id)).filter(Boolean);
      host = scenes.find((s3) => s3.storyboard?.sceneId === inScene.id
          && (s3.shots || []).some((x) => ids.has(x?.storyboardShotId) && x.inMontage !== false))
        || scenes.find((s3) => (s3.shots || []).some((x) => ids.has(x?.storyboardShotId) && x.inMontage !== false))
        // The sequence's world names this scene (it has no 3D shot yet).
        || scenes.find((s3) => Array.isArray(s3.storyboard?.sceneIds) && s3.storyboard.sceneIds.includes(inScene.id))
        || null;
    } else try {
      const tl0 = getTimeline(findStoryTimeline(sbId));
      const last3d = (tl0?.clips || [])
        .filter((c) => c?.track === 'V1' && c.scene3d?.sceneId)
        .sort((a, b) => (a.startMs + a.durationMs) - (b.startMs + b.durationMs))
        .at(-1);
      if (last3d) host = readScene(last3d.scene3d.sceneId);
    } catch { /* no montage yet */ }
    if (!host && !newTitle && !inScene) {
      const order = sb.scenes.flatMap((sc) => (sc?.shots || []).map((x) => x?.id)).filter(Boolean).reverse();
      const scenes = listScenes().filter((m) => m.storyboard?.id === sbId).map((m) => readScene(m.id)).filter(Boolean);
      for (const id of order) {
        host = scenes.find((s3) => (s3.shots || []).some((x) => x?.storyboardShotId === id && x.inMontage !== false)) || null;
        if (host) break;
      }
    }
    if (newTitle) {
      const fresh = { id: _mint('sc', sceneIds), title: newTitle, shots: [] };
      const seq = typeof params.sequenceId === 'string' && Array.isArray(sb.sequences)
        ? sb.sequences.find((q) => q?.id === params.sequenceId) : null;
      if (seq) {
        if (!Array.isArray(seq.sceneIds)) seq.sceneIds = [];
        const mine = new Set(seq.sceneIds);
        let at = -1;
        sb.scenes.forEach((sc, i) => { if (mine.has(sc?.id)) at = i; });
        if (at < 0) {
          // An empty sequence: after the last scene of the sequences before it.
          const before = new Set(sb.sequences.slice(0, sb.sequences.indexOf(seq)).flatMap((q) => q?.sceneIds || []));
          sb.scenes.forEach((sc, i) => { if (before.has(sc?.id)) at = i; });
        }
        sb.scenes.splice(at + 1, 0, fresh);
        seq.sceneIds.push(fresh.id);
      } else {
        sb.scenes.push(fresh);
      }
    }
    else if (!sb.scenes.length) sb.scenes.push({ id: _mint('sc', sceneIds), title: '', shots: [] });
    // The sequence asked for, else the story scene of that 3D (the same
    // place), else the last one.
    const sbScene = newTitle ? sb.scenes.find((sc) => sc?.title === newTitle && !(sc.shots || []).length && !sceneIds.has(sc.id))
      : inScene || (host && sb.scenes.find((sc) => sc?.id === host.storyboard?.sceneId)) || sb.scenes[sb.scenes.length - 1];
    if (!Array.isArray(sbScene.shots)) sbScene.shots = [];
    const sbShot = { id: _mint('sh', shotIds), number: 0, duration: durationMs / 1000, script: '' };
    sbScene.shots.push(sbShot);
    // Numbers run across the whole story, in order: a shot added to an
    // earlier sequence moves the later ones up by one.
    let n = 0;
    for (const sc of sb.scenes) for (const x of sc?.shots || []) if (x && typeof x === 'object') x.number = ++n;
    const number = sbShot.number;
    const tmp = `${fp}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, stringifyDocJson(sb, fp) + '\n', 'utf8');
    fs.renameSync(tmp, fp);
    try {
      const { saveStoryboardEntry } = await import('../../state/media-library.js');
      await saveStoryboardEntry(fp, sb, null, {});
    } catch { /* the file is the record; the index catches up */ }

    // 2a. Its 3D, in the same set: a new camera that picks up where the
    //     last one ended (its final pose), watching the next moment.
    if (host) {
      const last = [...host.shots].sort((a, b) => (a.startMs + a.durationMs) - (b.startMs + b.durationMs)).at(-1);
      const cam = last?.camera || {};
      const keys = Array.isArray(cam.keyframes) ? cam.keyframes : [];
      const end = keys.length ? keys.at(-1) : cam;
      const camera = {
        position: end.position || cam.position || [0, -7, 1.6],
        target: end.target || cam.target || [0, 0, 1.3],
        lens: Number(end.lens || cam.lens) || 35,
      };
      const id3 = _mint('s', new Set(host.shots.map((x) => x.id)));
      const startMs = last ? last.startMs + last.durationMs : 0;
      const up = await updateScene3d.execute({
        id: host.id,
        addShots: [{ id: id3, startMs, durationMs, storyboardShotId: sbShot.id, camera }],
      });
      if (up?.success === false) return { success: false, error: up.error || 'add_story_shot3d: the 3D could not be updated.' };
      const { timelineId } = ensureStoryTimeline(sbId, { sequenceId: sequenceIdOfScene(sbId, sbScene.id) });
      return { success: true, storyboardShotId: sbShot.id, sceneId: host.id, shotId: id3, timelineId };
    }

    // 2b. A story with no 3D yet: the predefined set and one camera, in the
    //     montage's shape.
    const tlId = findStoryTimeline(sbId);
    const st = (tlId && getTimeline(tlId)?.settings) || {};
    const canvas = (st.projectWidth ?? st.width) > 0 ? st : lastCanvas();
    const w = Number(canvas.projectWidth ?? canvas.width) || 1920;
    const h = Number(canvas.projectHeight ?? canvas.height) || 1080;
    const scene = {
      name: newTitle || `${sb.name || 'Story'} · ${number}`,
      storyboard: { id: sbId, sceneId: sbScene.id },
      // The montage's shape, as the nearest 3D aspect (the 3D picks its own
      // preview size from it).
      aspect: _nearestAspect(w / h),
      // An open floor to the horizon, not a room.
      set: { type: 'empty', size: [12, 12, 4], props: [] },
      characters: [],
      shots: [{
        id: 's1',
        startMs: 0,
        durationMs,
        storyboardShotId: sbShot.id,
        camera: { position: [0, -7, 1.6], target: [0, 0, 1.3], lens: 35 },
      }],
    };
    const res = await saveScene3d.execute({ scene });
    if (!res?.scene?.id) return { success: false, error: res?.error || 'add_story_shot3d: the 3D could not be saved.' };

    // 3. On the montage, in story order (the new shot is the last one).
    const { timelineId } = ensureStoryTimeline(sbId, { sequenceId: sequenceIdOfScene(sbId, sbScene.id) });
    return { success: true, storyboardShotId: sbShot.id, sceneId: res.scene.id, timelineId };
  },
};
