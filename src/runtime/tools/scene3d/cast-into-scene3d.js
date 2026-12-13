/**
 * cast_into_scene3d — an actor added to a story's cast by hand appears on its
 * blank 3D sets at once: every 3D scene of the story whose shots carry no
 * script or action yet (a set made with "Add a video", or a neutral block)
 * gets the figure, standing in front of the camera. Scenes the script already
 * staged are left to the agent, which places people where the story says.
 * GUI-driven, hidden from the agent.
 */

import fs from 'node:fs';
import { listScenes, readScene, storyboardPath } from './_store.js';
import { readDocJson } from '../../state/project-paths.js';
import saveScene3d from './save-scene3d.js';

const _blank = (sh) => !['script', 'action', 'dialogue'].some((k) => {
  const v = sh?.[k];
  return (typeof v === 'string' && v.trim()) || (Array.isArray(v) && v.length);
});

export default {
  type: 'cast_into_scene3d',
  intent: 'cast_into_scene3d',
  hidden: true,
  description: 'GUI: put a newly cast actor on the story\'s blank 3D sets.',
  permission: 'write',

  schema: {
    type: 'object',
    properties: {
      storyboardId: { type: 'string' },
      characterId: { type: 'string' },
      name: { type: 'string' },
    },
    required: ['storyboardId', 'characterId'],
  },

  async execute(params) {
    const sbId = String(params?.storyboardId || '').trim();
    const charId = String(params?.characterId || '').trim();
    const fp = storyboardPath(sbId);
    if (!sbId || !charId || !fs.existsSync(fp)) return { success: false, error: 'cast_into_scene3d: unknown story or character.' };
    const sb = readDocJson(fp);
    const shotById = new Map((sb?.scenes || []).flatMap((sc) => (sc?.shots || []).map((sh) => [sh?.id, sh])));
    const updated = [];
    for (const meta of listScenes()) {
      if (meta.storyboard?.id !== sbId) continue;
      const scene = readScene(meta.id);
      if (!scene) continue;
      if ((scene.characters || []).some((c) => c?.characterId === charId)) continue;
      const linked = (scene.shots || []).map((sh) => shotById.get(sh.storyboardShotId)).filter(Boolean);
      if (!linked.length || !linked.every(_blank)) continue;
      const taken = new Set((scene.characters || []).map((c) => c.id));
      let id = charId.replace(/[^A-Za-z0-9_-]/g, '-');
      for (let i = 2; taken.has(id); i++) id = `${charId}-${i}`;
      // Side by side across the middle of the set, facing the camera.
      const n = (scene.characters || []).length;
      const x = (n % 2 ? 1 : -1) * Math.ceil(n / 2) * 0.9;
      const characters = [...(scene.characters || []), {
        id, name: String(params.name || '').trim() || id, characterId: charId, position: [x, 0], facing: 180,
      }];
      const res = await saveScene3d.execute({ scene: { ...scene, characters } });
      if (res?.scene?.id) updated.push(scene.id);
    }
    return { success: true, scenes: updated };
  },
};
