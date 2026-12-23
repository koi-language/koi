/**
 * The mouths of the figures follow the story's dialogue.
 *
 * A storyboard shot carries its lines as `dialogue` ("PADRE: «...»", one
 * utterance per line or " / "), the same text the stage shows as subtitles.
 * A scene blocked before `speak` actions existed (or whose agent left them
 * out) had silent figures under spoken subtitles. For the builder, every
 * linked shot without a `speak` of its own gets one per line, said by the
 * cast member the speaker label names, over the same share of the shot the
 * subtitle holds the screen (proportional to its length). Nothing is saved:
 * the scene file keeps only what the agent wrote.
 */
import fs from 'fs';
import { storyboardPath, storyScenesOf } from './_store.js';
import { readDocJson } from '../../state/project-paths.js';

// The subtitle parser's speaker label (previz_subtitles.dart utterances):
// a short UPPERCASE name, an optional parenthetical, then ':'. Keep in step.
const LABEL = String.raw`[^:(\n]{1,48}?\s*(?:\([^)\n]*\))?\s*:`;

// Speech pace: ~14 characters a second (conversational Spanish / English),
// a short beat between sentences.
const MS_PER_CHAR = 1000 / 14;
const GAP_MS = 350;

/** A line's sentences: split after . ? ! … (the text's own punctuation). */
function _sentences(text) {
  const out = String(text).split(/(?<=[.?!…])\s+/).map((x) => x.trim()).filter(Boolean);
  return out.length ? out : [String(text)];
}

/** [{ speaker|null, text }] in order, as the subtitles split them. */
export function dialogueUtterances(dialogue) {
  const out = [];
  if (typeof dialogue !== 'string' || !dialogue.trim()) return out;
  const parts = dialogue.split(new RegExp(String.raw`\n|\s+/\s+(?=${LABEL})`));
  const head = new RegExp(`^(${LABEL})`);
  for (const raw of parts) {
    let rest = raw.trim();
    let speaker = null;
    const m = head.exec(rest);
    if (m) {
      const name = m[1].split('(')[0].replace(/:/g, '').trim();
      if (name && name === name.toUpperCase()) {
        speaker = name;
        rest = rest.slice(m[0].length).trim();
      }
    }
    rest = rest.replace(/^[«"“]+|[»"”]+$/g, '').trim();
    if (rest) out.push({ speaker, text: rest });
  }
  return out;
}

function _storyShots(scene) {
  const id = scene?.storyboard?.id;
  if (!id) return null;
  try {
    const fp = storyboardPath(id);
    if (!fs.existsSync(fp)) return null;
    const sb = readDocJson(fp);
    const idx = new Map();
    const mine = new Set(storyScenesOf(scene, sb).map((sc) => sc.id));
    for (const sc of sb?.scenes || []) {
      if (mine.size && !mine.has(sc?.id)) continue;
      for (const sh of sc?.shots || []) if (sh && typeof sh.id === 'string') idx.set(sh.id, sh);
    }
    return idx;
  } catch {
    return null;
  }
}

/** The cast member a speaker label names: its scene id, card id or name. */
function _castOf(scene, speaker) {
  if (!speaker) return null;
  const key = speaker.toLowerCase();
  for (const c of scene.characters || []) {
    for (const v of [c.id, c.characterId, c.name]) {
      if (typeof v === 'string' && v.trim().toLowerCase() === key) return c.id;
    }
  }
  return null;
}

/** The scene as the builder gets it: `speak` added from the story's lines
 *  where a shot has none. Returns `scene` itself when nothing is added. */
export function withDialogueSpeech(scene) {
  return _withStoryScenes(_speech(scene));
}

/** Each shot tagged with the story scene it films (`storyScene`), for the
 *  builder only (never saved): a scene3d is a whole sequence, and the
 *  stage's overview frames the people of the scene under the playhead. */
function _withStoryScenes(scene) {
  const id = scene?.storyboard?.id;
  if (!id || !Array.isArray(scene.shots)) return scene;
  try {
    const fp = storyboardPath(id);
    if (!fs.existsSync(fp)) return scene;
    const sb = readDocJson(fp);
    const of = new Map();
    for (const sc of sb?.scenes || []) for (const sh of sc?.shots || []) if (sh?.id) of.set(sh.id, sc.id);
    if (!of.size) return scene;
    return { ...scene, shots: scene.shots.map((sh) => (of.has(sh?.storyboardShotId) ? { ...sh, storyScene: of.get(sh.storyboardShotId) } : sh)) };
  } catch {
    return scene;
  }
}

function _speech(scene) {
  const story = _storyShots(scene);
  if (!story || !Array.isArray(scene.shots)) return scene;
  const speaks = (scene.actions || []).filter((a) => a?.type === 'speak' || a?.type === 'talk');
  const added = [];
  for (const sh of scene.shots) {
    if (sh?.inMontage === false) continue; // cut out of the film: nobody says it
    const sb = sh?.storyboardShotId && story.get(sh.storyboardShotId);
    const lines = dialogueUtterances(sb?.dialogue);
    if (!lines.length) continue;
    const t0 = Number(sh.startMs) || 0;
    const dur = Number(sh.durationMs) || 0;
    if (dur <= 0) continue;
    const t1 = t0 + dur;
    // Already said (fixed in the action when it was first laid), or the
    // agent's own speech for this shot: that wins.
    if (speaks.some((a) => a.auto === 'dialogue' && a.shot === sh.id)) continue;
    if (speaks.some((a) => (Number(a.startMs) || 0) < t1 && (Number(a.endMs) || Infinity) > t0)) continue;
    const total = lines.reduce((n, l) => n + l.text.length, 0) || 1;
    let at = t0;
    let who = null;
    for (const [line, l] of lines.entries()) {
      const span = dur * l.text.length / total;
      who = _castOf(scene, l.speaker) || (l.speaker ? null : who);
      if (who) {
        // Only while the words are said (user: "al hablar, no todo el
        // rato"): each sentence lasts what it takes to say it, with a beat
        // between sentences; the line starts a moment after the cut. The
        // whole fits in the line's share of the shot.
        const sentences = _sentences(l.text);
        const say = sentences.map((x) => Math.max(450, x.length * MS_PER_CHAR));
        const gaps = Math.max(0, sentences.length - 1) * GAP_MS;
        const lead = Math.min(300, span * 0.1);
        const room = Math.max(300, span - lead - Math.min(200, span * 0.08));
        const fit = Math.min(1, room / (say.reduce((n, d) => n + d, 0) + gaps));
        let t = at + lead;
        for (const d of say) {
          added.push({ character: who, type: 'speak', startMs: Math.round(t), endMs: Math.round(t + d * fit), auto: 'dialogue', shot: sh.id, line });
          t += (d + GAP_MS) * fit;
        }
      }
      at += span;
    }
  }
  if (!added.length) return scene;
  return { ...scene, actions: [...(scene.actions || []), ...added] };
}

/**
 * Fix the lines in the action, in place, where they are said NOW: the
 * action is continuous and a clip is only a camera over a stretch of it, so
 * resizing or removing a clip later must not move what anybody says. Call it
 * before the shots' windows change. Returns how many were added.
 */
export function persistDialogueSpeech(scene) {
  const out = _speech(scene);
  if (out === scene) return 0;
  const n = out.actions.length - (scene.actions || []).length;
  scene.actions = out.actions;
  return n;
}
