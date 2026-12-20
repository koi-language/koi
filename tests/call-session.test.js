// node tests/call-session.test.js
// A library call's session (Antonio, 18/12/2026: a WhatsApp desk saved three contacts on the way to a meeting and
// forgot the meeting): the next call starts from what came in, what the agent DID and what it answered; and each
// session's memory vault is its own.
import assert from 'node:assert/strict';
import { sessionMessages, turnOf, withTurn } from '../src/runtime/agent/call-session.js';
import { runWithCallLimits, getCallSession } from '../src/runtime/agent/call-limits.js';

// a run: two tool calls, one failed, and a visible answer
const cs = {
  id: 'whatsapp:+34600000000', input: 'Crea una cita con Ana, Luis, Marta y David el jueves a las 10', state: null,
  run: {
    bufferStart: 1,
    contextMemory: { _buffer: [
      { role: 'user', content: 'old' },
      { role: 'assistant', content: '{"intent":"call_mcp","mcp":"easycrm","tool":"save"}' },
      { role: 'assistant', content: '{"intent":"print","message":"Contactos creados."}' },
    ] },
    session: { actionHistory: [
      { action: { intent: 'get_mcp_tool_info', mcp: 'easycrm' }, result: {} },
      { action: { intent: 'call_mcp', mcp: 'easycrm', tool: 'save', input: { type: 'contact', name: 'Ana' } }, result: { id: 7 } },
      { action: { intent: 'call_mcp', mcp: 'factory', tool: 'calendar' }, result: null, error: { message: 'timeout' } },
      { action: { intent: 'print', message: 'Contactos creados.' }, result: { success: true } },
    ] },
  },
};
const turn = turnOf(cs, { reply: 'x' });
assert.equal(turn.input, cs.input);
assert.equal(turn.did.length, 2, 'the quiet actions are left out');
assert.match(turn.did[0], /^call_mcp .*easycrm.*save.*→ ok: \{"id":7\}/);
assert.match(turn.did[1], /calendar.*→ FAILED: timeout/);
assert.equal(turn.said, 'Contactos creados.');

// the answer falls back to what the call returned when nothing was printed
cs.run.session.actionHistory = cs.run.session.actionHistory.filter((e) => e.action.intent !== 'print');
assert.equal(turnOf(cs, { reply: 'hola' }).said, '{"reply":"hola"}');
assert.equal(turnOf({ input: 'x' }, null), null, 'a call that never started records nothing');

// kept turns, oldest first; maxTurns keeps the last ones, none set keeps all
let st = null;
for (let i = 0; i < 5; i++) st = withTurn(st, 'p', { at: String(i), input: `m${i}`, did: [], said: `r${i}` });
assert.equal(st.turns.length, 5);
assert.deepEqual(withTurn(st, 'p', { at: '5', input: 'm5', did: [], said: 'r5' }, 3).turns.map((t) => t.input), ['m3', 'm4', 'm5']);

// what the next call starts from
const msgs = sessionMessages({ turns: [turn] });
assert.equal(msgs.length, 2);
assert.equal(msgs[0].role, 'user');
assert.match(msgs[0].content, /Crea una cita/);
assert.match(msgs[1].content, /What I did: call_mcp .*save/);
assert.match(msgs[1].content, /What I answered: Contactos creados\./);
assert.deepEqual(sessionMessages(null), []);

// the session travels with the async context, and never leaks out of it
assert.equal(getCallSession(), null);
await runWithCallLimits({ session: { id: 'a', dir: '/tmp/a' } }, async () => {
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(getCallSession().id, 'a');
});
assert.equal(getCallSession(), null);

// two sessions at once: each RMH vault resolves to its own folder
const memory = await import('../src/runtime/memory/index.js');
const { mkdtempSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const fakeEmb = { getEmbedding: async () => new Array(8).fill(0.1), getEmbeddingDim: () => 8 };
const agent = { llmProvider: fakeEmb, name: 'T' };
const A = mkdtempSync(join(tmpdir(), 'koi-a-')), B = mkdtempSync(join(tmpdir(), 'koi-b-'));
const roots = await Promise.all([A, B].map((dir, i) => runWithCallLimits({ session: { id: `s${i}`, dir } }, async () => {
  await memory.ensureInit(agent);
  return memory.getVaultRoot();
})));
assert.ok(roots[0].startsWith(A) && roots[1].startsWith(B), `each session has its own vault: ${roots}`);
await runWithCallLimits({ session: { id: 's0', dir: A } }, async () => assert.equal(await memory.ensureInit(agent), false));
console.log('call-session: ok');
