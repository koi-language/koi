/**
 * get_scene3d — read one 3D previz scene (full JSON), or list them.
 */

import { readScene, listScenes, summarize, cleanId, timingReport } from './_store.js';
import { refreshPrevizFlags, previzDirective } from './_previz-sync.js';
import { withoutSimFrames } from './_ragdoll.js';
import { ensureStoryTimeline } from './_story-timeline.js';
import os from 'os';
import path from 'path';

import { docDir } from '../../state/doc-root.js';
export default {
  type: 'get_scene3d',
  intent: 'get_scene3d',
  description:
    'Read a 3D previz scene by id (returns the full scene JSON + per-shot preview paths), or omit `id` to list every scene ' +
    '(optionally filtered by `storyboardId` — then it also returns `previz3d`: what is missing / out of date vs the storyboard, ' +
    'including NEW reference images of a place the set must be rebuilt from). Read before update_scene3d when you need current positions / cameras.',
  thinkingHint: 'Reading 3D scene',
  permission: 'read',

  schema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Scene id (omit to list)' },
      shotId: { type: 'string', description: 'With id: return ONLY what a quick change to this shot needs (its camera, the actions running in its stretch with their index for removeActions, the characters and props in them, its preview sheet), not the whole world. Use it for any small edit of one shot.' },
      storyboardId: { type: 'string', description: 'List only scenes linked to this storyboard' },
      markPending: { type: 'boolean', description: 'Internal (visor): false = status check only, do not mark shots as being built.' },
      storyTimeline: { type: 'boolean', description: 'With storyboardId: also create / re-lay the storyboard\'s montage timeline (every 3D shot in script order) and return its id.' },
      sequenceId: { type: 'string', description: 'With storyTimeline: the story SEQUENCE whose montage to return (each sequence has its own timeline; omitted = the first sequence).' },
    },
  },

  async execute(params) {
    const id = cleanId(params?.id);
    if (!id) {
      let scenes = listScenes();
      if (params?.storyboardId) {
        scenes = scenes.filter((s) => s.storyboard?.id === params.storyboardId);
        // markPending:false = just looking (the visor deciding whether to ask);
        // the agent's own read means it is about to (re)build them.
        const pv = previzDirective(refreshPrevizFlags(params.storyboardId, { markPending: params.markPending !== false }));
        let montage = {};
        if (params.storyTimeline) {
          const { timelineId } = ensureStoryTimeline(params.storyboardId, { sequenceId: params.sequenceId || null });
          if (timelineId) {
            montage = {
              storyTimelineId: timelineId,
              storyTimelinePath: path.join(docDir('timelines'), `${timelineId}.json`),
            };
          }
        }
        return { success: true, scenes, ...montage, ...(pv ? { previz3d: pv } : { previz3d: { required: false, inSync: true } }) };
      }
      return { success: true, scenes };
    }
    const scene = readScene(id);
    if (!scene) return { success: false, error: `get_scene3d: no scene "${params.id}".` };
    if (params?.shotId) {
      const sh = (scene.shots || []).find((x) => x.id === params.shotId || x.storyboardShotId === params.shotId);
      if (!sh) return { success: false, error: `get_scene3d: no shot "${params.shotId}" in ${id} (shots: ${(scene.shots || []).map((x) => x.id).join(', ')})` };
      const a0 = sh.startMs || 0, a1 = a0 + (sh.durationMs || 0);
      // An action without endMs lasts until the next one of the same kind.
      const actions = (scene.actions || []).map((a, index) => ({ index, ...a }))
        .filter((a) => typeof a.startMs === 'number' && a.startMs < a1 && (a.endMs ?? Infinity) > a0);
      const who = new Set(actions.flatMap((a) => [a.character, typeof a.to === 'string' ? a.to : null]).filter(Boolean));
      const what = new Set(actions.flatMap((a) => [a.prop, typeof a.on === 'string' ? a.on : null, a.aboard]).filter(Boolean));
      for (const k of [sh.camera?.target, sh.camera?.focusOn]) if (typeof k === 'string') { who.add(k); what.add(k); }
      return {
        success: true,
        shot: sh,
        actions,
        characters: (scene.characters || []).filter((c) => who.has(c.id)),
        props: (scene.set?.props || []).filter((p) => what.has(p.id)),
        note: 'Only this shot. Patch it with update_scene3d: shots:[{ id, set:{ camera… } }], removeActions:[index] + addActions, props:[{ id, … }] (merged by id).',
      };
    }
    return { success: true, scene: withoutSimFrames(scene), summary: summarize(scene), ...timingReport(scene) };
  },
};
