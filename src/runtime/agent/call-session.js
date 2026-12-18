/**
 * The session of a library call (../library.js, `options.session`).
 *
 * An agent called from code runs in delegate mode, so it forgets everything when the call ends. A caller that talks to
 * the same person over many calls (a front desk answering WhatsApp, a support bot) passes a session per person, and
 * the agent it calls starts each call with that person's earlier turns. Each turn is what came in, what the agent DID
 * (its actions and how they went, which is what a plain dialogue log leaves out: «saved the contacts» but not «the
 * meeting is still to be created»), and what it answered. The caller keeps the session wherever it wants (`load`,
 * `save`); Koi only reads and writes this object:
 *
 *   { version: 1, id, turns: [{ at, input, did: [string], said }] }
 *
 * With `dir`, the session's folder is also its own memory vault (add_memory / recall_memory): one person's notes are
 * never read while another person's call runs.
 */

/** Actions that say nothing about what was done for the person: left out of a turn. */
const QUIET = new Set([
  'print', 'printCompact', 'show_result', 'prompt_user', 'prompt_form', 'return', 'update_state', 'get_tool_info',
  'get_mcp_tool_info', 'task_list', 'queue_add', '_llm_error', 'think', 'phase_done',
]);

const clip = (text, n) => {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
const json = (v) => { try { return typeof v === 'string' ? v : JSON.stringify(v); } catch { return String(v); } };

/** The earlier turns of a session as the conversation the agent starts from. */
export function sessionMessages(state) {
  const turns = Array.isArray(state?.turns) ? state.turns : [];
  const out = [];
  for (const t of turns) {
    if (!t) continue;
    out.push({ role: 'user', content: `[${t.at || ''}] ${t.input || ''}`.trim() });
    const did = Array.isArray(t.did) && t.did.length ? `What I did: ${t.did.join('; ')}` : 'What I did: nothing with my tools';
    out.push({ role: 'assistant', content: `${did}\nWhat I answered: ${t.said || '(nothing)'}` });
  }
  return out;
}

/** One action of the run, in one line: what, on what, and how it went. */
function actionLine(entry) {
  const a = entry?.action || {};
  const intent = a.intent || a.type || '';
  if (!intent || QUIET.has(intent)) return null;
  const { intent: _i, type: _t, actionType: _a, reasoning: _r, thought: _th, id: _id, ...rest } = a;
  const what = clip(`${intent} ${json(rest)}`, 300);
  if (entry.error) return `${what} → FAILED: ${clip(entry.error.message, 160)}`;
  const r = entry.result;
  if (r && typeof r === 'object' && r.success === false) return `${what} → FAILED: ${clip(r.error || json(r), 160)}`;
  return `${what} → ok${r == null ? '' : `: ${clip(json(r), 160)}`}`;
}

/** This call's turn, from what the called agent did and said, or null if it never started. */
export function turnOf(cs, result) {
  const run = cs?.run;
  if (!run) return null;
  const history = run.session?.actionHistory || [];
  const did = history.map(actionLine).filter(Boolean);
  // what it answered: the messages it showed, read from its parsed actions (the model writes them as JSON or YAML)
  const said = history
    .map((e) => e?.action || {})
    .flatMap((a) => {
      const intent = a.intent || a.type || '';
      if (intent === 'print' || intent === 'printCompact' || intent === 'show_result') return [a.message || a.text];
      if (intent === 'prompt_user' || intent === 'prompt_form') return [a.message, a.question];
      return [];
    })
    .filter((t) => typeof t === 'string' && t.trim())
    .map((t) => t.trim())
    .join('\n\n');
  return {
    at: new Date().toISOString(),
    input: clip(cs.input ?? '', 4000),
    did,
    said: clip(said || (result == null ? '' : json(result)), 4000),
  };
}

/** The session with this call's turn added, keeping the last `maxTurns` (all, when not set). */
export function withTurn(state, id, turn, maxTurns) {
  const turns = [...(Array.isArray(state?.turns) ? state.turns : []), turn];
  return { version: 1, id, turns: maxTurns > 0 ? turns.slice(-maxTurns) : turns };
}
