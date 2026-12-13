/**
 * add_story_shot3d — the timeline's "Add a video" on a story montage: a new
 * shot at the end of the story, with its own 3D straight away (a predefined
 * set: an open floor to the horizon, and one camera at eye height), laid on
 * the montage. Nothing is invented: no characters, no action; the user or
 * the agent fills it in later. GUI-driven, hidden from the agent.
 */

import fs from 'node:fs';
import { storyboardPath } from './_store.js';
import { ensureStoryTimeline, findStoryTimeline } from './_story-timeline.js';
import { getTimeline, lastCanvas } from '../../state/timelines.js';
import { readDocJson, stringifyDocJson } from '../../state/project-paths.js';
import saveScene3d from './save-scene3d.js';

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
    if (!sb.scenes.length) sb.scenes.push({ id: _mint('sc', sceneIds), title: '', shots: [] });
    const sbScene = sb.scenes[sb.scenes.length - 1];
    if (!Array.isArray(sbScene.shots)) sbScene.shots = [];
    const number = sb.scenes.reduce((n, s) => n + (s?.shots?.length || 0), 0) + 1;
    const sbShot = { id: _mint('sh', shotIds), number, duration: durationMs / 1000, script: '' };
    sbScene.shots.push(sbShot);
    const tmp = `${fp}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, stringifyDocJson(sb, fp) + '\n', 'utf8');
    fs.renameSync(tmp, fp);
    try {
      const { saveStoryboardEntry } = await import('../../state/media-library.js');
      await saveStoryboardEntry(fp, sb, null, {});
    } catch { /* the file is the record; the index catches up */ }

    // 2. Its 3D: the predefined set and one camera, in the montage's shape.
    const tlId = findStoryTimeline(sbId);
    const st = (tlId && getTimeline(tlId)?.settings) || {};
    const canvas = (st.projectWidth ?? st.width) > 0 ? st : lastCanvas();
    const w = Number(canvas.projectWidth ?? canvas.width) || 1920;
    const h = Number(canvas.projectHeight ?? canvas.height) || 1080;
    const scene = {
      name: `${sb.name || 'Story'} · ${number}`,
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
    const { timelineId } = ensureStoryTimeline(sbId);
    return { success: true, storyboardShotId: sbShot.id, sceneId: res.scene.id, timelineId };
  },
};
