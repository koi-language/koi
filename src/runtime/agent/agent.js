import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { LLMProvider } from '../llm/llm-provider.js';

import { actionRegistry } from './action-registry.js';
import { PlaybookSession } from './playbook-session.js';
import { fireReaction } from './reactions.js';
import { MessageInbox } from './message-inbox.js';
import { createPhaseAccessor } from './phase-accessor.js';

import { initSessionTracker, sessionTracker, setConversationIndexProvider } from '../state/session-tracker.js';
import { ContextMemory, classifyFeedback } from '../state/context-memory.js';
import { channel } from '../io/channel.js';
import { isNonInteractive, isExitOnComplete } from '../util/interactivity.js';
import { isFixedKoiApiKey, koiApiUrl } from '../api/koi-api.js';
import { getCallLimits, getCallSession, KoiCallError, KoiStepLimitError } from './call-limits.js';
import { sessionMessages } from './call-session.js';

// Per-async-context call stack: each parallel branch has its own isolated stack,
// so concurrent delegates to the same agent don't produce false "infinite loop" errors.
const _callStackStorage = new AsyncLocalStorage();

// Per-invocation state: each delegate invocation of an agent gets its own isolated state
// object, so parallel delegates of the same agent don't share/overwrite each other's phase.
// The main (non-delegate) agent uses this.state directly.
const _invocationStateStorage = new AsyncLocalStorage();

// Per-slot context memory map: parallel delegates of the same agent instance each
// get their own ContextMemory. Keyed by slot ID (from channel.getCurrentSlotId()).
// The main (non-delegate) agent uses the '_main' key.
const _contextMemoryBySlot = new Map();

/**
 * Use LLM to infer action metadata from playbook
 * @param {string} playbook - The playbook text
 * @returns {Promise<{description: string, inputParams: string, returnType: string}>}
 */
async function inferActionMetadata(playbook) {
  try {
    if (process.env.KOI_DEBUG_LLM) {
      console.error('[InferActionMetadata] Analyzing playbook...');
    }

    if (!process.env.OPENAI_API_KEY) {
      return {
        description: 'Execute action',
        inputParams: '{ ... }',
        returnType: '{ "result": "any" }'
      };
    }

    // Call OpenAI API directly
    const fetch = (await import('node-fetch')).default;
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`
      },
      body: JSON.stringify({
        model: this.llmProvider?.model || 'auto',
        temperature: 0,
        messages: [
          {
            role: 'system',
            content: 'Extract action metadata from agent playbooks. Focus on UNIQUE, SPECIFIC characteristics that distinguish this action from others. Return ONLY valid JSON.'
          },
          {
            role: 'user',
            content: `Analyze this playbook and identify what makes it UNIQUE:\n\n${playbook}\n\nExtract:\n1. description: What makes THIS action unique and specific (15-20 words). Focus on:\n   - The specific role/persona (e.g., "left-wing activist", "philosopher", "poet")\n   - The unique perspective or style it brings\n   - What differentiates it from similar actions\n   Example: "Generates radical left-wing political response from activist perspective" NOT "Generates response"\n\n2. inputParams: Input parameters structure (look for \${args.X} references)\n   Example: { "context": "string", "conversation": "string" }\n\n3. returnType: Output structure (look for "Return:" or return statements)\n   Example: { "answer": "string" }\n\nRespond with JSON:\n{ "description": "...", "inputParams": "{ ... }", "returnType": "{ ... }" }\n\nNO markdown, NO explanations, ONLY JSON.`
          }
        ]
      })
    });

    const data = await response.json();
    let result = data.choices[0].message.content.trim();

    // Clean up response (remove markdown if present)
    if (result.startsWith('```')) {
      result = result.replace(/```json?\n?/g, '').replace(/```/g, '').trim();
    }

    const parsed = JSON.parse(result);

    if (process.env.KOI_DEBUG_LLM) {
      console.error(`[InferActionMetadata] Result:`, parsed);
    }

    return {
      description: parsed.description || 'Execute action',
      inputParams: parsed.inputParams || '{ ... }',
      returnType: parsed.returnType || '{ "result": "any" }'
    };
  } catch (error) {
    if (process.env.KOI_DEBUG_LLM) {
      console.error(`[InferActionMetadata] Error: ${error.message}`);
    }
    // If inference fails, use defaults
    return {
      description: 'Execute action',
      inputParams: '{ ... }',
      returnType: '{ "result": "any" }'
    };
  }
}

// Permission implication map: if an agent has the value permission,
// it also satisfies the key permission (e.g., "write" implies "read").
const PERMISSION_IMPLIES = {
  'read': ['write'],
  'read_tasks': ['write_tasks'],
};

// Cached module ref for sync WorkQueue access
let _workQueueModule = null;

export class Agent {
  /**
   * CLI hooks — injectable callbacks for UI integration.
   * Set by the CLI bootstrap layer (e.g. ink-bootstrap.js).
   * The runtime has no knowledge of the specific UI implementation.
   *
   * Interface: {
   *   onBusy(busy: boolean),      // Agent busy state changed
   *   getAbortSignal() → signal,  // Get AbortSignal for cancellation
   *   onInfo(text: string),       // Token/info line update (unused — use channel.setInfo)
   *   onSlashCommands(cmds),      // Register slash commands for completion
   * }
   */
  static _cliHooks = null;
  /**
   * Tracks an in-flight re-auth attempt so concurrent 401s (multiple agents,
   * delegates, or rapid retries) collapse to a SINGLE welcome-screen request
   * instead of spamming it for every failing call. Shared across all Agent
   * instances in the process.
   *   - null  → no re-auth in progress; next 401 kicks one off
   *   - Promise<string|null> → one in progress; other callers await it
   */
  static _reauthPromise = null;
  static _cliBootstrapped = false;
  static _cliBootstrapPromise = null;
  static _indexingStarted = false;
  static _lastActiveAgent = null;
  /** The root (System) agent — set once, used by slash commands like /memory. */
  static _rootAgent = null;

  /**
   * Delegate feedback mailbox — allows the parent agent to send feedback
   * to a running delegate without aborting it.
   *
   * Map<slotId|agentName, string[]> — each entry is an array of pending
   * feedback messages. The delegate checks this between actions and injects
   * any pending messages into its context.
   *
   * Usage (from System agent / feedback handler):
   *   Agent.pushDelegateFeedback('explorer', 'User says: use OAuth instead');
   *
   * The delegate drains its mailbox between LLM iterations.
   */
  static _delegateFeedback = new Map();

  static pushDelegateFeedback(delegateKey, message) {
    const key = (delegateKey || '').toLowerCase();
    if (!Agent._delegateFeedback.has(key)) {
      Agent._delegateFeedback.set(key, []);
    }
    Agent._delegateFeedback.get(key).push(message);
  }

  static drainDelegateFeedback(delegateKey) {
    const key = (delegateKey || '').toLowerCase();
    const messages = Agent._delegateFeedback.get(key);
    if (messages && messages.length > 0) {
      Agent._delegateFeedback.set(key, []);
      return messages;
    }
    return null;
  }

  /**
   * Per-agent inbox registry — maps agentName (lowercase) → Agent instance.
   * Used by Agent.pushInboxMessage() to route inbound messages from the CLI,
   * from other agents, or from broadcast classifications.
   *
   * Registration happens lazily in the Agent constructor.
   */
  static _inboxRegistry = new Map();

  /**
   * Push a message into an agent's inbox by name. Returns the message id
   * on success, or null if no agent with that name is registered.
   *
   * The push is non-blocking — classification runs in the background and
   * the agent's main loop drains the result between iterations.
   *
   * @param {string} agentName
   * @param {Object} msg — { from, text, attachments?, parentTaskId?, correlationId? }
   * @returns {string|null}
   */
  static pushInboxMessage(agentName, msg) {
    const key = String(agentName || '').toLowerCase();
    const agent = Agent._inboxRegistry.get(key);
    if (!agent || !agent._inbox) {
      channel.log('inbox', `pushInboxMessage: no agent registered for "${agentName}"`);
      return null;
    }
    return agent._inbox.push(msg);
  }

  /** Set CLI hooks from the bootstrap layer. */
  static setCliHooks(hooks) {
    Agent._cliHooks = hooks;
  }

  /**
   * Nuclear cancel — same sweep that `cancel_plan` (the typed "stop"/
   * "para" classification) runs. Shared so the GUI Stop button can
   * trigger identical behaviour: every pending/in-progress task and
   * workqueue item is marked deleted, every registered agent's
   * AbortController fires with reason='cancel', and every sleeping
   * agent's `_wakeupPromise` is resolved so its loop drains the (now
   * empty) queue and exits. Without the wakeup, an idle agent stays
   * asleep until the next inbox message — which is the "no reacciona
   * inmediatamente" symptom users see when only `uiBridge.abort()` is
   * called.
   */
  static async cancelAll() {
    let cancelledTasks = 0;
    let abortedAgents = 0;

    try {
      const { taskManager } = await import('../state/task-manager.js');
      for (const t of taskManager.list()) {
        if (t.status === 'pending' || t.status === 'in_progress') {
          try {
            // Mark as `cancelled` (NOT `deleted`) so the plan survives
            // the abort and can be resumed if the user changes their
            // mind. Stash the prior status in `cancelledFrom` so a
            // resume can restore the exact in_progress / pending shape
            // the plan was in at the moment of Stop. `deleted` remains
            // reserved for the user-declined path (`task_cancel_all`)
            // where the plan is intentionally thrown away.
            taskManager.update(t.id, {
              status: 'cancelled',
              cancelledFrom: t.status,
            });
            cancelledTasks++;
          } catch { /* non-fatal */ }
        }
      }
    } catch (err) {
      channel.log('cancel-all', `taskManager sweep failed: ${err?.message || err}`);
    }

    for (const [, agent] of Agent._inboxRegistry) {
      const q = agent?._workQueue;
      if (q) {
        try {
          for (const item of q.list()) {
            if (item.status === 'pending' || item.status === 'in_progress') {
              try {
                q.update(String(item.id), { status: 'deleted' });
                cancelledTasks++;
              } catch { /* non-fatal */ }
            }
          }
        } catch (err) {
          channel.log('cancel-all', `queue sweep (${agent.name}) failed: ${err?.message || err}`);
        }
      }

      if (typeof agent?.abort === 'function') {
        try {
          agent.abort('cancel');
          abortedAgents++;
        } catch { /* non-fatal */ }
      }

      try {
        const fn = agent?._wakeupResolve;
        if (typeof fn === 'function') {
          agent._wakeupResolve = null;
          agent._wakeupPromise = null;
          fn();
        }
      } catch { /* non-fatal */ }
    }

    channel.log('cancel-all', `swept ${cancelledTasks} task(s), aborted ${abortedAgents} delegate(s)`);
    return { cancelledTasks, abortedAgents };
  }

  constructor(config) {
    // Kept so a parallel delegate branch can spawn its OWN independent
    // instance (forkInstance) instead of racing on a shared `this`.
    this._initConfig = config;
    this.name = config.name;
    this.displayName = config.displayName || this.name;
    this.instanceId = config.instanceId ?? Agent._nextInstanceId++;
    this.description = config.description || null;
    this.role = config.role;
    this.skills = config.skills || [];
    // Claude-Code-style SKILL.md skills declared in the agent's `.md`
    // frontmatter (`skills: [...]`). These are auto-activated at the start of
    // every invocation (see the auto-activate block in _executePlaybookReactive).
    // Distinct from `this.skills` above, which is the legacy SkillRegistry
    // function concept. Lives on _initConfig so it survives forkInstance().
    this.autoActivateSkills = config.autoActivateSkills || [];
    this.usesTeams = config.usesTeams || []; // Teams this agent uses as a client
    this.usesMCPNames = config.usesMCP || []; // MCP server names this agent uses
    this.llm = config.llm || { provider: 'auto', model: 'auto', temperature: 0.2 };
    this._rootState = config.state || {};
    this.playbooks = config.playbooks || {};
    this.resilience = config.resilience || null;
    this.amnesia = config.amnesia || false;
    this.exposesMCP = config.exposesMCP || false;
    this.contextMemoryState = null; // Serialized ContextMemory state across playbook executions

    // state getter/setter: uses per-invocation state when inside a delegation,
    // falls back to root state for the main (non-delegated) agent.
    Object.defineProperty(this, 'state', {
      get() {
        const invState = _invocationStateStorage.getStore();
        return invState ?? this._rootState;
      },
      set(val) {
        const invState = _invocationStateStorage.getStore();
        if (invState) {
          // Inside a delegation: update the invocation-local state object in place
          Object.keys(invState).forEach(k => delete invState[k]);
          Object.assign(invState, val);
        } else {
          this._rootState = val;
        }
      },
      configurable: true,
    });

    // Never allow peers to be null - use a proxy that throws helpful error
    if (config.peers) {
      this.peers = config.peers;
    } else {
      this.peers = this._createNoTeamProxy();
    }

    this.handlers = config.handlers || {};

    // Declared phases (per-phase model profile) and reactions (event-driven
    // phase/profile transitions). Both come from the transpiled .koi output.
    this.phases = config.phases || null;
    this.reactions = config.reactions || null;

    // Per-agent work queue — each agent has its own task backlog
    this._workQueue = null; // lazy init to avoid import at module load

    // Per-agent message inbox ("oreja") — async message classifier.
    // See runtime/agent/message-inbox.js. The inbox runs its classifier
    // in the background; results are drained by the main loop between
    // iterations and applied to this.workQueue.
    //
    // _wakeupPromise / _wakeupResolve let a sleeping main loop be woken
    // up when a new message arrives or a classification finishes.
    this._inbox = new MessageInbox(this);
    this._wakeupPromise = null;
    this._wakeupResolve = null;
    // Task keys used by the inbox broadcast system. Keys are globally
    // unique strings of the form "wq:<agentName>:<id>" (WorkQueue item)
    // or "tm:<id>" (TaskManager task).
    //
    //   _ownTaskKey    — the task this invocation is doing (what my
    //                    parent asked me to do). Set at invocation time.
    //   _parentTaskKey — the task the PARENT was doing when it delegated
    //                    to me. If the parent modifies that task, I get
    //                    a broadcast notification via the inbox.
    this._ownTaskKey = null;
    this._parentTaskKey = null;

    // Register in the global inbox registry so external callers can
    // push messages by agent name. Last-write-wins if the same name is
    // registered twice; in practice each Agent name is unique per process.
    // Ephemeral forks (one-shot parallel-delegate instances) must NOT
    // register — they'd clobber the real agent's registry entry by name
    // and steal its inbox routing.
    if (!config._ephemeralFork) {
      Agent._inboxRegistry.set(String(this.name || '').toLowerCase(), this);
    }

    // Initialize LLM provider if needed
    this.llmProvider = null;

    // ── Per-agent AbortController ──────────────────────────────────────
    // Each agent owns its own controller. LLM calls made by this agent's
    // reactive loop listen to `this._abortController.signal` instead of
    // the global `uiBridge.abortSignal`. This lets one agent be aborted
    // (e.g. Worker when the user modifies its in-flight task) without
    // cascading to siblings (e.g. System awaiting the delegate return).
    //
    // The global abort (Stop button, Ctrl+C) still fans out to every
    // per-agent controller through a one-shot listener installed in
    // `_resetAbortController` — so "Stop" semantics remain unchanged.
    //
    // `_abortReason` carries the reason passed to .abort(...) so the
    // reactive loop can distinguish between:
    //   - 'modify' (cross-agent modify_task) → continue the loop with
    //      the updated task/inbox state on the next iteration
    //   - 'user-stop' / undefined            → exit the loop as before
    this._abortController = null;
    this._abortReason = null;
    this._globalAbortListener = null;
    this._resetAbortController();
  }

  /**
   * Create a fresh AbortController for this agent and wire the global
   * `uiBridge.abortSignal` to it, so Stop button / Ctrl+C still aborts
   * every agent at once. Safe to call between loop iterations (cleans
   * up the previous listener first).
   */
  _resetAbortController() {
    // Clean up previous listener if any — prevents EventEmitter leak
    // warnings over hundreds of iterations.
    if (this._globalAbortListener) {
      try {
        const prev = Agent._cliHooks?.getAbortSignal?.();
        prev?.removeEventListener?.('abort', this._globalAbortListener);
      } catch { /* non-fatal */ }
      this._globalAbortListener = null;
    }

    this._abortController = new AbortController();
    this._abortReason = null;

    // Chain global → per-agent. When Stop fires, everyone's controller
    // aborts with reason 'user-stop' so the per-agent loop knows it
    // should EXIT (not re-enter like it would for 'modify').
    const globalSignal = Agent._cliHooks?.getAbortSignal?.();
    if (globalSignal && typeof globalSignal.addEventListener === 'function') {
      if (globalSignal.aborted) {
        this._abortController.abort(globalSignal.reason || 'user-stop');
        this._abortReason = globalSignal.reason || 'user-stop';
      } else {
        const listener = () => {
          const reason = globalSignal.reason || 'user-stop';
          this._abortReason = reason;
          try { this._abortController.abort(reason); } catch { /* non-fatal */ }
        };
        this._globalAbortListener = listener;
        globalSignal.addEventListener('abort', listener, { once: true });
      }
    }
  }

  /**
   * Abort this agent's current LLM stream / reactive iteration.
   *
   * `reason` is stored so the reactive loop catch-path can decide
   * whether to exit or continue:
   *   - 'modify'     → continue (re-read the updated task and re-enter)
   *   - 'user-stop'  → exit (same as the global Stop button)
   *   - anything else → treated like 'user-stop'
   *
   * This does NOT cascade to other agents — unlike the global
   * `uiBridge.abort()` which disconnects every in-flight stream.
   */
  abort(reason = 'user-stop') {
    if (!this._abortController) return;
    if (this._abortController.signal.aborted) return;
    this._abortReason = reason;
    try { this._abortController.abort(reason); } catch { /* non-fatal */ }
  }

  /**
   * Spawn a fresh, INDEPENDENT instance of this agent for a single parallel
   * delegate branch. Parallel delegates would otherwise all run `.handle()`
   * on the SAME shared object and race on every non-`state` `this.*` field
   * (the live "3 workers, 1 banner / skills on one row / 2 stuck on the
   * permission prompt" bugs). Sharing `this` was only ever safe for SEQUENTIAL
   * delegation. The fork shares definitional config (role, peers, playbooks,
   * phases, MCP) BY REFERENCE but gets its own mutable state, inbox and runtime
   * fields. `_ephemeralFork` keeps it out of the global inbox-by-name registry,
   * and its own `_resetAbortController()` (run in the constructor) re-chains to
   * the global Stop so the fork stays cancelable.
   */
  forkInstance() {
    return new Agent({ ...this._initConfig, state: {}, instanceId: undefined, _ephemeralFork: true });
  }

  /** Get this agent's work queue (lazy-initialized). */
  get workQueue() {
    if (!this._workQueue) {
      // Sync import — WorkQueue is already loaded by queue actions
      const { WorkQueue } = _workQueueModule || {};
      if (WorkQueue) {
        this._workQueue = new WorkQueue(this.name);
      }
    }
    return this._workQueue;
  }

  /** Ensure work queue is initialized (async, for first access). */
  async ensureWorkQueue() {
    if (!this._workQueue) {
      const mod = await import('../state/work-queue.js');
      _workQueueModule = mod;
      this._workQueue = new mod.WorkQueue(this.name);
    }
    return this._workQueue;
  }

  /**
   * Create a proxy that throws a helpful error when trying to use peers without a team
   */
  _createNoTeamProxy() {
    // Return an object that mimics a Team but throws when execute() is called
    let eventName = 'unknown';
    const noTeamQuery = {
      __isNoTeamProxy: true, // Marker for Team constructor to detect and replace
      event: (name) => {
        eventName = name;
        return noTeamQuery;
      },
      role: () => noTeamQuery,
      any: () => noTeamQuery,
      all: () => noTeamQuery,
      execute: () => {
        throw new Error(`NO_AGENT_HANDLER:${eventName}::no-team`);
      }
    };
    return noTeamQuery;
  }

  /**
   * Get a specific team by reference (for peers(TeamName) syntax)
   * @param {Team} teamRef - Team instance or constructor
   * @returns {Team} The team instance
   */
  _getTeam(teamRef) {
    // If teamRef is already a Team instance, check if we have access to it
    if (teamRef && typeof teamRef === 'object') {
      // Check if it's the same instance as peers
      if (this.peers === teamRef) {
        return this.peers;
      }

      // Search in usesTeams array for the exact same instance
      if (Array.isArray(this.usesTeams)) {
        const team = this.usesTeams.find(t => t === teamRef);
        if (team) {
          return team;
        }
      }

      // Team not found - throw helpful error
      const teamName = teamRef.name || teamRef.constructor?.name || 'Unknown';
      throw new Error(
        `Agent ${this.name} does not have access to team ${teamName}.\n` +
        `Available teams: ${this.usesTeams.map(t => t?.name || t?.constructor?.name || 'Unknown').join(', ') || 'none'}\n` +
        `Hint: Add "uses Team ${teamName}" to the agent definition.`
      );
    }

    // If teamRef is a constructor/class, search by constructor
    if (typeof teamRef === 'function') {
      if (this.peers && this.peers.constructor === teamRef) {
        return this.peers;
      }

      if (Array.isArray(this.usesTeams)) {
        const team = this.usesTeams.find(t => t && t.constructor === teamRef);
        if (team) {
          return team;
        }
      }
    }

    throw new Error(
      `Agent ${this.name} could not find team.\n` +
      `Available teams: ${this.usesTeams.map(t => t?.name || t?.constructor?.name || 'Unknown').join(', ') || 'none'}`
    );
  }

  /**
   * Check if the agent has a specific permission
   * Supports hierarchical permissions: if role has "registry", it can execute "registry:read", "registry:write", etc.
   * Supports implied permissions: "write" implies "read", "write_tasks" implies "read_tasks".
   * @param {string} permissionName - Permission to check (e.g., 'execute', 'delegate', 'registry:read')
   * @returns {boolean} True if agent has the permission
   */
  hasPermission(permissionName) {
    // `return` is an implicit capability every agent has — it is how a
    // delegate signals completion to its parent. Phases can still revoke it
    // with `cant return` to force the agent through a proper terminal phase.
    if (permissionName === 'return') {
      return true;
    }

    if (!this.role) {
      return false;
    }

    // Check exact permission match first
    if (this.role.can(permissionName)) {
      return true;
    }

    // Check hierarchical permissions (e.g., "registry" covers "registry:read")
    if (permissionName.includes(':')) {
      const [prefix] = permissionName.split(':');
      if (this.role.can(prefix)) {
        return true;
      }
    }

    // Check implied permissions (e.g., "write" implies "read")
    const impliedBy = PERMISSION_IMPLIES[permissionName];
    if (impliedBy) {
      for (const p of impliedBy) {
        if (this.role.can(p)) {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Apply a classified inbox message to this agent's state.
   *
   * Called by the main loop when draining the inbox. For each message +
   * classifier result, we:
   *   - new_task     → add to WorkQueue
   *   - modify_task  → update the existing WorkQueue item and, if the
   *                    task is in_progress, broadcast the user's message
   *                    to any active delegate that is working on a
   *                    subtask derived from it.
   *   - noop         → inject as a plain user note in context memory
   *
   * Every case also injects a short note into context memory so the
   * agent's next LLM iteration knows the message arrived.
   *
   * @param {import('./message-inbox.js').InboxMessage} msg
   * @param {import('./message-inbox.js').ClassifierResult} result
   * @param {ContextMemory} contextMemory
   */
  async _applyInboxResult(msg, result, contextMemory, session = null) {
    const queue = this.workQueue || (await this.ensureWorkQueue?.());
    const kind = result?.kind || 'noop';

    // ── Queue voice-note audio as native input_audio (chokepoint) ─────
    // Every user message — whatever its classification — funnels through
    // here with its ORIGINAL attachments intact (the various prompt_user
    // delivery paths downstream may strip them). Queue any audio NOW so the
    // bytes ride as native input_audio on the next LLM call and the model
    // HEARS the note this turn, instead of only seeing a "(see attached)"
    // text note and hunting for the file via recall_media/read_file.
    if (msg.from === 'user' && session && Array.isArray(msg.attachments) && msg.attachments.length > 0) {
      try {
        const { attachmentTypeFromPath: _attType } = await import('../state/attachment-registry.js');
        const _audioPaths = msg.attachments
          .filter(a => a?.path)
          .filter(a => ((a.type && a.type !== 'file') ? a.type : _attType(a.path)) === 'audio');
        if (_audioPaths.length > 0) {
          const { attachAudioFileToSession } = await import('../llm/attach-audio.js');
          for (const a of _audioPaths) await attachAudioFileToSession(session, a.path);
          channel.log('inbox', `${this.name}: queued ${_audioPaths.length} voice-note audio clip(s) for native input_audio`);
        }
      } catch (e) {
        channel.log('inbox', `${this.name}: failed to queue inbox audio: ${e?.message || e}`);
      }
    }

    // ── Language detection (ONLY for messages from the user) ─────────
    // The inbox classifier detects the natural language of each user
    // message and writes it to `agent.state.userLanguage`. There is no
    // LLM-facing tool for changing language — the ear handles it.
    //
    // Strict check: only `from === 'user'` triggers a language change.
    // Agent-to-agent broadcasts (where `from` is an agent name) MUST
    // NEVER modify the active language.
    if (msg.from === 'user' && result?.language && this.state) {
      const prev = this.state.userLanguage || null;
      if (result.language !== prev) {
        this.state.userLanguage = result.language;
        // Keep the global mirror in sync for legacy readers.
        globalThis.__koiUserLanguage = result.language;
        channel.log('inbox', `${this.name}: userLanguage ${prev || '(none)'} → ${result.language}`);
      }
    }

    // Apply the classifier decision (new_task / modify_task / noop)
    // to the local state. Each branch writes to context memory so the
    // LLM has visibility of what happened, but NONE of them returns
    // early — delivery to the agent happens ONCE at the end.
    if (kind === 'new_task' && result.rewrittenTask && queue) {
      const added = queue.add({
        subject: result.rewrittenTask.subject,
        description: result.rewrittenTask.description || msg.text,
        owner: this.name,
      });
      channel.log('inbox', `${this.name}: queued new task #${added.id} "${added.subject}"`);
      contextMemory.add(
        'user',
        `[INBOX] New message from ${msg.from}: "${msg.text}"\nQueued as task #${added.id}: ${added.subject}`,
        null,  // No medium-term summary — expires after short-term
        null
      );
    } else if (kind === 'modify_task' && result.targetTaskId && result.rewrittenTask) {
      // Source-aware modification. The global classifier tells us
      // exactly where the target lives (taskManager plan vs some
      // agent's workQueue) via `result.target.source`. Fallback path
      // for legacy local-classifier results (no `target` object): the
      // target is assumed to live in this agent's own workQueue.
      const _source = result.target?.source || `workqueue:${this.name}`;

      // When MessageInbox._applyCrossAgentModifyIfNeeded already did the
      // queue rewrite, inbox push, and abort-in-flight from the
      // background (so System didn't have to drain first while blocked
      // in a delegate await), skip the duplicate work. We still need to
      // record the [INBOX] note into THIS agent's contextMemory so its
      // next LLM turn has a trace of what happened.
      if (result._crossAgentApplied) {
        contextMemory.add(
          'user',
          `[INBOX] Message from ${msg.from}: "${msg.text}"\nApplied as modification to ${_source}#${result.targetTaskId}: ${result.rewrittenTask.subject}`,
          null,
          null,
        );
      } else {
        const _applied = await this._applyTargetedModify({
          msg,
          source: _source,
          targetId: result.targetTaskId,
          rewrite: result.rewrittenTask,
          contextMemory,
          localQueue: queue,
        });
        if (!_applied) {
          // Fallback: target vanished or source unresolvable → downgrade
          // to new_task on the root's own workQueue.
          channel.log('inbox', `${this.name}: modify_task target ${_source}#${result.targetTaskId} unresolved — falling back to new_task`);
          if (queue) {
            const added = queue.add({
              subject: result.rewrittenTask.subject,
              description: result.rewrittenTask.description || msg.text,
              owner: this.name,
            });
            contextMemory.add('user',
              `[INBOX] New message from ${msg.from}: "${msg.text}"\nQueued as task #${added.id}: ${added.subject}`,
              null, null);
          }
        }

        // Abort-in-flight: the global classifier flagged that a delegate
        // is actively executing this task AND the change is urgent
        // enough to interrupt. Each agent now owns its own
        // AbortController, so the abort is SCOPED to the target
        // delegate — System (usually awaiting the delegate's return)
        // is not collaterally cancelled. The reason 'modify' tells
        // the delegate's reactive loop to resume with the updated
        // task instead of exiting on abort.
        if (result.abortInFlight && result.targetDelegateAgent) {
          try {
            const _target = Agent._inboxRegistry?.get(String(result.targetDelegateAgent).toLowerCase());
            if (_target && typeof _target.abort === 'function') {
              _target.abort('modify');
              channel.log('inbox', `${this.name}: aborted ${result.targetDelegateAgent}'s in-flight LLM (reason=modify) so it re-reads the updated task`);
            } else {
              channel.log('inbox', `${this.name}: abort requested but target ${result.targetDelegateAgent} not resolvable — message waits for next iteration`);
            }
          } catch (err) {
            channel.log('inbox', `${this.name}: abort failed: ${err?.message || err}`);
          }
        }
      }
    } else if (kind === 'cancel_task' && result.targetTaskId) {
      // Cancel a specific task. The cross-agent immediate-apply path in
      // MessageInbox handles the workqueue deletion + inbox push +
      // abort(reason='cancel'); here we just write the bookkeeping note
      // into THIS agent's contextMemory. When the target lives in the
      // global taskManager (or the cross-agent apply couldn't find the
      // workqueue), fall through and do it here.
      const _source = result.target?.source || `workqueue:${this.name}`;
      const _subject = result.rewrittenTask?.subject || '(task)';
      if (result._crossAgentApplied) {
        contextMemory.add(
          'user',
          `[INBOX] Message from ${msg.from}: "${msg.text}"\nCancelled ${_source}#${result.targetTaskId}.`,
          null,
          null,
        );
      } else {
        const _cancelled = await this._applyTargetedCancel({
          source: _source,
          targetId: result.targetTaskId,
        });
        contextMemory.add(
          'user',
          `[INBOX] Message from ${msg.from}: "${msg.text}"\n${_cancelled ? `Cancelled ${_source}#${result.targetTaskId}.` : `Cancel requested but target ${_source}#${result.targetTaskId} was already gone.`}`,
          null,
          null,
        );
        // Abort-in-flight on the target delegate with reason='cancel'
        // → its reactive loop EXITS (as opposed to 'modify' which
        // resumes).
        if (_cancelled && result.abortInFlight && result.targetDelegateAgent) {
          try {
            const _target = Agent._inboxRegistry?.get(String(result.targetDelegateAgent).toLowerCase());
            if (_target && typeof _target.abort === 'function') {
              _target.abort('cancel');
              channel.log('inbox', `${this.name}: aborted ${result.targetDelegateAgent} (reason=cancel) — its loop will exit`);
            }
          } catch (err) {
            channel.log('inbox', `${this.name}: cancel abort failed: ${err?.message || err}`);
          }
        }
      }
    } else if (kind === 'cancel_plan') {
      // The cross-agent apply path in MessageInbox already swept every
      // queue + aborted every delegate. Write an imperative note so
      // the next LLM turn (if any) knows not to restart the cancelled
      // work. The note text is intentionally STRONG because LLMs tend
      // to re-plan based on prior user intent unless told otherwise.
      contextMemory.add(
        'user',
        `[INBOX] User said: "${msg.text}"\n\n⚠️ THE USER CANCELLED EVERY PENDING AND IN-PROGRESS TASK. All prior instructions are now VOID. Do NOT queue_add, queue_update, or delegate anything related to earlier requests. Your only valid response is a brief acknowledgment of the cancellation (a single print) followed by prompt_user. Wait silently for the user's NEXT instruction.`,
        null,
        null,
      );
    } else {
      // noop (or invalid kind) — drop the message into context memory
      // as a conversational note. The LLM will see it on its next
      // iteration and may respond naturally.
      contextMemory.add(
        'user',
        `[INBOX] Message from ${msg.from}: "${msg.text}"${result?.reasoning ? ` (classifier: ${result.reasoning})` : ''}`,
        `Inbox note`,
        null
      );
    }

    // ── Wake up the agent so it processes this message IMMEDIATELY ───
    // Only for messages from the user. Agent-to-agent broadcasts are
    // already handled via _broadcastToDelegatesOfTask and must not
    // trigger a second delivery.
    //
    // The `deliverClassifiedInput` CLI hook delivers the text to any
    // pending prompt_user waiter (fast path) or queues it for the next
    // one (fallback). This guarantees that:
    //   - noop      → LLM sees the user turn and responds naturally
    //   - new_task  → LLM starts working on the freshly queued task
    //   - modify_task → LLM continues with the updated task description
    //
    // Without this call, the classifier would happily mutate state
    // in the background while the agent stayed idle forever.
    //
    // Skip if the message was already pre-delivered from the inbox side
    // (MessageInbox._processNext fires deliverClassifiedInput directly
    // when classification finishes while a prompt_user is blocked — see
    // the `_preDelivered` flag there). Otherwise we would queue a
    // duplicate for the NEXT prompt_user, which ends up processed as a
    // second user message and creates ghost tasks.
    if (msg.from === 'user' && !msg._preDelivered) {
      try {
        const _deliver = Agent._cliHooks?.deliverClassifiedInput;
        if (typeof _deliver === 'function') {
          // Deliver text + attachments so a voice note / image sent while busy
          // reaches the prompt_user result intact (audio then rides as native
          // input_audio instead of being dropped).
          _deliver({ text: msg.text, attachments: msg.attachments || [] });
          channel.log('inbox', `${this.name}: delivered classified input to agent (${kind})${msg.attachments?.length ? ` (+${msg.attachments.length} attachment(s))` : ''}`);
        }
      } catch (err) {
        channel.log('inbox', `${this.name}: deliverClassifiedInput failed: ${err?.message || err}`);
      }
    }
  }

  /**
   * Broadcast an inbox message to every delegate agent that is currently
   * running as a consequence of a specific parent task.
   *
   * A delegate is "linked" to a parent task if its `_parentTaskKey` field
   * matches the given taskId. We find them via Agent._inboxRegistry and
   * push the message into their inbox (where their own classifier will
   * re-apply the same algorithm recursively).
   *
   * @param {string} parentTaskId
   * @param {import('./message-inbox.js').InboxMessage} msg
   */
  /**
   * Apply a classified cancel_task on the right container. Used as a
   * fallback when the cross-agent immediate-apply in MessageInbox
   * didn't handle it (e.g. source=taskManager, or the target agent's
   * workQueue wasn't in the registry at the time).
   *
   *   - `source === 'taskManager'`      → mark plan task as deleted.
   *   - `source === 'workqueue:<Agent>'` → mark that agent's queue item deleted.
   *
   * Returns true when the cancel was applied, false when the target
   * was already gone (caller logs accordingly).
   */
  async _applyTargetedCancel({ source, targetId }) {
    const strId = String(targetId);
    if (source === 'taskManager') {
      try {
        const { taskManager } = await import('../state/task-manager.js');
        const existing = taskManager.get(strId);
        if (!existing || existing.status === 'deleted' || existing.status === 'completed') return false;
        taskManager.update(strId, { status: 'deleted' });
        channel.log('inbox', `${this.name}: cancelled taskManager#${strId} "${existing.subject}"`);
        return true;
      } catch (err) {
        channel.log('inbox', `${this.name}: taskManager cancel failed: ${err.message}`);
        return false;
      }
    }

    if (source.startsWith('workqueue:')) {
      const agentName = source.substring('workqueue:'.length);
      let queue = null;
      if (agentName.toLowerCase() === String(this.name || '').toLowerCase()) {
        queue = this._workQueue || this.workQueue;
      } else {
        const targetAgent = Agent._inboxRegistry?.get(agentName.toLowerCase()) || null;
        queue = targetAgent?._workQueue || null;
      }
      if (!queue) return false;
      let existing;
      try { existing = queue.get(strId); } catch { existing = null; }
      if (!existing || existing.status === 'deleted' || existing.status === 'completed') return false;
      try {
        queue.update(strId, { status: 'deleted' });
        channel.log('inbox', `${this.name}: cancelled workqueue:${agentName}#${strId} "${existing.subject}"`);
        return true;
      } catch (err) {
        channel.log('inbox', `${this.name}: workqueue cancel failed: ${err.message}`);
        return false;
      }
    }

    return false;
  }

  /**
   * Apply a classified modify_task on the right container.
   *
   *   - `source === 'taskManager'`      → edit the plan task globally.
   *   - `source === 'workqueue:<Agent>'` → edit that agent's work queue.
   *
   * Returns true when the modification was applied, false when the
   * target vanished (caller should fall back to new_task).
   */
  async _applyTargetedModify({ msg, source, targetId, rewrite, contextMemory, localQueue }) {
    if (source === 'taskManager') {
      try {
        const { taskManager } = await import('../state/task-manager.js');
        const existing = taskManager.get(String(targetId));
        if (!existing || existing.status === 'deleted') return false;
        taskManager.update(String(targetId), {
          subject: rewrite.subject,
          description: rewrite.description || existing.description,
          ...(rewrite.activeForm ? { activeForm: rewrite.activeForm } : {}),
        });
        channel.log('inbox', `${this.name}: modified taskManager#${targetId} "${rewrite.subject}"`);
        contextMemory.add(
          'user',
          `[INBOX] Message from ${msg.from}: "${msg.text}"\nApplied as modification to plan task #${targetId}: ${rewrite.subject}`,
          null,
          null,
        );
        if (existing.status === 'in_progress') {
          this._broadcastToDelegatesOfTask(String(targetId), msg);
        }
        return true;
      } catch (err) {
        channel.log('inbox', `${this.name}: taskManager modify failed: ${err.message}`);
        return false;
      }
    }

    if (source.startsWith('workqueue:')) {
      const agentName = source.substring('workqueue:'.length);
      // Find the target agent instance (for inbox push) AND its
      // workQueue (for the update). When the target IS this agent,
      // reuse the already-resolved `localQueue` to avoid double lookup.
      let queue = null;
      let targetAgent = null;
      if (agentName.toLowerCase() === String(this.name || '').toLowerCase()) {
        queue = localQueue || this._workQueue || this.workQueue;
        targetAgent = this;
      } else {
        targetAgent = Agent._inboxRegistry?.get(agentName.toLowerCase()) || null;
        queue = targetAgent?._workQueue || null;
      }
      if (!queue) return false;
      let existing;
      try { existing = queue.get(String(targetId)); } catch { existing = null; }
      if (!existing || existing.status === 'deleted') return false;

      queue.update(String(targetId), {
        subject: rewrite.subject,
        description: rewrite.description || existing.description,
        replaceDescription: true,
      });

      // Mirror the subject/activeForm into the taskManager's UI panel
      // if a plan task with the same subject is in_progress — keeps
      // the live task chip in sync with the user's rewording.
      if (existing.status === 'in_progress' && rewrite.activeForm) {
        try {
          const { taskManager } = await import('../state/task-manager.js');
          const tmTasks = taskManager.list();
          const match = tmTasks.find(t =>
            t.status === 'in_progress' &&
            (t.subject === existing.subject || t.subject === rewrite.subject)
          );
          if (match) {
            taskManager.update(match.id, {
              subject: rewrite.subject,
              activeForm: rewrite.activeForm,
            });
          }
        } catch (err) {
          channel.log('inbox', `${this.name}: panel update failed: ${err.message}`);
        }
      }

      channel.log('inbox', `${this.name}: modified workqueue:${agentName}#${targetId} "${rewrite.subject}"`);
      contextMemory.add(
        'user',
        `[INBOX] Message from ${msg.from}: "${msg.text}"\nApplied as modification to ${agentName}'s task #${targetId}: ${rewrite.subject}`,
        null,
        null,
      );

      // Deliver an IMPERATIVE update note to the target agent's inbox
      // when it's not ourselves. Same reason as in MessageInbox's
      // cross-agent helper: a one-liner "[INBOX] user said X" gets
      // outweighed by the original task spec the delegate received at
      // boot. Restate the new subject/description explicitly so the
      // LLM knows to switch.
      if (targetAgent && targetAgent !== this && typeof targetAgent._inbox?.push === 'function') {
        try {
          const _newSubject = rewrite.subject || existing.subject;
          const _newDesc = rewrite.description || existing.description || '';
          const _noteText =
            `⚠️ TASK UPDATED by user mid-execution.\n\n` +
            `User said: "${msg.text}"\n\n` +
            `Your new task supersedes the original task spec you received at boot. Use THIS as your authoritative instruction going forward:\n\n` +
            `  NEW SUBJECT: ${_newSubject}\n` +
            `  NEW DESCRIPTION: ${_newDesc}\n\n` +
            `Do NOT continue with the previous subject. Discard any work-in-progress specific to the old task. Re-plan from here.`;
          targetAgent._inbox.push({
            from: this.name,
            text: _noteText,
            attachments: msg.attachments,
            correlationId: msg.correlationId,
            parentTaskId: String(targetId),
          });
          channel.log('inbox', `${this.name}: pushed modification note to ${agentName}'s inbox (task #${targetId}, new subject="${_newSubject}")`);
        } catch (err) {
          channel.log('inbox', `${this.name}: inbox push to ${agentName} failed: ${err?.message || err}`);
        }
      } else if (existing.status === 'in_progress') {
        // Fallback: couldn't find agent instance — try parentTaskKey
        // broadcast in case some delegate's key happens to match.
        this._broadcastToDelegatesOfTask(String(targetId), msg);
      }
      return true;
    }

    // Unknown source shape — signal fallback to new_task.
    return false;
  }

  _broadcastToDelegatesOfTask(parentTaskId, msg) {
    let count = 0;
    for (const [, agent] of Agent._inboxRegistry) {
      if (agent === this) continue;
      if (String(agent._parentTaskKey || '') === String(parentTaskId)) {
        agent._inbox.push({
          from: this.name,
          text: msg.text,
          attachments: msg.attachments,
          correlationId: msg.correlationId,
          parentTaskId, // marks this as a downstream broadcast — skips re-classification
        });
        count++;
      }
    }
    if (count > 0) {
      channel.log('inbox', `${this.name}: broadcast task #${parentTaskId} update to ${count} delegate(s)`);
    }
  }

  async handle(eventName, args, _fromDelegation = false, _parentAnswerFn = null) {
    // Stash a "what is this turn ABOUT?" hint so the Context Compiler
    // (system-prompt-builder._runContextCompiler) can use it as the
    // semantic query for RMH retrieval. Workers/Planners never have a
    // `_lastUserMessage` (they don't talk to the user directly); their
    // task brief is the next best thing. Falls back through:
    //   args.description / args.subject / args.task / args.instruction /
    //   args.intent / args.title — covers every shape delegates send
    //   each other in the codebase. Plain strings (some legacy paths)
    //   pass through too.
    if (args != null) {
      let txt = '';
      if (typeof args === 'string') txt = args;
      else if (typeof args === 'object') {
        txt = args.description
          || args.subject
          || (typeof args.task === 'string' ? args.task : args.task?.description)
          || args.instruction
          || args.intent
          || args.title
          || '';
      }
      if (txt) this._currentTaskText = String(txt).slice(0, 800);
      // What this run is doing, for the memory query of an agent with no person typing (23/11/2026): the handler and
      // its arguments are stable for the whole run, unlike the last tool result.
      this._currentHandler = eventName;
      try { this._currentArgsText = typeof args === 'string' ? args.slice(0, 400) : JSON.stringify(args).slice(0, 400); }
      catch { this._currentArgsText = ''; }

      // Pick up the workflow-run workspace dir when the delegate carries one.
      // run-workflow.js → agent.js delegate-site sets `args.workflowWorkspace`
      // and `args.workflowRunId` on the delegate payload; stashing them here
      // lets system-prompt-builder surface the path in RUNTIME CONTEXT so the
      // executing agent doesn't have to parse it out of the task description.
      if (typeof args === 'object' && args && args.workflowWorkspace) {
        this._currentWorkflowWorkspace = String(args.workflowWorkspace);
        if (args.workflowRunId) {
          this._currentWorkflowRunId = String(args.workflowRunId);
        }
      }
    }

    // ── @mention auto-resolution ─────────────────────────────────────
    // Scan args for `@handle` tokens and resolve each one against the
    // MediaLibrary. This way a workflow / skill / task description
    // that says "Generate a video of @sara walking on the beach" can
    // be acted on directly: the agent sees a `## RESOLVED @MENTIONS`
    // block listing `@sara → /abs/path/to/sara.png` AND the image
    // bytes ride along the multimodal pipeline on the next LLM call.
    // Without this the agent has to manually `recall_memory` or grep
    // the description for a path that isn't there — exactly the
    // user-reported regression where Worker called recall_memory for
    // "@sara imagen path archivo portrait" instead of just using it.
    //
    // The mutation is best-effort and fully optional: if the
    // MediaLibrary is unavailable, the handle is unknown, or the row
    // sits on a missing file, we leave args untouched and the agent
    // falls back to its prior behaviour (which still works, just
    // requires the recall_memory roundtrip).
    if (args != null && typeof args === 'object') {
      try {
        await this._autoResolveMentionsInArgs(args);
      } catch (e) {
        channel.log('agent', `${this.name}: mention auto-resolve failed: ${e.message}`);
      }
    }

    // Bootstrap CLI layer (e.g. Ink) early — before any stdout writes.
    // When KOI_CLI_MODE is set, dynamically import the bootstrap module
    // which sets up providers on cliLogger, cliInput, cliSelect, and Agent.
    // The runtime never imports UI modules directly — only the bootstrap does.
    // The bootstrap module path is injected via KOI_CLI_BOOTSTRAP_PATH env var,
    // set by the CLI tool (e.g. koi-cli) before spawning the runtime process.
    if (process.env.KOI_CLI_MODE === '1' && !Agent._cliBootstrapped) {
      Agent._cliBootstrapped = true;
      const bootstrapPath = process.env.KOI_CLI_BOOTSTRAP_PATH;
      if (bootstrapPath) {
        const { bootstrapInk } = await import(bootstrapPath);
        await bootstrapInk();
        // After bootstrap, _cliHooks is set — register slash commands from command-registry
        if (Agent._cliHooks?.onSlashCommands) {
          const registryPath = process.env.KOI_CLI_COMMAND_REGISTRY_PATH;
          if (registryPath) {
            const { getCommandList } = await import(registryPath);
            const cmds = await getCommandList();
            Agent._cliHooks.onSlashCommands(cmds);
          }
        }
      }
      // Note: We no longer prompt for missing API keys here. The GUI handles
      // all credential setup via the Welcome dialog and the Settings → Models
      // tab. Showing a terminal-style "Enter your OpenAI API key" prompt in
      // the chat panel was confusing and duplicated that UX.
    }

    // In GUI mode, wait for the Flutter client to connect via WebSocket
    // before doing anything. The WS server creates globalThis.__guiClientReady
    // in its constructor (before any agent code runs). Without this wait,
    // background indexing and prompt_user fire before anyone is listening.
    if (process.env.KOI_GUI_MODE === '1' && !_fromDelegation && globalThis.__guiClientReady) {
      channel.log('agent', `${this.name}: Waiting for GUI client to connect...`);
      await globalThis.__guiClientReady;
      channel.log('agent', `${this.name}: GUI client connected`);

      // SECOND handshake gate: wait for the GUI to either announce its
      // resume target (`resumeSession` → display-log writer re-pointed)
      // or confirm there's no resume coming (grace timeout, ~800 ms).
      // Without this, the fast-start `prompt_user` below races the
      // `resumeSession` flow and lands in the FRESH-session display log
      // instead of the resumed one — the GUI's chat tab keeps spinning
      // forever waiting for a prompt under the resumed session id that
      // was orphaned in a session it doesn't open. See ws-protocol-server.js
      // (`_resolveSessionGate`) for the resolver wiring.
      if (globalThis.__guiSessionResolved) {
        await globalThis.__guiSessionResolved;
        channel.log('agent', `${this.name}: GUI session handshake settled`);
      }
    }

    // Fire-and-forget: start project indexing in background (once per process).
    // Skip when no real project is open — indexing a user's home directory
    // takes forever, burns CPU, and sends thousands of wasted embedding
    // requests for system headers (Homebrew, SDKs, etc.).
    if (process.env.KOI_CLI_MODE === '1' && !Agent._indexingStarted) {
      const _root = process.env.KOI_PROJECT_ROOT || process.cwd();
      const _home = (process.env.HOME || process.env.USERPROFILE || '').replace(/[\\/]+$/, '');
      const _normRoot = _root.replace(/[\\/]+$/, '');
      const _isHome = _home && _normRoot === _home;
      // Background semantic indexing is OFF BY DEFAULT — opt-in via
      // KOI_ENABLE_AUTO_INDEX=1. Indexing was kicking off on every
      // session start and burning CPU / embeddings credits for projects
      // that never use semantic_search. Search tools still fall back to
      // grep when the index isn't built, so nothing breaks; users who
      // want the index can set the env var (or we can wire a `/index`
      // command later).
      const _enabled = process.env.KOI_ENABLE_AUTO_INDEX === '1';
      if (!_enabled || _isHome) {
        Agent._indexingStarted = true; // prevent retries
        channel.log('background', `Background indexing skipped: ${
          _isHome
            ? 'project root is $HOME'
            : 'disabled by default (set KOI_ENABLE_AUTO_INDEX=1 to enable)'
        }`);
      } else {
        Agent._indexingStarted = true;
        channel.log('background', `Background indexing triggered by agent "${this.name}" on event "${eventName}"`);
        this._startBackgroundIndexing().catch(err => {
          channel.log('background', `Background indexing failed: ${err?.message || err}`);
        });
      }
    }

    if (!_fromDelegation) {
      channel.progress(`🤖 \x1b[1m\x1b[38;2;173;218;228m${this.name}\x1b[0m \x1b[38;2;185;185;185m${eventName}...\x1b[0m`);
    }

    // Emit live lifecycle events so the GUI footer can show which agents
    // are currently working (and with which skills). Delegate invocations
    // must also fire these — otherwise the footer never learns about
    // Worker/Explorer/etc., and skillActivated events have no agent to
    // attach skills to. A unique instanceId per invocation lets the UI
    // distinguish parallel delegates of the same agent. Paired end is
    // fired in finally below so we never leak a "running" state on errors.
    const _instanceId = `${this.name}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    channel.agentStarted?.({
      name: this.name,
      instanceId: _instanceId,
      event: eventName,
      isDelegate: _fromDelegation,
      skills: Array.isArray(this.state?.skills) ? [...this.state.skills] : [],
    });
    try {
      if (_fromDelegation) {
        // Delegated invocations run inside an isolated state context so
        // parallel delegates of the same agent don't share/overwrite each
        // other's phase. Seed it with THIS invocation's UI instanceId so
        // skill-activation events can carry it — parallel delegates share
        // the same `name` ("Worker"), so the footer can only attach skills
        // to the right row by instanceId, not name. Lives in the isolated
        // state (NOT on `this`) precisely so parallel invocations don't
        // overwrite each other's id.
        const freshState = { _uiInstanceId: _instanceId };
        return await _invocationStateStorage.run(freshState, () =>
          this._handleInner(eventName, args, _fromDelegation, _parentAnswerFn)
        );
      }
      this._rootState._uiInstanceId = _instanceId;
      return await this._handleInner(eventName, args, _fromDelegation, _parentAnswerFn);
    } finally {
      channel.agentEnded?.({ name: this.name, instanceId: _instanceId });
    }
  }

  async _handleInner(eventName, args, _fromDelegation, _parentAnswerFn) {
    const handler = this.handlers[eventName];
    if (!handler) {
      channel.clear();
      channel.error(`🤖 \x1b[1m\x1b[38;2;173;218;228m${this.name}\x1b[0m No handler for event: ${eventName}`);
      throw new Error(`Agent ${this.name} has no handler for event: ${eventName}`);
    }

    // ── Task-typed parameter auto-enqueue ──────────────────────────────────
    // When the handler declares a parameter of type Task (e.g., on develop(task: Task)),
    // the runtime resolves the task from the global TaskManager (by id) or enqueues
    // it in the agent's own WorkQueue (by value). The global TaskManager is only
    // for tasks created by the Planner — delegation by value goes to the agent's queue.
    if (handler.__paramTypes__) {
      const taskParam = Object.entries(handler.__paramTypes__).find(([, t]) => t === 'Task');
      if (taskParam && args) {
        const { taskManager } = await import('../state/task-manager.js');
        let task = null;

        // 1. If a task id is provided, fetch from the global TaskManager
        //    (these are Planner-created tasks)
        const _tid = args.id || args.taskId;
        if (_tid) {
          task = taskManager.get(String(_tid));
          if (task) {
            const updates = { owner: this.name };
            if (task.status === 'pending') updates.status = 'in_progress';
            taskManager.update(String(task.id), updates);
            args = task;
            // Record the parent task id so inbox broadcast can find this
            // delegate when the parent modifies the same task via its
            // inbox classifier. Best-effort — ids may collide with
            // other agents' WorkQueue ids; the receiving classifier will
            // no-op on mismatches.
            this._parentTaskKey = String(task.id);
            channel.log('task', `[${this.name}] Working on task #${task.id}: ${task.subject}`);
          }
        }

        // 2. By value (no id) — enqueue in the agent's own WorkQueue, not the global TaskManager.
        //    The agent sees it as its current task via args.
        if (!task && (args.subject || args.description)) {
          const { WorkQueue } = await import('../state/work-queue.js');
          if (!this._workQueue) this._workQueue = new WorkQueue(this.name);
          const queueItem = this._workQueue.add({
            subject: args.subject || args.description?.substring(0, 80) || 'Delegated task',
            description: args.description || '',
            owner: this.name,
          });
          this._workQueue.update(queueItem.id, { status: 'in_progress' });
          // Merge queue item fields into args so the agent sees them
          args = { ...args, ...queueItem };
          // If the caller explicitly passed a parent task id via args,
          // record it so inbox broadcast can find us. Used when a parent
          // agent wants to establish the link explicitly.
          if (args._parentTaskKey) this._parentTaskKey = String(args._parentTaskKey);
          channel.log('task', `[${this.name}] Enqueued in own queue: #${queueItem.id}: ${queueItem.subject}`);
        }
      }
    }

    try {
      // Check if handler is playbook-only (has __playbookOnly__ flag)
      if (handler.__playbookOnly__) {
        const playbookText = handler.__playbookFn__
          ? await handler.__playbookFn__(args, this.state, this)
          : handler.__playbook__;
        const result = await this.executePlaybookHandler(eventName, playbookText, args, _fromDelegation, handler.__playbookFn__ || null, _parentAnswerFn);
        channel.clear();
        return result;
      }

      // Execute handler with agent context
      const result = await handler.call(this, args);
      channel.clear();
      return result;
    } catch (error) {
      channel.clear();
      // Don't log NO_AGENT_HANDLER errors - they'll be handled in runtime.js
      if (!error.message || !error.message.startsWith('NO_AGENT_HANDLER:')) {
        channel.error(`[${this.name}] Error in ${eventName}: ${error.message}`);

        // Apply resilience if configured
        if (this.resilience?.retry_max_attempts) {
          console.log(`[Agent:${this.name}] Applying resilience policy...`);
          // TODO: Implement retry logic
        }
      }

      throw error;
    } finally {
      // Clear the parent-task link — the invocation is over so inbox
      // broadcasts should no longer target this agent.
      this._parentTaskKey = null;
    }
  }

  /**
   * Sleep until a new inbox message arrives (or until `timeoutMs` expires).
   * Resolves with `true` if woken by an inbox event, `false` on timeout.
   *
   * Used by an idle main loop that has no work to do and wants to avoid
   * burning LLM calls while waiting for the user. Safe to call from any
   * iteration — the wake-up promise is recreated after each resolution.
   *
   * @param {number} [timeoutMs=0]  — 0 = no timeout (wait forever)
   * @returns {Promise<boolean>}
   */
  _waitForWakeup(timeoutMs = 0) {
    if (!this._wakeupPromise) {
      this._wakeupPromise = new Promise((resolve) => {
        this._wakeupResolve = resolve;
      });
    }
    if (timeoutMs > 0) {
      return Promise.race([
        this._wakeupPromise.then(() => true),
        new Promise((r) => setTimeout(() => r(false), timeoutMs)),
      ]);
    }
    return this._wakeupPromise.then(() => true);
  }

  async executePlaybookHandler(eventName, playbook, args, _fromDelegation = false, playbookFn = null, _parentAnswerFn = null) {
    // Initialize LLM provider if not already done
    if (!this.llmProvider) {
      this.llmProvider = new LLMProvider(this.llm);
      // Register the provider so the conversations index pipeline
      // (state/conversations.js, fed by session-tracker.saveConversation)
      // can call simpleChat + getEmbedding without having to mint its
      // own provider. setter is no-op once a provider is bound — we
      // never want a delegate's secondary provider to override the
      // root agent's.
      setConversationIndexProvider(this.llmProvider);
      // Arm the pending-jobs recovery watcher (idempotent). Scans
      // `~/.koi/pending-jobs/` for media-generation jobs whose poller
      // died — picks them up, polls fal until terminal, downloads,
      // and assigns the result to the original clip. Critical for
      // long video generations where a hot-reload / engine crash /
      // ws flap mid-poll would otherwise lose the job. See
      // pending-jobs-watcher.js for the full design.
      // Braxil's media-job recovery: never inside a backend (KOI_EMBEDDED), where no Braxil job exists (23/11/2026).
      if (process.env.KOI_EMBEDDED !== '1') import('../state/pending-jobs-watcher.js')
        .then(({ startPendingJobsWatcher }) => startPendingJobsWatcher())
        .catch((err) => channel.log('jobs', `pending-jobs watcher init failed: ${err?.message || err}`));
    }

    // Prepare context with args and state
    const context = {
      args,
      state: this.state
    };

    // Get available skill functions for tool calling
    const tools = this.getSkillFunctions();

    // Extract playbook content if it's an object (transpiler stores it as {type, content}).
    // Cache-aware structured results { _cacheKey, static, dynamic } pass through as-is.
    const playbookContent = typeof playbook === 'object' && playbook?._cacheKey !== undefined
      ? playbook  // structured compose result — handled by playbookResolver
      : typeof playbook === 'object' && playbook?.content
        ? playbook.content
        : playbook;

    // Evaluate template string with context (interpolate ${...} expressions)
    // Create a function that evaluates the template in the context of args and state
    // Wraps args/state in Proxy so undefined properties resolve to "" instead of "undefined"
    const evaluateTemplate = (template, context) => {
      try {
        // Safe string substitution: replace {{args.path}}, {{state.path}} patterns
        // (canonical syntax) and legacy ${args.path}, ${state.path} for backward compat.
        // This avoids new Function / eval entirely, so code examples in playbooks
        // (e.g. JS template literals like `User ${route.params.userId}`) are never executed.
        const resolve = (ns, path) => {
          const root = ns === 'args' ? (context.args || {}) : (context.state || {});
          if (!path) return typeof root === 'object' ? JSON.stringify(root) : String(root);
          const parts = path.split('.');
          let val = root;
          for (const part of parts) {
            if (val == null) return '';
            val = val[part];
          }
          return val == null ? '' : (typeof val === 'object' ? JSON.stringify(val) : String(val));
        };
        // {{args.X}} / {{state.X}} — canonical syntax
        let result = template.replace(/\{\{(args|state)(?:\.([^}]*))?\}\}/g, (_, ns, path) => resolve(ns, path || ''));
        // ${args.X} / ${state.X} — legacy syntax (backward compat)
        result = result.replace(/\$\{(args|state)(?:\.([^}]*))?\}/g, (_, ns, path) => resolve(ns, path || ''));
        return result;
      } catch (error) {
        console.warn(`[Agent:${this.name}] Failed to evaluate playbook template: ${error.message}`);
        return template; // Return original if evaluation fails
      }
    };

    // Skip template evaluation for structured compose results (already fully resolved)
    const interpolatedPlaybook = typeof playbookContent === 'object' && playbookContent?._cacheKey !== undefined
      ? playbookContent
      : evaluateTemplate(playbookContent, context);

    // Use skillSelector for semantic skill selection instead of passing all skills
    // This improves accuracy by only passing relevant tools to the LLM
    let selectedTools = tools;
    if (typeof globalThis.skillSelector !== 'undefined' && interpolatedPlaybook) {
      try {
        selectedTools = await globalThis.skillSelector.selectSkillsForTask(interpolatedPlaybook, 2);
      } catch (error) {
        console.warn(`[Agent:${this.name}] Skill selection failed, using all skills: ${error.message}`);
        selectedTools = tools; // Fallback to all skills
      }
    }

    // Agent memory:
    // - Delegates always start fresh (per-invocation amnesia): no cross-task memory bleed
    //   and parallel delegates of the same type never race on this.contextMemoryState.
    //   ask_parent no longer re-invokes handle() — it resolves inline — so there is
    //   no "re-entry with saved state" case anymore.
    // - Non-delegates use this.contextMemoryState (persistent across user turns) unless amnesia.
    const memoryState = _fromDelegation
      ? null
      : (this.amnesia ? null : this.contextMemoryState);
    if (process.env.KOI_DEBUG_LLM) {
      const entryCount = memoryState?.entries?.length || 0;
      console.error(`[Agent:${this.name}] 🧠 Memory check: amnesia=${this.amnesia}, entries=${entryCount}, latent=SQLite`);
    }

    // If a compose-based playbookFn is provided, create a resolver that re-evaluates
    // it on each user turn (so compose blocks pick up runtime state changes).
    // Compose resolvers may produce images (via frame_server_state); these are stored
    // on agent._composePendingImages by _normalizeComposeResult and picked up here.
    const playbookResolver = playbookFn
      ? async () => {
          try {
            const rawText = await playbookFn(args, this.state, this);
            // Pick up any images produced by compose resolvers (stored via _normalizeComposeResult)
            playbookResolver._pendingImages = this._composePendingImages || null;
            this._composePendingImages = null;
            // Cache-aware structured result: pass through directly (no template eval needed)
            if (typeof rawText === 'object' && rawText?._cacheKey !== undefined) {
              return rawText;
            }
            const content = typeof rawText === 'object' && rawText.content ? rawText.content : rawText;
            return evaluateTemplate(content, { args, state: this.state });
          } catch {
            playbookResolver._pendingImages = null;
            return interpolatedPlaybook; // fallback to initial on error
          }
        }
      : null;

    // All agents use reactive loop mode (step by step, one action per LLM call)
    return await this._executePlaybookReactive(eventName, interpolatedPlaybook, args, context, memoryState, _fromDelegation, false, playbookResolver, _parentAnswerFn);
  }

  /**
   * Reactive agentic loop: LLM decides ONE action per iteration,
   * receives feedback, and adapts its strategy.
   * Uses ContextMemory for brain-inspired tiered memory management.
   */
  async _executePlaybookReactive(eventName, interpolatedPlaybook, args, context, memoryState = null, isDelegate = false, _isRecovery = false, playbookResolver = null, _parentAnswerFn = null) {
    // Initialize session tracker if session ID is set and tracker not yet created
    if (process.env.KOI_SESSION_ID && !sessionTracker) {
      initSessionTracker(
        process.env.KOI_SESSION_ID,
        process.env.KOI_PROJECT_ROOT || process.cwd()
      );
    }

    // Track the root (non-delegate) agent for slash commands like /memory
    if (!isDelegate) {
      Agent._rootAgent = this;
      // Load user-defined markdown agents (.koi/agents/*.md) once at startup
      try {
        const { initUserAgents } = await import('./md-agent-loader.js');
        await initUserAgents();
      } catch { /* non-fatal */ }
    }

    const session = new PlaybookSession({
      playbook: interpolatedPlaybook,
      agentName: this.name
    });
    this._activeSession = session; // Expose to actions (e.g. read_file image vision)
    session.actionContext.args = args;
    // A call from code (runtime/library.js) may cap the steps of every session it starts.
    session.maxSteps = getCallLimits()?.maxSteps || null;

    // Inject images propagated from parent agent (e.g. user attached a screenshot,
    // System consumed it, then delegated to developer — developer should see the image too)
    if (this._pendingImagesToPropagate?.length > 0) {
      session._pendingMcpImages = this._pendingImagesToPropagate;
      this._pendingImagesToPropagate = null;
    }

    // ── Task refresh: track assigned task for live feedback injection ────────
    // When a delegate has a taskId, we snapshot its description so we can detect
    // mid-flight updates (e.g. user feedback propagated by the System agent).
    const _refreshTaskId = isDelegate ? (args?.taskId || null) : null;
    let _refreshLastDesc = null;
    if (_refreshTaskId) {
      try {
        const { taskManager: _tmRef } = await import('../state/task-manager.js');
        const _t = _tmRef.get(String(_refreshTaskId));
        if (_t) _refreshLastDesc = _t.description;
      } catch { /* non-fatal */ }
    }

    // Delegates get a fresh isolated state so parallel delegations to the same agent
    // instance never contaminate each other or the base agent's persistent state.
    session.actionContext.state = isDelegate
      ? (this.state ? JSON.parse(JSON.stringify(this.state)) : {})
      : this.state;

    // If this loop was triggered by feedback (not a real session resume),
    // mark it so llm-provider.js doesn't inject "SESSION RESUMED".
    if (this._nextSessionIsContinuation) {
      session._isContinuation = true;
      this._nextSessionIsContinuation = false;
    } else {
      // Fresh task — drop any tool-doc expansions from the previous one.
      // Keeping them would carry stale "Tool schemas you recently
      // requested" entries into a new task that may not even use those
      // tools. The map is per-agent (delegates have their own), so this
      // only resets the top-level run.
      this._expandedTools = new Map();
    }

    // Expose session on the agent so actions (e.g. action_history) can read it
    this._activeSession = session;

    // Create ContextMemory and restore previous state.
    // Delegates use longer TTLs: they do focused multi-step tasks (read files →
    // implement) and must not forget file contents mid-task. The default TTL of 6
    // causes re-reading loops where the agent reads schema.ts 10+ times because
    // it compressed the content after 6 LLM calls.
    const projectRoot = process.env.KOI_PROJECT_ROOT || process.cwd();
    const sessionId = process.env.KOI_SESSION_ID;
    const latentDbPath = (projectRoot && sessionId)
      ? path.join(projectRoot, '.koi', 'sessions', sessionId, 'latent-vectors')
      : null;
    const contextMemory = new ContextMemory({
      agentName: this.name,
      llmProvider: this.llmProvider,
      shortTermTTL: isDelegate ? 20 : 6,
      mediumTermTTL: isDelegate ? 60 : 20,
      latentDbPath,
    });
    this._activeContextMemory = contextMemory;
    // Also store per-slot so parallel delegates don't race on this._activeContextMemory
    const _ctxMemSlotKey = channel.getCurrentSlotId() ?? '_main';
    _contextMemoryBySlot.set(_ctxMemSlotKey, contextMemory);

    if (memoryState) {
      contextMemory.restore(memoryState);
    }

    // A SESSION OF A LIBRARY CALL (library.js, `options.session`): the agent the caller called (never a delegate it
    // starts) begins with the session's earlier turns, each what came in, what the agent did and what it answered,
    // and leaves this run's for the call to save. The rest of a call from code stays amnesic, as before.
    const _callSession = isDelegate ? getCallSession() : null;
    if (_callSession && !_callSession.claimed && _callSession.agent === this) {
      _callSession.claimed = true;
      for (const m of sessionMessages(_callSession.state)) contextMemory._buffer.push(m);
      _callSession.run = { contextMemory, session, bufferStart: contextMemory._buffer.length };
    }

    // Conversation restore. Two cases:
    //   • Top-level agent (System): always restore on cold-start so
    //     "continue" / "sigue" after an app reopen has prior context.
    //   • Delegate (Worker / Planner): the parent normally hands us a
    //     `memoryState` so we inherit live context. But the FIRST
    //     turn after an app restart, the parent re-delegates from a
    //     cold restored state and may not pass memoryState (or pass
    //     an empty one). In that case, fall back to disk so the
    //     delegate isn't completely amnesic. We still skip restore
    //     when memoryState IS provided — the parent's live context
    //     wins over disk.
    const _shouldRestoreFromDisk = sessionTracker && !memoryState;
    if (_shouldRestoreFromDisk) {
      if (!isDelegate) {
        try {
          const history = sessionTracker.getHistory();
          if (history.length > 0) {
            context.sessionHistory = history.map(h => h.summary);
          }
        } catch { /* non-fatal */ }
      }

      // Restore context memory from previous session.
      try {
        const savedState = sessionTracker.loadConversation(this.name);
        if (savedState && Array.isArray(savedState.buffer)) {
          contextMemory.restore(savedState);
          const entryCount = (contextMemory._buffer && contextMemory._buffer.length) || 0;
          channel.log(
            'session',
            `Restored context memory for ${this.name} (${entryCount} buffered turns)`,
          );
        }
      } catch { /* non-fatal */ }

      // Input history is a top-level concern (the user's typing
      // history in the chat input) — don't restore for delegates.
      if (!isDelegate) {
        try {
          const loadHistory = (await import('../io/channel.js')).channel.loadHistory;
          const savedHistory = sessionTracker.loadInputHistory();
          if (savedHistory.length > 0) {
            loadHistory(savedHistory);
            channel.log('session', `Restored ${savedHistory.length} input history entries`);
          }
        } catch { /* non-fatal */ }
      }

      // Cross-agent session log replay (ALL agents — the user-visible
      // conversation is SHARED, not private).
      //
      // Every `user_input` + every visible assistant `print` is part of the
      // conversation the USER sees, so EVERY agent that may talk to the user
      // must have access to it. Per-agent `conversation-<name>.json` only
      // carries what THAT agent itself ran, which leaves two blind spots:
      //   • a DELEGATE has no access to the user input System routed to it
      //     (the "Diluvio Repentino re-asked" failure mode), AND
      //   • the COORDINATOR (System) has no access to a delegate's prints —
      //     e.g. a Worker watched a video and printed a full shot-list table
      //     to the user, then returned only a short summary. System never saw
      //     the table, so on "hazme un storyboard con esta info" it had no
      //     data and went hunting the filesystem for a file that doesn't
      //     exist. (Reported bug.)
      //
      // dialogue.jsonl is the canonical SESSION log of those user-visible
      // events across ALL agents in chronological order. We tail it and
      // replay the recent events into THIS agent's buffer — DEDUPED against
      // what it already has (so an agent never re-injects its own messages),
      // bounded so the prompt doesn't balloon. Tool noise (shell, read_file,
      // …) is intentionally excluded. Runs for every agent, delegate or root.
      {
        try {
          const dialoguePath = path.join(sessionTracker.gitDir, 'dialogue.jsonl');
          if (fs.existsSync(dialoguePath)) {
            const raw = fs.readFileSync(dialoguePath, 'utf8');
            const lines = raw.split('\n').filter(Boolean).slice(-40);
            // Track existing buffer content to avoid duplicates from
            // the per-agent restore above.
            const existing = new Set(
              (contextMemory._buffer || []).map((e) => `${e.role}|${(e.content || '').slice(0, 200)}`),
            );
            // Keep only meaningful events: user inputs (the user's
            // actual words) and visible assistant text (`print` or
            // `assistant_message` actions). Tool noise (shell,
            // read_file, etc.) is intentionally excluded — the
            // delegate doesn't need to relive every grep call to
            // understand what the user wants.
            const replay = [];
            for (const line of lines) {
              let entry;
              try { entry = JSON.parse(line); } catch { continue; }
              if (entry?.type === 'user_input') {
                const text = String(entry.text || '').trim();
                if (!text) continue;
                // Re-stitch the attachments bullet list when the entry
                // carries them — the root agent stored them as a
                // sibling field so the delegate can reconstruct the
                // exact "text + **Attached files:** …" body it would
                // have seen if it had been the one running prompt_user.
                let content = text;
                const _atts = Array.isArray(entry.attachments) ? entry.attachments.filter(a => a && a.path) : [];
                if (_atts.length > 0) {
                  const _bullets = _atts.map(a => `- ${a.path}`).join('\n');
                  content = `${text}\n\n**Attached files:**\n${_bullets}`;
                }
                replay.push({ role: 'user', content });
              } else if (entry?.type === 'action') {
                const intent = entry.intent || '';
                if (intent !== 'print' && intent !== 'assistant_message' && intent !== 'show_result') continue;
                let text = '';
                try {
                  const parsed = typeof entry.result === 'string' ? JSON.parse(entry.result) : entry.result;
                  text = parsed?.message || parsed?.text || '';
                } catch { /* ignore */ }
                text = String(text || '').trim();
                if (!text) continue;
                replay.push({ role: 'assistant', content: text });
              }
            }
            // ── Attachment paths ALWAYS prevail ───────────────────────
            // A file the user attached is CRITICAL conversation data the
            // agent must never "forget": its absolute path is the only
            // clean way to re-open it (read_file) instead of hunting the
            // disk (`find ~/.koi -name "*pepsi*"` → another session's
            // file). The 40-line tail above + the 12-event cap below can
            // push an early attachment out of the window (a video attached
            // first, then dozens of tool calls). So scan the FULL dialogue
            // — not just the tail — and pin EVERY user_input that carries
            // attachments, independent of both caps. This ALSO recovers
            // attachments sent with NO accompanying text, which the
            // `if (!text) continue` in the replay loop above silently drops.
            const pinnedAtt = [];
            for (const line of raw.split('\n')) {
              const t = line.trim();
              if (!t) continue;
              let entry;
              try { entry = JSON.parse(t); } catch { continue; }
              if (entry?.type !== 'user_input') continue;
              const _atts = Array.isArray(entry.attachments)
                ? entry.attachments.filter(a => a && a.path) : [];
              if (_atts.length === 0) continue;
              const _text = String(entry.text || '').trim();
              const _bullets = _atts.map(a => `- ${a.path}`).join('\n');
              const content = `${_text ? _text + '\n\n' : ''}**Attached files:**\n${_bullets}`;
              pinnedAtt.push({ role: 'user', content });
            }
            // Generous bound so a pathological session can't flood the
            // prompt, while keeping every attachment a real session would
            // ever have ("always prevail" in practice).
            const pinnedTail = pinnedAtt.slice(-20);

            // Cap the GENERAL replay to the last 12 events so we surface
            // "what just happened" without flooding the prompt with the
            // entire session history. Attachments are injected FIRST and
            // are exempt from this cap (deduped against the tail so a
            // recent attachment isn't added twice).
            const tail = replay.slice(-12);
            let injected = 0;
            for (const msg of [...pinnedTail, ...tail]) {
              const key = `${msg.role}|${(msg.content || '').slice(0, 200)}`;
              if (existing.has(key)) continue;
              contextMemory.add(msg.role, msg.content);
              existing.add(key);
              injected++;
            }
            if (injected > 0) {
              channel.log(
                'session',
                `Replayed ${injected} cross-agent dialogue events into ${this.name} (shared user-visible conversation)`,
              );
            }
          }
        } catch { /* non-fatal — the delegate just won't see the cross-agent log */ }
      }
    }

    // Connect MCPs eagerly so their tools appear in the system prompt
    const mcpErrors = {};
    if (this.usesMCPNames.length > 0) {
      const mcpRegistry = globalThis.mcpRegistry;
      if (mcpRegistry) {
        for (const mcpName of this.usesMCPNames) {
          const client = mcpRegistry.get(mcpName);
          if (client && !client.initialized) {
            try {
              await client.connect();
            } catch (err) {
              const cause = client.lastError || err.message;
              mcpErrors[mcpName] = cause;
              const _mcpMsg = `MCP "${mcpName}" failed to connect: ${cause}`;
              // A call from code reports it through its channel (onEvent), never on the host's stderr.
              if (getCallLimits()) channel.error(`${this.name}: ${_mcpMsg}`);
              else console.error(`[Agent:${this.name}] ❌ ${_mcpMsg}`);
            }
          }
        }
      }
    }

    // If any MCPs failed, inject the errors so the LLM knows
    if (Object.keys(mcpErrors).length > 0) {
      session.mcpErrors = mcpErrors;
    }

    if (process.env.KOI_DEBUG_LLM) {
      console.error(`[Agent:${this.name}] 🔄 Starting reactive loop${isDelegate ? ' (delegate)' : ''}`);
    }
    channel.log('agent', `${this.name}: Starting reactive loop${isDelegate ? ' [delegate]' : ''}`);

    // Phase 8b.3: kick the Memory Extractor on the FIRST reactive loop a
    // root agent ever runs. The extractor is a module-scoped singleton; it
    // listens to event-log emissions and converts DecisionMade-class events
    // into vault notes. Without this wiring `notes/` (and `.ori/embeddings.db`)
    // stay empty even though the event log is filling up.
    if (!isDelegate && !globalThis.__koiExtractorStarted) {
      globalThis.__koiExtractorStarted = true;
      // Fire-and-forget: never block the agent on extractor setup. We do
      // NOT call memory.ensureInit() here — the embedding provider may not
      // be attached yet at boot. The extractor lazy-inits memory on each
      // candidate write inside `_processEvent`, so the first few events
      // queue silently and subsequent ones write once embeddingProvider
      // becomes available.
      (async () => {
        try {
          const ext = await import('../memory/extractor.js');
          ext.registerBuiltins();
          ext.start({ agent: this });
          channel.log('memory', 'Memory Extractor listening (DecisionMade rule active)');
        } catch (err) {
          channel.log('memory', `Memory Extractor start failed: ${err?.message || err}`);
        }
      })();
    }

    // Fresh AbortController per invocation. Delegates are shared instances
    // across repeated invocations, so a previous run's aborted state must
    // NOT carry over into this one (would cause an instant exit on the
    // first iteration's abort check).
    this._resetAbortController();

    // Fire `invoked` on every handler entry — this is the right event for
    // delegate agents that want to set their initial phase whenever their
    // parent invokes them. The root agent ALSO receives `invoked`, so it
    // can use it interchangeably with `session.start` if it prefers.
    //
    // For the root agent (not a delegate), also fire `session.start` (or
    // `session.resumed` on a recovered session) so its reactions can
    // distinguish "fresh program start" from "subsequent invocation".
    const _reactionCtx = { state: this.state, session: { isDelegate } };
    fireReaction(this, 'invoked', null, _reactionCtx);
    if (!isDelegate) {
      const _isResume = !!_isRecovery;
      fireReaction(this, _isResume ? 'session.resumed' : 'session.start', null, _reactionCtx);
    }

    // ── AUTO-ACTIVATE SKILLS ────────────────────────────────────────────────
    // At the start of a delegate's lifecycle, wipe any stale skills from a
    // previous invocation on this shared agent instance and re-run the
    // classifier against the current task args. Delegate agents are SHARED
    // (the same `teamMember.agent` is reused across tasks), so
    // `state.skills` still held the set from the previous delegation —
    // the old `!state.skills.length` guard therefore skipped activation
    // for every invocation after the first, leaving whichever skills
    // matched Task #1 pinned for Tasks #2…#N regardless of topic. Clear
    // first, then activate fresh for THIS task. Also drop the matching
    // markdown in `_skillContents` so the system prompt doesn't leak
    // the prior skill's instructions into the new turn.
    if (isDelegate) {
      // Notify the UI that the previous skills are going away so the
      // footer chip + Skills tab drop them, then clear state. Direct
      // assignment would silently desync the UI.
      const _priorSkills = Array.isArray(this.state?.skills) ? [...this.state.skills] : [];
      for (const _sk of _priorSkills) {
        try { channel.skillDeactivated?.({ agent: this.name, instanceId: this.state?._uiInstanceId, skill: _sk }); } catch { /* non-fatal */ }
      }
      this.state.skills = [];
      this.state._skillContents = {};

      // Skill activation — domain skills for this task's subject +
      // description. Workflow matching is intentionally NOT called here:
      // workflows in this codebase are designed as templates for whole
      // USER REQUESTS (e.g. "infographic" = "generate an infographic
      // about X", "generate-article" = "write an article about X"),
      // not as sub-patterns to re-apply inside a plan. When a delegate
      // receives a sub-task description, the classifier LLM has no way
      // to tell "this is sub-task #3 of workflow 'infographic'" from
      // "this is a brand-new request for generate-article", and picks
      // whichever sounds vaguely similar — exactly what produced the
      // 25-task explosion of mixed infographic + generate-article work.
      // Workflow matching stays at the root-on-user-message level (see
      // `_autoMatchWorkflow` call at the root loop). If a use-case
      // appears for delegate-level workflow activation, gate it with
      // explicit metadata on the workflow (e.g. `scope: task` in
      // WORKFLOW.md frontmatter) rather than heuristics.
      // Pre-task skill auto-activation was removed in favour of Claude
      // Code's progressive-disclosure pattern: the catalog of ALL skills
      // (name + description) is injected into the system prompt by
      // `llm-provider.js`, and the agent itself calls `activate_skill`
      // when it judges a skill applies — including following cross-
      // references between skill bodies. One LLM, one decision surface,
      // no classifier round-trip, no hidden pre-gating that obscured
      // siblings.
    }

    // ── FRONTMATTER-DECLARED SKILLS ─────────────────────────────────────────
    // Agents whose `.md` frontmatter lists `skills: [...]` get those activated
    // automatically at the start of EVERY invocation. This is an explicit
    // author opt-in ("this agent ALWAYS needs these"), distinct from — and
    // compatible with — progressive disclosure: the catalog of every OTHER
    // skill is still injected for the agent to pick from at runtime. Runs for
    // both delegates (re-activating after the wipe above) and the root agent.
    if (Array.isArray(this.autoActivateSkills) && this.autoActivateSkills.length) {
      for (const _declared of this.autoActivateSkills) {
        try {
          const _res = await this.callAction('activate_skill', { name: _declared });
          if (!_res?.activated) {
            channel.log('skill', `${this.name}: frontmatter skill "${_declared}" not activated: ${_res?.error || 'unknown'}`);
          }
        } catch (err) {
          channel.log('skill', `${this.name}: frontmatter skill "${_declared}" activation threw: ${err?.message || err}`);
        }
      }
    }

    let isFirstCall = true;
    // Helper for i18n in agent hints
    const _h = (key, fallback) => globalThis.__koiStrings?.[key] ?? fallback ?? key;
    let thinkingHint = _h('thinking', 'Thinking');
    let exitedOnAbort = false;

    // Fast-start: skip the first LLM call — wait for user input immediately.
    // No greeting, no tokens wasted. Works for new AND restored sessions.
    // Safe because we already awaited GUI connection above.
    //
    // NOT a fast-start when the loop is a continuation (post-abort, post-
    // feedback, or post-error recovery). Those paths already injected a
    // fresh user/feedback/recovery message into contextMemory before
    // recursing — firing prompt_user again would swallow that message
    // silently and make the agent appear frozen until the user types a
    // SECOND time. See the callers of `_nextSessionIsContinuation = true`.
    const isFastStart = !isDelegate && !session.mcpErrors && !session._isContinuation;

    // Track the active agent so CLI hooks can access its LLM provider
    Agent._lastActiveAgent = this;

    // Mark agent as busy for the entire reactive loop.
    // Delegates must NOT touch onBusy — the root agent owns the global busy state.
    // Calling onBusy(true) from a delegate would replace System's AbortController;
    // calling onBusy(false) would wipe all parallel sibling slots from the UI.
    if (!isDelegate) Agent._cliHooks?.onBusy?.(true);

    // ── RESUMED SESSION: check for pending tasks before the first LLM call ──
    // When the session resumes (context history exists, not a delegate) and there
    // are unfinished tasks persisted on disk, ask the user whether to continue or
    // start fresh — BEFORE calling the LLM, so the prompt appears immediately.
    if (!isDelegate && contextMemory.hasHistory()) {
      try {
        const { taskManager } = await import('../state/task-manager.js');
        const hasPendingOnDisk = taskManager.checkRestoredFromDisk();
        if (hasPendingOnDisk) {
          const tasks = taskManager.list();
          const unfinished = tasks.filter(t => t.status === 'pending' || t.status === 'in_progress');
          if (unfinished.length > 0) {
            const cliSelect = (await import('../io/channel.js')).channel.select;
            Agent._cliHooks?.onBusy?.(false);

            // The Tasks widget (floating/docked) is the single surface
            // for the task list — do NOT print the checklist into the
            // chat body. The resume dialog below is the only thing the
            // user sees; once they confirm, `taskManager.showPanel()`
            // populates the widget.
            const _s = globalThis.__koiStrings || {};
            channel.clear();
            // Small delay to let Ink process the busy=false and render the select
            await new Promise(r => setTimeout(r, 100));
            const _cliSelect = (await import('../io/channel.js')).channel.select;
            const choice = await _cliSelect(
              _s.continueThePlan || 'Do you want to continue the plan?',
              [
                { title: _s.yes || 'Yes', value: 'continue' },
                { title: _s.permNo || 'No', value: 'fresh' },
              ]
            );
            Agent._cliHooks?.onBusy?.(true);
            if (choice === 'continue') {
              // User confirmed: populate the anchored panel now
              taskManager.showPanel();
              channel.print(_s.resumingTasks || 'Resuming tasks...');
              session._resumingTasks = true;
            } else {
              // "Start fresh" or Escape — discard ALL tasks (pending, in_progress, and completed)
              for (const t of tasks) {
                try { taskManager.update(t.id, { status: 'deleted' }); } catch { /* non-fatal */ }
              }
              channel.print(_s.planCleared || 'Plan cleared.');
            }
          }
        }
      } catch { /* non-fatal */ }
    }

    // Phase 8b.3: legacy session-knowledge injection removed. Shared facts
    // now live in the Ori vault (`<repo>/.koi/memory/notes/`) and are pulled
    // into each agent's prompt automatically by the Context Compiler when
    // its slot map specifies a `memory` source. Persistence across sessions
    // is handled by the markdown files on disk; no in-process restore step.

    // Project init (BRAXIL.md creation) removed from auto-startup.
    // Users can run /init manually when they want.

    while (!session.isTerminated) {
      if (session.maxSteps && session.iteration >= session.maxSteps) {
        session._stepLimitHit = true;
        break;
      }

      // ── Drain the inbox: apply classified messages to this agent's
      // work queue / context memory. Non-blocking: the classifier runs
      // in the background, we only consume whatever finished. See
      // runtime/agent/message-inbox.js and llm/message-classifier.js.
      if (this._inbox && this._inbox.hasWork()) {
        try {
          const processed = this._inbox.drainProcessed();
          for (const entry of processed) {
            await this._applyInboxResult(entry.message, entry.result, contextMemory, session);
          }
        } catch (err) {
          channel.log('inbox', `${this.name}: drain error: ${err?.message || err}`);
        }
      }

      // ── Check for completed background delegates ──────────────────────
      // Non-blocking: check if any background promises have settled.
      if (session._backgroundDelegates?.length > 0) {
        const _stillRunning = [];
        for (const bg of session._backgroundDelegates) {
          // Race with an immediately-resolved promise to check without blocking
          const _settled = await Promise.race([
            bg.promise.then(r => ({ done: true, ...r })),
            Promise.resolve({ done: false }),
          ]);
          if (_settled.done) {
            const _bgAgent = bg.intent.split('::')[0];
            if (_settled.error) {
              channel.log('agent', `${this.name}: Background delegate failed: ${bg.intent} — ${_settled.error.message}`);
              session.recordAction(bg.action, { _background: true, success: false, error: _settled.error.message });
              contextMemory.add('user',
                `Background task completed with ERROR: ${bg.intent} failed — ${_settled.error.message}`,
                `Background ${_bgAgent} failed`, null);
            } else {
              channel.log('agent', `${this.name}: Background delegate completed: ${bg.intent}`);
              session.recordAction(bg.action, _settled.result);
              const _resultPreview = _settled.result ? JSON.stringify(_settled.result).substring(0, 300) : 'null';
              contextMemory.add('user',
                `Background task completed: ${bg.intent} returned: ${_resultPreview}\nHandle this result — inform the user or act on it as appropriate.`,
                `Background ${_bgAgent} done`, null);
              channel.printCompact(`\x1b[2m  ↙ ${_bgAgent} finished (background)\x1b[0m`);
            }
          } else {
            _stillRunning.push(bg);
          }
        }
        session._backgroundDelegates = _stillRunning;
        // Update UI with background task count
        if (_stillRunning.length > 0) {
          channel.setInfo('background', `↗ ${_stillRunning.length} background`);
        } else {
          channel.setInfo('background', null);
        }
      }

      // Detect shell command loop: same shell command repeated and failing = stuck
      if (session.actionHistory.length >= 2) {
        const _prev = session.actionHistory.at(-1);
        const _prev2 = session.actionHistory.at(-2);
        if (_prev?.action?.intent === 'shell' && _prev2?.action?.intent === 'shell'
          && _prev.action.command && _prev.action.command === _prev2.action.command
          && (_prev.error || _prev.result?.success === false || _prev.result?.exitCode > 0)) {
          channel.log('agent', `${this.name}: Blocked shell retry — same command failed twice: "${_prev.action.command.substring(0, 80)}"`);
          contextMemory.add('user',
            `You ran the shell command "${_prev.action.command}" and it FAILED twice in a row with the same result. Running it again will fail again. You MUST: (1) diagnose WHY it failed by reading the error output, (2) fix the underlying cause, or (3) try a completely different approach. If you are stuck, ask the user for help via prompt_user.`,
            `Blocked shell retry: ${_prev.action.command.substring(0, 60)}`,
            null
          );
        }
      }

      // If stuck on too many consecutive errors, pivot before giving up.
      // Inject a "try completely different approach" message and reset counters.
      // After 3 pivots, break out and let recovery handle it.
      if (session.consecutiveErrors >= session.maxConsecutiveErrors) {
        const canPivot = session.pivot();
        if (!canPivot) break;
        channel.log('agent', `${this.name}: pivot #${session._pivotCount} after ${session.maxConsecutiveErrors} consecutive errors`);
        // Remind the agent of its original task on pivot so it doesn't lose context
        // after a long series of errors. Especially important for delegate agents.
        const _pivotArgs = args && typeof args === 'object' ? args : {};
        const _taskReminder = (_pivotArgs.description || _pivotArgs.subject || _pivotArgs.instruction || _pivotArgs.userRequest)
          ? `\n\nYour original task (DO NOT forget it): ${_pivotArgs.subject || ''}${_pivotArgs.description ? ' — ' + _pivotArgs.description : ''}${_pivotArgs.instruction ? '\nInstruction: ' + _pivotArgs.instruction : ''}`.trim()
          : '';
        contextMemory.add(
          'user',
          `CRITICAL — PIVOT REQUIRED (attempt ${session._pivotCount}/3): You have been stuck in a failing loop. You MUST completely abandon your current approach and try something entirely different. Do NOT repeat any strategy that already failed. If you are truly blocked and cannot find another approach, use ${isDelegate ? 'ask_parent' : 'prompt_user'} to ask for guidance.${_taskReminder}`,
          'Pivot: forced strategy change.',
          null
        );
      }

      // Check if this agent was aborted. The per-agent controller
      // covers both the global abort path (cascaded via the listener
      // installed in _resetAbortController) and targeted per-agent
      // aborts like cross-agent modify_task. The reason decides
      // whether to EXIT ('user-stop') or CONTINUE ('modify' — fall
      // through so the next iteration drains the updated inbox /
      // queue). Reset the controller on 'modify' so the next LLM
      // call has a fresh, un-aborted signal.
      if (this._abortController?.signal?.aborted) {
        if (this._abortReason === 'modify') {
          channel.log('agent', `${this.name}: resuming after modify abort — re-reading task state`);
          this._resetAbortController();
          continue;
        }
        exitedOnAbort = true;
        break;
      }

      // 1. GET ACTION(S) from LLM — or fast-start on iteration 0
      let response;

      if (isFastStart && session.iteration === 0 && !session._resumingTasks) {
        // Skip the LLM entirely — wait for the user's first message.
        // No greeting, no tokens wasted. Works for new AND restored sessions.
        // EXCLUDES _resumingTasks: when the user just clicked "Yes" on the
        // "Do you want to continue the plan?" prompt, we must call the LLM
        // so it picks up the pending task list (injected by llm-provider.js
        // when _resumingTasks is true). Otherwise the agent fires prompt_user
        // again and the resume is silently dropped.
        channel.log('agent', `${this.name}: Fast-start (waiting for user input)`);
        if (!isDelegate) Agent._cliHooks?.onBusy?.(false);
        response = [
          { actionType: 'direct', intent: 'prompt_user', _runtime: true }
        ];
        isFirstCall = false;
      } else {

      channel.log('agent', `${this.name}: Calling LLM (iteration ${session.iteration + 1}, hint: ${thinkingHint})`);

      // Show ↑ tokens BEFORE the LLM call + context breakdown in separate slot
      // Only update slots when values > 0 so the last known data persists
      {
        const fmt = (n) => n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
        const est = (text) => text ? Math.ceil(text.length / 4) : 0;
        const msgs = await contextMemory.toMessages({ agent: this });
        const inputTk = msgs.reduce((sum, m) => sum + est(m.content || ''), 0);
        if (inputTk > 0) {
          channel.setInfo('tokens', `↑${fmt(inputTk)}`);
        }

        let sysTk = est(contextMemory.systemPrompt), longTk = 0, midTk = 0, shortTk = 0;
        for (const e of contextMemory.entries) {
          if (e.tier === 'long-term') longTk += est(e.permanent);
          else if (e.tier === 'medium-term') midTk += est(e.shortTerm);
          else if (e.tier === 'short-term') shortTk += est(e.immediate);
        }
        const totalCtx = sysTk + longTk + midTk + shortTk;
        if (totalCtx > 0) {
          const latentTk = (contextMemory._latentCount || 0) * 300;
          const latentLabel = `${fmt(latentTk)} latent`;
          if (process.env.KOI_SHOW_TOKEN_STATS === '1') {
            channel.setInfo('context', `\u{1F9E0} ${fmt(sysTk)} sys / ${fmt(longTk)} long / ${fmt(midTk)} mid / ${fmt(shortTk)} short / ${latentLabel}`);
          }
        }
      }

      try {
        response = await this.llmProvider.executePlaybookReactive({
          playbook: interpolatedPlaybook,
          playbookResolver,
          context,
          agentName: this.name,
          session,
          agent: this,
          contextMemory,
          isFirstCall,
          thinkingHint,
          isDelegate,
          abortSignal: this._abortController?.signal
        });
        isFirstCall = false;
        this._llmErrorShown = false; // Reset warning flag on successful call
        channel.log('agent', `${this.name}: LLM responded`);
        // Persist conversation after every LLM response so that /exit, Ctrl+C,
        // or any crash can't lose the last exchange. At this point contextMemory
        // already contains both the user message (added in llm-provider.js) and
        // the assistant response, so the saved state is always complete.
        if (!isDelegate && !this.amnesia && sessionTracker) {
          sessionTracker.saveConversation(this.name, contextMemory.serialize());
        }
        // Post-response abort check. The LLM may have streamed to completion
        // *while* the user was pressing cancel (the AbortSignal reached the
        // transport after the response was already on the wire, or the
        // provider ignored the signal mid-flight). Without this guard we
        // would cheerfully execute the stale action batch — e.g. "Understood,
        // I'll remove the background now" — even though the user explicitly
        // cancelled. Treat it exactly like an AbortError thrown mid-call.
        //
        // Distinguish 'modify' aborts (cross-agent task rewrite) from
        // 'user-stop' aborts: on 'modify' we CONTINUE so the next iteration
        // sees the updated queue / inbox without restarting the loop.
        if (this._abortController?.signal?.aborted) {
          if (this._abortReason === 'modify') {
            channel.log('agent', `${this.name}: post-response modify abort — re-reading task state`);
            this._resetAbortController();
            continue;
          }
          exitedOnAbort = true;
          channel.log('agent', `${this.name}: Cancelled by user (post-response)`);
          break;
        }
      } catch (error) {
        channel.clear();

        // AbortError = user pressed Ctrl+C, Stop button, or a cross-agent
        // modify_task. The per-agent controller tells us which: if reason
        // is 'modify', CONTINUE the loop so the next iteration picks up
        // the rewritten queue item. Otherwise EXIT as before.
        const perAgentAborted = this._abortController?.signal?.aborted;
        const isAbort = perAgentAborted
          || Agent._cliHooks?.wasAborted?.()
          || error.name === 'AbortError';
        if (isAbort) {
          if (perAgentAborted && this._abortReason === 'modify') {
            channel.log('agent', `${this.name}: aborted for modify — resuming with updated task`);
            this._resetAbortController();
            continue;
          }
          exitedOnAbort = true;
          channel.log('agent', `${this.name}: Cancelled by user`);
          break;
        }

        // Quota exceeded (HTTP 402) — the gateway says the user has no credits.
        // Surface the upgrade dialog and pivot the turn to "wait for user
        // input" WITHOUT entering the recovery path (which would retry the
        // LLM and fail again). This flag is read in the CLI exit logic below
        // to take the same path as a clean abort.
        {
          const { isQuotaExceededError, toQuotaExceededError } = await import('../llm/quota-exceeded-error.js');
          if (isQuotaExceededError(error)) {
            const quotaErr = toQuotaExceededError(error) || error;
            const { showQuotaExceededDialog } = await import('../llm/quota-dialog.js');
            await showQuotaExceededDialog(quotaErr);
            channel.log('agent', `${this.name}: Quota exceeded — waiting for user input (no recovery)`);
            session._quotaExceeded = true;
            break;
          }
        }

        // A response cut at max_tokens (llm-provider.js flags it and already raised the cap): not a failure of the
        // model. Retry at once with the higher cap: no failure counted, no backoff, no cooldown, no model change.
        if (error?.koiTruncated) {
          session.consecutiveErrors = Math.max(0, (session.consecutiveErrors || 0) - 1);
          channel.log('agent', `${this.name}: ${error.message}`);
          continue;
        }

        // Server errors (5xx) from the gateway — show in progress area (not persisted to history)
        const _httpStatus = error.status ?? error.statusCode;
        if (_httpStatus >= 500) {
          const _s = globalThis.__koiStrings || {};
          channel.progress(`\x1b[33m⚠ ${_s.serverError || 'Server error'}: ${error.message}\x1b[0m`);
        }

        // Auth expired — re-authenticate in place via the CLI host hook.
        // Concurrent 401s (delegates, background classifiers, rapid retries)
        // all await the SAME in-flight welcome-screen request so the user
        // only sees it once.
        // A fixed KOI_API_KEY cannot be refreshed: a 401 on it means the key is
        // wrong, so there is nothing to re-login and the host's saved session
        // (~/.koi/.token) must not be deleted. It falls through as a plain error.
        if (error.message?.startsWith('AUTH_EXPIRED:') && isFixedKoiApiKey()) {
          channel.log('agent', `${this.name}: KOI_API_KEY rejected by ${koiApiUrl()} — not re-authenticating`);
        } else if (error.message?.startsWith('AUTH_EXPIRED:')) {
          const msg = error.message.replace('AUTH_EXPIRED: ', '');
          const _reauth = Agent._cliHooks?.onAuthExpired;
          if (typeof _reauth === 'function') {
            // Only the first caller deletes the token and invokes the hook;
            // everyone else piggybacks on the existing Promise.
            if (!Agent._reauthPromise) {
              try { const fs = await import('fs'); const os = await import('os'); const path = await import('path'); fs.unlinkSync(path.join(os.homedir(), '.koi', '.token')); } catch {}
              channel.log('agent', `${this.name}: Auth expired — requesting re-login`);
              Agent._reauthPromise = (async () => {
                try {
                  return await _reauth(msg);
                } catch (_reauthErr) {
                  channel.log('agent', `${this.name}: Re-auth failed: ${_reauthErr?.message || _reauthErr}`);
                  return null;
                }
              })();
            } else {
              channel.log('agent', `${this.name}: Auth expired — joining in-flight re-login`);
            }
            const _newToken = await Agent._reauthPromise;
            Agent._reauthPromise = null;
            if (_newToken) {
              process.env.KOI_AUTH_TOKEN = _newToken;
              // Rebuild the gateway OpenAI client so subsequent requests
              // carry the fresh Authorization header.
              if (this.llmProvider?._koiGateway) {
                const { default: OpenAI } = await import('openai');
                const _apiBase = this.llmProvider._koiGatewayApiBase || koiApiUrl();
                this.llmProvider._koiGateway = new OpenAI({
                  apiKey: _newToken,
                  baseURL: _apiBase + '/gateway',
                  maxRetries: 2,
                });
              }
              session.consecutiveErrors = 0;
              if (session._gateway401Providers) session._gateway401Providers.clear();
              channel.log('agent', `${this.name}: Auth refreshed — retrying`);
              continue;
            }
          } else {
            // No hook registered — delete the token so the next launch shows welcome.
            try { const fs = await import('fs'); const os = await import('os'); const path = await import('path'); fs.unlinkSync(path.join(os.homedir(), '.koi', '.token')); } catch {}
          }
          channel.print(`\x1b[33m⚠ ${msg}\x1b[0m`);
          channel.log('agent', `${this.name}: Auth expired — stopping`);
          break;
        }

        // No providers available. Two sources of this error:
        //   - Legacy: thrown with a "NO_PROVIDERS: <msg>" prefix.
        //   - New:    `err.code === 'NO_PROVIDER'` from the _ensure* methods
        //             in llm-provider.js when running in GUI mode without keys.
        //
        // In GUI mode we MUST NOT exit the process — the WelcomeDialog /
        // Settings → Models flow is how the user provides credentials, and
        // killing the engine leaves the Flutter UI stuck on "Connection
        // refused". Instead we wait at prompt_user until the user supplies
        // a key (via welcome.saveApiKeys or welcome.startOauth), which
        // restarts the reactive loop with working providers.
        //
        // In terminal / binary mode we still stop: the CLI has no way to
        // recover without re-invoking the welcome flow.
        if (error.code === 'NO_PROVIDER' || error.message?.startsWith('NO_PROVIDERS:')) {
          const msg = error.code === 'NO_PROVIDER'
            ? error.message
            : error.message.replace('NO_PROVIDERS: ', '');
          channel.log('agent', `${this.name}: No LLM providers`);
          // A call from code cannot configure a key mid-run: the caller gets the error.
          if (getCallLimits()) {
            throw new KoiCallError(msg, 'KOI_NO_PROVIDER', { agentName: this.name });
          }
          const _isGuiMode = process.env.KOI_GUI_MODE === '1';
          if (_isGuiMode) {
            // Wait for the user to supply credentials via the GUI. When
            // they do, submitInput wakes us up and we retry the LLM call
            // by continuing the outer loop.
            Agent._cliHooks?.onBusy?.(false);
            try {
              const { result: _r } = await this._executeAction(
                { intent: 'prompt_user', _runtime: true },
                { intent: 'prompt_user', _runtime: true },
                session.actionContext
              );
              // If the user typed something, track it and continue the loop
              // so the next LLM call picks up the (hopefully now-configured)
              // provider.
              if (_r?.answer) {
                this._lastUserMessage = _r.answer;
                contextMemory.add('user', _r.answer, _r.answer, null);
                this.contextMemoryState = contextMemory.serialize();
              }
              // Reset consecutive-error counter so the retry has a fresh budget.
              session.consecutiveErrors = 0;
              Agent._cliHooks?.onBusy?.(true);
              continue;
            } catch {
              // prompt_user errored (shouldn't normally happen) — fall
              // through and stop to avoid a tight infinite loop.
              break;
            }
          }
          channel.print(`\x1b[31m${msg}\x1b[0m`);
          channel.log('agent', `${this.name}: Stopping (terminal mode)`);
          break;
        }

        const modelId = this.llmProvider?.model ?? '?';
        const providerId = this.llmProvider?.provider ?? '?';
        channel.log('agent', `${this.name}: LLM FAILED (${modelId}): ${error.message}\n${error.stack}`);
        channel.log('llm', `[${this.name}] LLM error (${providerId}/${modelId}): ${error.message}`);
        if (process.env.KOI_DEBUG_LLM) {
          console.error(`[Agent:${this.name}] ❌ LLM call failed (${modelId}): ${error.message}`);
        }
        session.recordAction({ intent: '_llm_error', actionType: 'direct' }, null, error);

        // Classify the error: a transient network / gateway failure has
        // NOTHING to do with model capability, so we must NOT fire the
        // error.llm reaction (which bumps code/reasoning scores and pushes
        // the agent toward more expensive models). Only real model failures
        // (bad output, refusal, rate limit, exhausted thinking budget) should
        // trigger the escalation reaction.
        //
        // A `ProviderBlockedError` (policy refusal, rate limit, quota, auth)
        // is ALSO not a capability problem — a smarter model from the same
        // provider will refuse the same content. Escalating to a pricier
        // sibling wastes tokens and doesn't change the verdict. Treat it
        // like a network error w.r.t. profile bumps, but additionally mark
        // the provider on cooldown and force reclassification immediately
        // so the auto-selector routes to a different provider family on
        // the very next iteration instead of waiting for 2 consecutive
        // failures.
        const { isNetworkError } = await import('../llm/is-network-error.js');
        const _isNetErr = isNetworkError(error);
        const _isBlocked = error?.name === 'ProviderBlockedError';
        const _isPolicyBlock = _isBlocked && error.blockType === 'provider_policy';
        // Some 400 Bad Request errors are model-specific hard fails that
        // cannot be fixed by retrying (e.g. "Reasoning is mandatory for
        // this endpoint and cannot be disabled" when a model only works
        // in thinking mode, or "image input not supported"). Retrying
        // the same model burns quota and pollutes the agent's context
        // with identical error messages. Detect these at the FIRST
        // failure, cooldown the model (not the provider — sibling
        // models from the same provider may work), and force an
        // immediate reclassify.
        const _errMsg = String(error?.message || error || '');
        const _is400 = /\b400\b/.test(_errMsg) || /Bad Request/i.test(_errMsg);
        const _isModelHardFail = _is400 && (
          /reasoning is mandatory/i.test(_errMsg) ||
          /cannot be disabled/i.test(_errMsg) ||
          /unsupported.*parameter/i.test(_errMsg) ||
          /not supported.*model/i.test(_errMsg) ||
          /invalid.*for this (model|endpoint)/i.test(_errMsg)
        );
        if (_isModelHardFail) {
          channel.log('agent', `${this.name}: Model hard-fail (${this.llmProvider?.model}): ${_errMsg.slice(0, 200)} — marking model on cooldown + reclassify`);
          const _failedProvider = this.llmProvider?.provider;
          const _failedModel = this.llmProvider?.model;
          if (_failedProvider && _failedModel) {
            try {
              const { markModelTimeout } = await import('../llm/providers/factory.js');
              markModelTimeout(_failedProvider, _failedModel);
            } catch {}
          }
          session._needsReclassify = true;
        }
        // Detect "exhausted thinking budget" style errors (model spent all
        // max_tokens on reasoning and emitted no content). Two recovery levers:
        // lower the reasoning effort, or raise the max_tokens budget so the
        // model has room for actual content.
        const _isThinkingExhaustion = /no content.*reasoning|exhausted max_tokens.*reasoning|returned no content/i.test(error.message || '');

        if (_isBlocked) {
          // Skip the error.llm reaction — blocked ≠ stupid model.
          channel.log('agent', `${this.name}: Provider refusal (${error.blockType}: ${error.providerReason || error.message}) — skipping error.llm reaction, rerouting to a different provider`);
          // Force the next iteration to reclassify and avoid the refusing
          // provider. For policy blocks we put the WHOLE provider on
          // cooldown (sibling models share the same policy); for the
          // rest (rate_limit / quota / auth) we also mark provider since
          // those are provider-wide in practice.
          session._needsReclassify = true;
          const _failedProvider = this.llmProvider?.provider;
          if (_failedProvider) {
            try {
              const { markProviderTimeout } = await import('../llm/providers/factory.js');
              markProviderTimeout(_failedProvider);
            } catch {}
          }
        } else if (_isThinkingExhaustion) {
          // "returned no content" is NOT a capability problem — the model
          // happily accepted the request, reasoned, and emitted nothing.
          // Bumping code/reasoning via error.llm only makes things worse:
          // it drives the selector to the highest-tier model, which is
          // usually the same one that just failed, creating an infinite
          // retry loop (the exact symptom the user reported: same
          // gemini-3.1-pro-preview picked over and over after 5 "no
          // content" errors).
          //
          // Instead: blacklist THIS specific model (not the whole
          // provider — sibling models may work fine) and force a
          // reclassify so the next iteration picks something else. The
          // effort/maxTokens adjustments below still run as secondary
          // recovery levers.
          const _failedProvider = this.llmProvider?.provider;
          const _failedModel = this.llmProvider?.model;
          channel.log('agent', `${this.name}: "No content" from ${_failedProvider}/${_failedModel} — skipping error.llm reaction, blacklisting model + reclassify`);
          if (_failedProvider && _failedModel) {
            try {
              const { markModelTimeout } = await import('../llm/providers/factory.js');
              markModelTimeout(_failedProvider, _failedModel);
            } catch {}
          }
          session._needsReclassify = true;
        } else if (!_isNetErr) {
          // Fire error.llm reaction so agents can bump profile / change phase
          fireReaction(this, 'error.llm', null, {
            error: {
              count: session.consecutiveErrors,
              message: error.message,
              kind: 'llm',
            },
            state: this.state,
          });
          // Non-network error resets the pure-network streak — pivots are
          // useful here.
          session._consecutiveNetworkErrors = 0;
        } else {
          channel.log('agent', `${this.name}: Network/transient error — skipping error.llm reaction (no profile bump)`);
          session._consecutiveNetworkErrors = (session._consecutiveNetworkErrors || 0) + 1;
          // After 3 consecutive pure-network failures the gateway is almost
          // certainly down or unreachable. Pivots, reclassifications and
          // model escalations are all useless (they still need the network
          // to reach a provider), so stop burning time. In interactive mode
          // fall through to prompt_user — the outer NO_PROVIDER branch
          // already owns the "wait for user, then retry" dance and expects
          // session.consecutiveErrors to be 0 after the user types; mirror
          // that contract here. In non-interactive mode just break out.
          if (session._consecutiveNetworkErrors >= 3) {
            channel.log('agent', `${this.name}: Gateway unreachable (${session._consecutiveNetworkErrors} consecutive network failures) — asking user instead of retrying`);
            const _s = globalThis.__koiStrings || {};
            channel.print(`\x1b[31m⚠ ${_s.networkDown || 'Network or gateway appears to be down. Check your connection or try again later.'}\x1b[0m`);
            const _hasPromptUser = typeof Agent._cliHooks?.onBusy === 'function';
            if (_hasPromptUser) {
              Agent._cliHooks?.onBusy?.(false);
              try {
                const { result: _r } = await this._executeAction(
                  { intent: 'prompt_user', _runtime: true },
                  { intent: 'prompt_user', _runtime: true },
                  session.actionContext
                );
                if (_r?.answer) {
                  this._lastUserMessage = _r.answer;
                  contextMemory.add('user', _r.answer, _r.answer, null);
                  this.contextMemoryState = contextMemory.serialize();
                }
                session.consecutiveErrors = 0;
                session._consecutiveNetworkErrors = 0;
                Agent._cliHooks?.onBusy?.(true);
                continue;
              } catch {
                break;
              }
            }
            break;
          }
        }
        if (_isThinkingExhaustion && this.llmProvider?._activeSession) {
          const _sess = this.llmProvider._activeSession;
          if (!_sess._phaseProfile) _sess._phaseProfile = {};
          const _prev = _sess._phaseProfile.reasoningEffort || 'medium';
          const _levels = ['high', 'medium', 'low', 'none'];
          const _idx = _levels.indexOf(_prev);
          if (_idx >= 0 && _idx < _levels.length - 1) {
            // Effort can still be lowered — drop one notch.
            _sess._phaseProfile.reasoningEffort = _levels[_idx + 1];
            channel.log('llm', `${this.name}: Thinking exhaustion detected — lowered effort ${_prev} → ${_levels[_idx + 1]} for retry`);
          } else {
            // Effort already at floor ('low' or 'none'). The model needs MORE
            // output budget, not less reasoning. Bump via a session-level
            // override consumed by max-tokens-policy.js on the next resolve,
            // AND patch this.llmProvider.maxTokens directly so the immediate
            // retry also sees the new cap. Force reclassification so the
            // selector can escalate to a different model if needed.
            const _prevMax = _sess._maxTokensBump || this.llmProvider?.maxTokens || 8000;
            const _newMax = Math.min(_prevMax * 2, 64000);
            _sess._maxTokensBump = _newMax;
            if (this.llmProvider) this.llmProvider.maxTokens = _newMax;
            _sess._needsReclassify = true;
            channel.log('llm', `${this.name}: Thinking exhaustion at floor effort — bumped maxTokens ${_prevMax} → ${_newMax} and triggered reclassify`);
          }
        }

        // Exponential backoff on consecutive LLM failures to avoid tight retry loops.
        // 1st fail: 1s, 2nd: 2s, 3rd: 4s, cap at 15s.
        const _backoffMs = Math.min(1000 * Math.pow(2, session.consecutiveErrors - 1), 15000);
        channel.log('agent', `${this.name}: Backoff ${_backoffMs}ms before retry`);
        await new Promise(r => setTimeout(r, _backoffMs));

        // After 2+ consecutive LLM failures, force reclassification so the
        // auto-selector picks a different model/provider instead of retrying
        // the same failing one indefinitely.
        if (session.consecutiveErrors >= 2) {
          session._needsReclassify = true;
          // Mark the failing MODEL on cooldown so the selector avoids it (23/11/2026): through the gateway every model
          // speaks the OpenAI API, so `this.llmProvider.provider` is 'openai' for all of them and one model's bad
          // answers put every OpenAI-compatible model on cooldown at once. Provider-wide cooldowns stay where the
          // cause is provider-wide (policy blocks, rate limits, timeouts).
          const _failedModel = session._autoModel || this.llmProvider?.model;
          const _failedProvider = session._autoProvider || this.llmProvider?.provider;
          if (_failedProvider && _failedModel) {
            try {
              const { markModelTimeout } = await import('../llm/providers/factory.js');
              markModelTimeout(_failedProvider, _failedModel);
            } catch {}
          }
          channel.log('agent', `${this.name}: Forcing model reclassification after ${session.consecutiveErrors} consecutive failures`);
        }
        continue;
      }

      } // end else (normal LLM path)

      // Normalize to array for uniform processing
      const actionBatch = Array.isArray(response) ? response : [response];

      // Normalize actions: collect stray fields into "data" when missing,
      // and resolve task references (task: { id: "5" } → full task object).
      for (const act of actionBatch) {
        await this._normalizeActionData(act);
        // Also normalize delegate actions inside parallel blocks
        if (act.parallel && Array.isArray(act.parallel)) {
          for (const pa of act.parallel) await this._normalizeActionData(pa);
        }
      }

      // ── SAFETY: split observe+tap(element) batches ──────────────────────
      // If the batch contains mobile_observe or mobile_elements followed by
      // mobile_tap with element=, the LLM is guessing element names before
      // seeing the results. Truncate the batch at the observe/elements action
      // so the LLM must re-evaluate with actual element data next iteration.
      if (actionBatch.length > 1) {
        const _OBSERVE = new Set(['mobile_observe', 'mobile_elements']);
        let _hasObserve = false;
        let _truncateAt = -1;
        for (let i = 0; i < actionBatch.length; i++) {
          const intent = actionBatch[i]?.intent || '';
          if (_OBSERVE.has(intent)) {
            _hasObserve = true;
          } else if (_hasObserve && intent === 'mobile_tap' && actionBatch[i].element) {
            // Found a tap-by-element AFTER an observe — truncate here
            _truncateAt = i;
            break;
          }
        }
        if (_truncateAt > 0) {
          if (process.env.KOI_DEBUG_LLM) {
            console.error(`[Agent:${this.name}] ✂️  Batch split: observe+tap(element) detected — keeping ${_truncateAt} of ${actionBatch.length} actions`);
          }
          actionBatch.length = _truncateAt;
        }
      }

      // ── A user-prompt is a WAIT POINT — it runs LAST, after everything ──
      // `prompt_user` / `prompt_form` / `prompt_files` block until the user
      // replies and the agent restarts fresh afterwards, so nothing can run
      // after them. Instead of dropping a prompt that's batched with other
      // actions, we MOVE it to the END of the batch: every other action runs
      // first, then the prompt fires last (so "show_result + ask" / "print +
      // ask" works in ONE turn, wherever the model placed the prompt). And
      // because a batch STOPS at the first failing action, if a preceding
      // sibling fails the prompt (now last) is never reached — it never fires
      // on broken state. Only ONE wait point per turn — extra prompts in the
      // same batch are dropped (you can't wait twice).
      const _PROMPT_INTENTS = new Set(['prompt_user', 'prompt_form', 'prompt_files']);
      const _droppedPrompts = [];
      if (actionBatch.length > 1) {
        const _prompts = [];
        for (let i = actionBatch.length - 1; i >= 0; i--) {
          if (_PROMPT_INTENTS.has(actionBatch[i]?.intent || actionBatch[i]?.type || '')) {
            _prompts.unshift(actionBatch[i]); // preserve original order
            actionBatch.splice(i, 1);
          }
        }
        if (_prompts.length > 0) {
          actionBatch.push(_prompts[0]);          // the wait point goes LAST
          _droppedPrompts.push(..._prompts.slice(1)); // extras can't run — drop
          if (process.env.KOI_DEBUG_LLM) {
            console.error(`[Agent:${this.name}] ↪️  Moved prompt to batch end${_prompts.length > 1 ? ` (dropped ${_prompts.length - 1} extra prompt(s))` : ''}.`);
          }
        }
      }

      if (process.env.KOI_DEBUG_LLM && actionBatch.length > 1) {
        console.error(`[Agent:${this.name}] 📦 Batched ${actionBatch.length} actions`);
      }

      // Process each action in the batch sequentially.
      // Items with { parallel: [...] } are executed concurrently via Promise.all.
      // ── COMPLIANCE CHECK: detect model refusal ────────────────────────────
      // If any action in the batch has _refused=true (from _compliance:"refuse"),
      // discard the entire batch, exclude this provider, and retry with another model.
      const _hasRefusal = actionBatch.some(a => a._refused) ||
        (actionBatch.some(a => a.parallel && Array.isArray(a.parallel) && a.parallel.some(p => p._refused)));
      if (_hasRefusal && this.llmProvider?._autoMode && !session._complianceExhausted) {
        const _currentProvider = session._autoProvider || this.llmProvider.provider;
        const _currentRisk = session._autoProfile?.risk ?? 0;
        if (!session._declinedProviders) session._declinedProviders = new Map();
        if (!session._complianceRetries) session._complianceRetries = 0;
        session._complianceRetries++;

        // Max 3 retries — after that, all providers refused, let the last response through
        if (session._complianceRetries > 3) {
          channel.log('agent', `${this.name}: All providers refused (${session._complianceRetries} attempts). Giving up compliance rotation.`);
          session._complianceExhausted = true; // Stop retrying until next user message
          session._declinedProviders.clear();
          // Strip _refused from actions so they execute normally
          for (const a of actionBatch) { delete a._refused; }
          // Fall through to execute the action normally
        } else {
          const _cooldownMs = Math.min(60, Math.ceil(_currentRisk / 2)) * 60 * 1000;
          const _prev = session._declinedProviders.get(_currentProvider);
          const _newRisk = Math.max(_prev?.risk ?? 0, _currentRisk);
          session._declinedProviders.set(_currentProvider, { risk: _newRisk, until: Date.now() + _cooldownMs });
          const _cooldownMins = Math.min(60, Math.ceil(_currentRisk / 2));
          channel.log('agent', `${this.name}: Model refused task (provider: ${_currentProvider}, risk: ${_currentRisk}, cooldown: ${_cooldownMins}min, attempt ${session._complianceRetries}/3). Retrying.`);
          continue;
        }
      }
      // If compliance exhausted and still getting refusals, just strip and execute
      if (_hasRefusal && session._complianceExhausted) {
        for (const a of actionBatch) { delete a._refused; }
      }

      let terminated = false;
      for (const action of actionBatch) {
        if (!session.canContinue()) break;
        // Same reason as the post-LLM-response guard above: the user can
        // press cancel *between* actions while we iterate a batch. Don't
        // keep dispatching side-effects (delegate, shell, edit_file…) once
        // an abort has been recorded. On 'modify' abort we break out so
        // the outer loop can reset the controller and re-enter with the
        // updated task — we do NOT set exitedOnAbort because that would
        // terminate the agent; the outer guard handles the restart.
        if (this._abortController?.signal?.aborted) {
          terminated = true;
          if (this._abortReason !== 'modify') exitedOnAbort = true;
          break;
        }

        // ── PARALLEL GROUP ──────────────────────────────────────────────────
        if (action.parallel && Array.isArray(action.parallel)) {
          const group = action.parallel;

          // ── Extract async delegates from the parallel group ──────────────
          // Handlers declared with 'async' in .koi should run in background,
          // even when the LLM placed them inside a parallel batch.
          const parallelResults = [];
          const _syncGroup = [];
          for (const pa of group) {
            const paIntent = pa.intent || pa.type || 'unknown';
            let _isAsync = false;
            if (pa.actionType === 'delegate' && !pa.await) {
              try {
                const _tm = await this.findTeamMemberForIntent(paIntent);
                if (_tm) {
                  const _handler = _tm.agent.handlers?.[_tm.event];
                  if (_handler?.__async__) _isAsync = true;
                }
              } catch { /* non-fatal */ }
            }
            if (_isAsync) {
              // Launch as background delegate (same logic as sequential path)
              if (!session._backgroundDelegates) session._backgroundDelegates = [];

              // Prevent duplicate background delegates for the same intent
              const _bgAlreadyRunning = session._backgroundDelegates.some(bg => bg.intent === paIntent);
              if (_bgAlreadyRunning) {
                channel.log('agent', `${this.name}: Skipping duplicate background delegate for ${paIntent} (already running)`);
                parallelResults.push({ action: pa, result: { success: true, message: `Already running in background` } });
                continue;
              }

              pa._background = true;
              const _bgAgentName = paIntent.split('::')[0];
              channel.markSlotBackground?.(_bgAgentName);
              const _bgAction = { ...pa };
              const _bgEntry = { promise: null, action: _bgAction, intent: paIntent, startedAt: Date.now() };
              const _bgContextMemory = contextMemory;
              const _bgChannel = channel;
              const _bgSession = session;
              const _bgPromise = this._executeAction(_bgAction, _bgAction, session.actionContext)
                .then(({ result: bgResult }) => {
                  const _agent = paIntent.split('::')[0];
                  const _preview = bgResult ? JSON.stringify(bgResult).substring(0, 300) : 'null';
                  _bgContextMemory.add('user',
                    `Background task completed: ${paIntent} returned: ${_preview}\nInform the user about the result.`,
                    `Background ${_agent} done`, null);
                  _bgSession.recordAction(_bgAction, bgResult);
                  _bgChannel.log('agent', `Background delegate completed: ${paIntent}`);
                  return { result: bgResult };
                })
                .catch(err => {
                  _bgChannel.log('agent', `${this.name}: Background delegate failed: ${paIntent} — ${err.message}`);
                  _bgSession.recordAction(_bgAction, { _background: true, success: false, error: err.message });
                  _bgContextMemory.add('user',
                    `Background task completed with ERROR: ${paIntent} failed — ${err.message}`,
                    `Background ${_bgAgentName} failed`, null);
                  // Revert task to pending so System doesn't spawn a duplicate delegate
                  if (_bgAction._taskId) {
                    try {
                      const wq = session._workQueue || globalThis.__koiWorkQueue;
                      if (wq) {
                        const task = wq.get(_bgAction._taskId);
                        if (task && task.status === 'in_progress') {
                          wq.update(_bgAction._taskId, { status: 'pending' });
                          _bgChannel.log('agent', `Reverted task ${_bgAction._taskId} to pending after background failure`);
                        }
                      }
                    } catch {}
                  }
                  return { error: err };
                });
              _bgEntry.promise = _bgPromise;
              session._backgroundDelegates.push(_bgEntry);
              channel.log('agent', `${this.name}: Background delegate started: ${paIntent}`);
              // Add a synthetic result so the parallel summary doesn't miss it
              session.actionContext[`_bg_${paIntent}`] = { output: { _background: true, message: `${_bgAgentName} is now running in background` } };
            } else {
              _syncGroup.push(pa);
            }
          }

          // Guard: only one prompt_user/prompt_form/select per parallel group.
          // Multiple user prompts in parallel deadlock the UI (only one can be shown).
          let _seenPrompt = false;
          for (let _pi = _syncGroup.length - 1; _pi >= 0; _pi--) {
            const _pIntent = _syncGroup[_pi].intent || _syncGroup[_pi].type;
            if (_pIntent === 'prompt_user' || _pIntent === 'prompt_form') {
              if (_seenPrompt) {
                channel.log('action', `${this.name}: Dropped duplicate ${_pIntent} from parallel group (only one prompt allowed)`);
                _syncGroup.splice(_pi, 1);
              } else {
                _seenPrompt = true;
              }
            }
          }

          // Hoist "instant" tools to run BEFORE the parallel batch.
          // These are tools that only emit UI side-effects and
          // return synchronously (print, message_user). Without
          // hoisting, an LLM that emits e.g. [generate_image,
          // print(...)] in parallel renders the generation banner
          // above the print text — because Promise.all kicks off
          // both at once and generate_image's banner is registered
          // first by emission order. Running the instants first
          // (await, in order) keeps the rendered chat intuitive:
          // status line → progress banner → completion.
          //
          // The instants are still part of `parallelResults` so the
          // LLM sees them in the same `_parallel_done` synthetic
          // record as the slow tools — just executed sooner.
          const _INSTANT_PARALLEL_INTENTS = new Set(['print', 'message_user']);
          // First pass: pull instants OUT of `_syncGroup` while
          // preserving their LLM-emission order. We walk right-to-
          // left to safely splice, but build the queue with
          // `unshift` so the final list matches original order.
          const _instantQueue = [];
          for (let _i = _syncGroup.length - 1; _i >= 0; _i--) {
            const pa = _syncGroup[_i];
            const paIntent = pa.intent || pa.type;
            if (_INSTANT_PARALLEL_INTENTS.has(paIntent)) {
              _instantQueue.unshift(pa);
              _syncGroup.splice(_i, 1);
            }
          }
          // Second pass: execute instants in original order, one by
          // one, awaiting each so the channel emissions reach the
          // UI before the slow batch even starts.
          for (const pa of _instantQueue) {
            const paIntent = pa.intent || pa.type || 'unknown';
            try {
              const { result } = await this._executeAction(pa, pa, session.actionContext);
              if (pa.id) {
                session.actionContext[pa.id] = { output: result };
              }
              const _pResult = JSON.stringify(result);
              channel.log('result', `${this.name} [pre-parallel/${paIntent}]: ${_pResult.length > 300 ? _pResult.substring(0, 300) + '…' : _pResult}`);
              parallelResults.push({ action: pa, result });
            } catch (error) {
              const failedIntent = pa?.intent || pa?.type || 'unknown';
              channel.log('error', `${this.name}: Pre-parallel "${failedIntent}" failed: ${error.message}`);
              parallelResults.push({ action: pa, result: null, error });
            }
          }

          channel.log('action', `${this.name}: Executing ${_syncGroup.length} actions in parallel${group.length !== _syncGroup.length ? ` (${group.length - _syncGroup.length} sent to background)` : ''}`);
          if (process.env.KOI_DEBUG_LLM) {
            console.error(`[Agent:${this.name}] ⚡ Parallel group (${_syncGroup.length}): ${_syncGroup.map(a => a.intent || a.type).join(', ')}`);
          }

          // Pre-flight: collect all required permissions BEFORE launching parallel.
          // Without this, each concurrent action would ask the user separately for
          // the same directory — pre-granting here ensures they only ask once.
          await this._preflightParallelPermissions(_syncGroup);

          // If all parallel actions are shell commands, group them under a single ⏺ Shell scope
          const _allShells = _syncGroup.length > 0 && _syncGroup.every(pa => pa.intent === 'shell');
          if (_allShells && _syncGroup.length > 1) {
            channel.beginScope('Shell', `${_syncGroup.length} commands`);
          }

          // Per-delegate timeout: if a delegate hangs (no LLM response,
          // stuck permission, a media provider that never answers, etc.)
          // it must NOT block the entire parallel group — and the turn —
          // forever. Without this a single wedged `generate_image` HTTP
          // call leaves the agent "stuck thinking" with no recovery, since
          // Promise.all only resolves when EVERY delegate settles. The
          // ceiling is generous (10 min, env-overridable) so legitimately
          // slow media generation isn't killed; it only catches true
          // hangs. On timeout we resolve with an error result (never
          // throw) so the group completes and the reactive loop recovers.
          const _PARALLEL_DELEGATE_TIMEOUT_MS =
            Number(process.env.KOI_PARALLEL_DELEGATE_TIMEOUT_MS) || 600000;
          const _syncResults = await Promise.all(_syncGroup.map(async (pa) => {
            const paIntent = pa.intent || pa.type || 'unknown';
            const paDetail = pa.url ? ` url=${pa.url.substring(0, 100)}` : pa.query ? ` q="${pa.query.substring(0, 60)}"` : pa.path ? ` path=${pa.path}` : '';
            channel.log('action', `${this.name}: Starting parallel delegate: ${paIntent}${paDetail}`);
            // Log the FULL task spec each parallel delegate is handed — same as
            // the sequential delegate path does. Without this, a parallel fan-out
            // (e.g. 3 photoshoot concepts) only logged "Starting parallel
            // delegate: worker::do_task" with NO way to see what each worker was
            // actually told — so you couldn't audit whether the briefs differed
            // or whether the REQUIRED SKILLS line made it into each description.
            if (pa.actionType === 'delegate') {
              const _ts = pa.data || pa.task || {};
              const _subj = _ts.subject || _ts.id || '(no subject)';
              const _desc = typeof _ts.description === 'string' ? _ts.description : '(no description)';
              channel.log(
                'action',
                `${this.name}: Delegating (parallel) to ${paIntent} — subject="${_subj}"\n` +
                `--- task description (full) ---\n${_desc}\n--- end task description ---`,
              );
              // Run this branch on its OWN agent instance, not the shared one.
              // resolveAction reads this flag and forks teamMember/router agents
              // so concurrent siblings never collide on a shared `this`.
              pa._forkParallelInstance = true;
            }
            let _timer = null;
            try {
              const _exec = this._executeAction(pa, pa, session.actionContext)
                .then(({ result }) => result);
              const _timeout = new Promise((_, reject) => {
                _timer = setTimeout(
                  () => reject(new Error(`parallel delegate "${paIntent}" timed out after ${Math.round(_PARALLEL_DELEGATE_TIMEOUT_MS / 1000)}s`)),
                  _PARALLEL_DELEGATE_TIMEOUT_MS,
                );
              });
              const result = await Promise.race([_exec, _timeout]);
              if (pa.id) {
                session.actionContext[pa.id] = { output: result };
              }
              // Do NOT call session.recordAction here — the _parallel_done synthetic
              // record below already contains all results. Recording individually would
              // cause the LLM to see each result twice (once per action + once in the summary).
              const _pResult = JSON.stringify(result);
              channel.log('result', `${this.name} [parallel/${paIntent}]: ${_pResult.length > 300 ? _pResult.substring(0, 300) + '…' : _pResult}`);
              return { action: pa, result };
            } catch (error) {
              const failedIntent = pa?.intent || pa?.type || 'unknown';
              channel.log('error', `${this.name}: Parallel action "${failedIntent}" failed: ${error.message}`);
              // The timeout/error abandoned the underlying _executeAction promise
              // BEFORE its task-completion code ran — so the task it marked
              // `in_progress` would otherwise spin forever in the UI (the live
              // "one worker hung, spinner never stops" bug). Revert it to
              // `pending` so the spinner clears and the System can retry/handle
              // it. taskId is the safe key; fall back to a UNIQUE subject match
              // (never an ambiguous one — reverting the wrong task is its own bug).
              try {
                let _tid = pa?.data?.taskId ?? pa?.data?.id ?? pa?.task?.id;
                const { taskManager: _tmRevert } = await import('../state/task-manager.js');
                if (_tid == null) {
                  const _subj = pa?.data?.subject;
                  if (_subj) {
                    const _norm = s => (s || '').toLowerCase().trim().replace(/\s+/g, ' ');
                    const _ns = _norm(_subj);
                    const _matches = _tmRevert.list().filter(t =>
                      t.status === 'in_progress' && _norm(t.subject) === _ns);
                    if (_matches.length === 1) _tid = _matches[0].id;
                  }
                }
                if (_tid != null) {
                  const _t = _tmRevert.get(String(_tid));
                  if (_t && _t.status === 'in_progress') {
                    _tmRevert.update(String(_tid), { status: 'pending' });
                    channel.log('agent', `${this.name}: Reverted task #${_tid} to pending after parallel delegate failure/timeout`);
                  }
                }
              } catch { /* non-fatal */ }
              return { action: pa, result: null, error };
            } finally {
              if (_timer) clearTimeout(_timer);
            }
          }));

          parallelResults.push(..._syncResults);

          // Close shell scope if opened
          if (_allShells && _syncGroup.length > 1) {
            channel.endScope(true);
          }

          // All parallel delegates completed — log summary for diagnostics
          {
            const _ok = parallelResults.filter(r => !r.error).length;
            const _fail = parallelResults.filter(r => r.error).length;
            channel.log('action', `${this.name}: All ${_syncGroup.length} parallel delegates done (${_ok} ok, ${_fail} failed)`);
          }

          // Build a combined result so the LLM sees ALL parallel results at once.
          // Use classifyFeedback per result so image blocks are extracted correctly
          // (avoids dumping raw base64 into the text summary).
          const parallelImageBlocks = [];
          const parallelSummary = parallelResults.map(r => {
            const classified = classifyFeedback(r.action, r.result, r.error);
            if (classified.imageBlocks?.length > 0) {
              parallelImageBlocks.push(...classified.imageBlocks);
            }
            // Prefix with [task:X] when available so the System LLM can identify
            // which task each result belongs to (especially important for failures).
            const taskId = r.action.data?.taskId;
            const prefix = taskId ? `[task:${taskId}] ` : '';
            return prefix + classified.immediate;
          }).join('\n');

          // Inject a synthetic "parallel group done" record so executePlaybookReactive
          // picks it up as the last feedback entry
          session.recordAction(
            { intent: '_parallel_done', actionType: 'direct', _parallelGroup: true },
            {
              _parallelResults: parallelSummary,
              _parallelSubActions: parallelResults.map(r => r.action),
              _parallelImageBlocks: parallelImageBlocks.length > 0 ? parallelImageBlocks : null
            }
          );

          if (process.env.KOI_DEBUG_LLM) {
            const summary = parallelResults.map(r => `${r.action.intent || r.action.type}: ${r.error ? '❌' : '✅'}`).join(', ');
            console.error(`[Agent:${this.name}] ⚡ Parallel done: ${summary}`);
          }

          // Update thinkingHint from the last successful parallel action
          // (without this, the hint stays stale from before the parallel batch)
          const lastOk = [...parallelResults].reverse().find(r => !r.error);
          if (lastOk) {
            thinkingHint = this._describeNextStep(lastOk.action, lastOk.result) || 'Thinking';
          }
          channel.planning(`🤖 \x1b[1m\x1b[38;2;173;218;228m${this.name}\x1b[0m \x1b[38;2;185;185;185m${thinkingHint}\x1b[0m`);
          continue;
        }
        // ────────────────────────────────────────────────────────────────────

        const intent = action.intent || action.type || 'unknown';
        channel.log('action', `${this.name}: Executing ${intent}${action.id ? ' [' + action.id + ']' : ''}`);

        // For delegate actions, log the FULL task spec the parent is
        // handing over to the delegate — subject + complete description,
        // never truncated. Useful when debugging "the delegate is doing
        // the wrong thing": you can see EXACTLY what the parent told it
        // to do (e.g. whether it forwarded user attachments, whether
        // the description matches the user's actual ask, etc.).
        if (action.actionType === 'delegate') {
          const _taskSpec = action.data || action.task || {};
          const _subj = _taskSpec.subject || _taskSpec.id || '(no subject)';
          const _desc = typeof _taskSpec.description === 'string' ? _taskSpec.description : '(no description)';
          channel.log(
            'action',
            `${this.name}: Delegating to ${intent} — subject="${_subj}"\n` +
            `--- task description (full) ---\n${_desc}\n--- end task description ---`,
          );
        }

        if (process.env.KOI_DEBUG_LLM) {
          console.error(`[Agent:${this.name}] 🎯 Reactive step ${session.iteration + 1}: ${intent}`);
        }

        // Phase-gate `return` here — the inline return handler below short-circuits
        // before _executeAction runs, so the gate in _executeAction never sees it.
        // `cant return` must block the delegate from bailing out of non-terminal phases.
        if (intent === 'return') {
          const _phaseName = this.state?.statusPhase;
          const _phaseConfig = this.phases?.[_phaseName];
          const _phaseCant = Array.isArray(_phaseConfig?.deniedPermissions) ? _phaseConfig.deniedPermissions : null;
          // In headless exit-on-complete mode (scheduled task OR a Telegram chat
          // turn) `return` means "I'm done" → let it terminate so the process
          // exits, instead of looping until the prompt_user backstop force-quits.
          // The `cant return` phase guard only applies to interactive multi-phase
          // flows (GUI), where the agent must advance phases explicitly.
          const _unattendedExit = process.env.KOI_EXIT_ON_COMPLETE === '1';
          if (_phaseCant && _phaseCant.includes('return') && !_unattendedExit) {
            const _errMsg = `Action 'return' is not allowed in phase '${_phaseName}': permission 'return' is denied (\`cant return\`). Call 'phase_done' when you are finished with this phase to advance to a terminal phase before returning.`;
            channel.log('agent', `${this.name}: phase-gate rejected 'return' in phase '${_phaseName}' — blocked by \`cant return\``);
            session.recordAction(action, { success: false, error: _errMsg, phaseGated: true });
            contextMemory.add(
              'user',
              `❌ return REJECTED: ${_errMsg}`,
              `❌ return blocked in phase '${_phaseName}'`,
              null,
            );
            thinkingHint = 'Advancing phase';
            continue;
          }
        }

        // Print token/memory summary before return (reset accumulator)
        if (intent === 'return') {
          this._printTokenSummary(session, contextMemory, { reset: true });
        }

        // CHECK TERMINAL ACTION
        if ((action.intent || action.type) === 'return') {
          let returnData = action.data || {};

          // Apply state updates if present
          if (returnData && typeof returnData === 'object' && (returnData.state_updates || returnData.stateUpdates)) {
            const updates = returnData.state_updates || returnData.stateUpdates;
            Object.keys(updates).forEach(key => {
              this.state[key] = updates[key];
            });
            const { state_updates, stateUpdates, ...cleanData } = returnData;
            returnData = cleanData;
          }

          // ── USER-APPROVAL GATE ────────────────────────────────────────────
          // A task flagged `requiresApproval` CANNOT be completed until the
          // user has explicitly approved it. We block the return here and
          // push the agent back into the loop with an instruction to ask the
          // user (via prompt_user) and, once they approve, record it with
          // `task_update approved:true` before returning again. The gate keys
          // off the in_progress task OWNED by this agent — i.e. the one it
          // actually picked up — so System's own coordinator returns are never
          // affected (it never owns the executor task). A `{ success:false }`
          // return is a legitimate failure report and is allowed through so
          // the executor can surface a blocker without being trapped here.
          // Capped at 5 attempts so a stubborn LLM can't deadlock the session.
          {
            const _failedReturn = returnData && returnData.success === false;
            if (!_failedReturn) {
              try {
                const { taskManager: _tmApproval } = await import('../state/task-manager.js');
                const _ownTask = _tmApproval.list().find(
                  t => t.owner === this.name && t.status === 'in_progress'
                );
                if (_ownTask && _ownTask.requiresApproval === true && _ownTask.approved !== true) {
                  if (!session._approvalRejectCount) session._approvalRejectCount = 0;
                  session._approvalRejectCount++;
                  if (session._approvalRejectCount <= 5) {
                    const _note = (_ownTask.approvalNote || '').trim()
                      || '(no note was provided — re-read the task description to determine exactly what the user must approve)';
                    channel.log('agent', `${this.name}: return BLOCKED — task #${_ownTask.id} requires user approval (attempt ${session._approvalRejectCount}/5)`);
                    session.recordAction(action, {
                      success: false,
                      error: 'return blocked — this task requires explicit user approval',
                    });
                    contextMemory.add(
                      'user',
                      `❌ RETURN BLOCKED — task #${_ownTask.id} ("${_ownTask.subject}") requires explicit USER APPROVAL before it can be completed, and you have NOT recorded the user's approval yet.\n\n` +
                      `WHAT THE USER MUST APPROVE (from the task):\n${_note}\n\n` +
                      `Do this NOW, do not return yet:\n` +
                      `1. Call prompt_user to show the user what needs approving (in THEIR language) and ask them to approve or request changes.\n` +
                      `2. If the user APPROVES → call task_update { taskId: "${_ownTask.id}", approved: true } and THEN call return.\n` +
                      `3. If the user REJECTS or wants changes → address their feedback first; do NOT mark approved.\n` +
                      `NEVER set approved:true without an explicit go-ahead from the user.`,
                      `return blocked — task #${_ownTask.id} needs user approval`,
                      null,
                    );
                    thinkingHint = _h('requestingApproval', 'Requesting approval');
                    continue;
                  }
                  channel.log('agent', `${this.name}: approval gate exhausted after ${session._approvalRejectCount} attempts on task #${_ownTask.id} — letting return through.`);
                }
              } catch { /* non-fatal — never trap a return on a gate failure */ }
            }
          }

          // In CLI mode, "return" means "task done, wait for next user input".
          // For delegate agents this does NOT apply — they must return the result
          // to the agent that called them, not wait for user input.
          if (process.env.KOI_CLI_MODE === '1' && !isDelegate) {
            // ── AUTO-RECOVERY: resume plan if tasks are still pending ──────────
            // This catches cases where a parallel delegate silently failed,
            // the LLM called return() prematurely, or any other early exit.
            // Cap at 5 recovery attempts per session to avoid infinite loops.
            let _recoveredToTasks = false;
            if (!session._recoveryAttempts) session._recoveryAttempts = 0;
            if (session._recoveryAttempts < 5) {
              try {
                const { taskManager: _tm } = await import('../state/task-manager.js');
                const _unfinished = _tm.list().filter(t => t.status === 'pending' || t.status === 'in_progress');
                if (_unfinished.length > 0) {
                  session._recoveryAttempts++;
                  _recoveredToTasks = true;
                  const _pendingList = _unfinished.map(t => `  [${t.id}] ${t.subject} (${t.status})`).join('\n');
                  channel.print(`\x1b[33m⚡ Plan incomplete — ${_unfinished.length} task(s) still pending. Resuming automatically...\x1b[0m`);
                  channel.log('agent', `${this.name}: Auto-recovery: ${_unfinished.length} task(s) still pending (attempt ${session._recoveryAttempts}/5)`);
                  Agent._cliHooks?.onBusy?.(true);
                  session.recordAction(action, returnData);
                  contextMemory.add(
                    'user',
                    `AUTO-RECOVERY: You called return() but the following tasks are still unfinished:\n${_pendingList}\n\nDo NOT call prompt_user. Call task_list immediately and continue executing the remaining tasks. Never leave tasks pending.`,
                    `Unfinished tasks remain (${_unfinished.length}): ${_unfinished.map(t => t.subject).join(', ')}`,
                    null
                  );
                  thinkingHint = _h('resumingPlan', 'Resuming plan');
                  continue;
                } else {
                  // All tasks done — reset recovery counter for next invocation
                  session._recoveryAttempts = 0;
                }
              } catch { /* non-fatal — fall through to normal completion */ }
            }
            // ─────────────────────────────────────────────────────────────────

            if (!_recoveredToTasks) {
              channel.log('agent', `${this.name}: Task completed, waiting for next input`);
              // Headless --exit one-shot: task done → exit. NOT YOLO — a YOLO
              // chat tab stays alive and waits for the next message.
              if (isExitOnComplete() && !this.amnesia) {
                channel.log('agent', `[exit-mode] Root agent returned — exiting.`);
                if (returnData?.summary) channel.print(returnData.summary);
                process.exit(0);
              }
              // Commit pending changes
              if (sessionTracker && sessionTracker.hasPendingChanges()) {
                await this._commitSessionChanges(interpolatedPlaybook);
                const lastSummary = sessionTracker.lastCommitSummary;
                if (lastSummary) channel.print(`\x1b[2m${lastSummary}\x1b[0m`);
              }
              // Save context memory
              if (!this.amnesia && sessionTracker) {
                sessionTracker.saveConversation(this.name, contextMemory.serialize());
              }
              // Release busy state
              Agent._cliHooks?.onBusy?.(false);
              // Auto-deactivate one-shot workflows now that the root agent
              // is back to idle. task-manager.js already handles workflows
              // whose activation created tasks (fires deactivate_workflow
              // when every task reaches `completed`). But workflows that
              // run as a single MCP/tool call — e.g. background_remove —
              // never populate the task queue, so without this hook the
              // banner stays stuck in "Borrando fondo… (cancelar)" even
              // after the image was delivered. Scope: only the root agent
              // (System), only when no pending/in_progress tasks remain.
              if (this === Agent._rootAgent) {
                try {
                  const { taskManager: _tm2 } = await import('../state/task-manager.js');
                  const _activeWorkflow = this.state?.activeWorkflow;
                  const _stillPending = _tm2.list().some(
                    t => t.status === 'pending' || t.status === 'in_progress'
                  );
                  if (_activeWorkflow && !_stillPending) {
                    await this.callAction('deactivate_workflow', { name: _activeWorkflow });
                  }
                  // Auto-deactivate skills now that the root is back to idle.
                  // Delegates wipe their skills at the START of every
                  // invocation; the root never does, so without this it
                  // accumulates whatever it activated for task #1 and leaks
                  // those instructions into every later, unrelated turn —
                  // and the next task re-activates fresh anyway via the
                  // catalog (progressive disclosure). Only when no work is
                  // pending, so a multi-step plan still in flight keeps its
                  // skills. Frontmatter `autoActivateSkills` are re-applied
                  // at the next invocation, so dropping them here is safe.
                  if (!_stillPending) {
                    const _active = Array.isArray(this.state?.skills) ? [...this.state.skills] : [];
                    for (const _sk of _active) {
                      try { await this.callAction('deactivate_skill', { name: _sk }); } catch { /* non-fatal */ }
                    }
                  }
                } catch { /* non-fatal — banner stays active, no harm */ }
              }
              this._printTokenSummary(session, contextMemory, { reset: true });
              // Tick memory (age entries)
              await contextMemory.tick();
              // Task is done — drop pinned tool schemas so the next task
              // doesn't inherit "Tool schemas you recently requested" for
              // tools that may not even be relevant anymore. Without this
              // the dynamic block accumulates across every task in the
              // same CLI session (the loop never exits between tasks; it
              // just waits for the next user prompt).
              this._expandedTools = new Map();
              // Record the return so the LLM knows the task is done,
              // and add feedback telling it to wait for user input
              session.recordAction(action, returnData);
              contextMemory.add(
                'user',
                'Task completed. Wait for the user to type something — use prompt_user now.',
                'Task completed.',
                null
              );
              thinkingHint = _h('thinking', 'Thinking');
              // Show spinner immediately so there's no gap before next callReactive
              channel.planning(`🤖 \x1b[1m\x1b[38;2;173;218;228m${this.name}\x1b[0m \x1b[38;2;185;185;185m${thinkingHint}\x1b[0m`);
              // Continue the loop — LLM will be called again and should prompt_user
              continue;
            }
          }

          // ── ANTI-HALLUCINATION GUARD for task-creating delegates ──────
          // If the delegate has `write_tasks` permission (i.e. it is a
          // planner-role agent whose JOB is to decompose work into
          // task_create calls) and it claims a positive outcome, verify
          // that the global TaskManager actually has tasks. If not, the
          // LLM hallucinated success without doing the work: inject a
          // correction and continue the loop so the agent is forced to
          // actually call task_create before returning again.
          if (isDelegate && this.hasPermission?.('write_tasks') && returnData && typeof returnData === 'object') {
            const _claimsSuccess =
              returnData.success === true
              || (typeof returnData.taskCount === 'number' && returnData.taskCount > 0)
              || (typeof returnData.summary === 'string' && returnData.summary.length > 0 && returnData.success !== false);
            if (_claimsSuccess) {
              try {
                const { taskManager: _tmPlanner } = await import('../state/task-manager.js');
                const _liveTasks = _tmPlanner.list();
                const _realCount = _liveTasks.length;

                if (_realCount === 0) {
                  if (!session._plannerRejectCount) session._plannerRejectCount = 0;
                  session._plannerRejectCount++;

                  // After 3 rejections, give up and let the return proceed
                  // so we don't get stuck in an infinite loop.
                  if (session._plannerRejectCount <= 3) {
                    channel.log('task', `${this.name}: Return REJECTED — claimed success but TaskManager is empty (attempt ${session._plannerRejectCount}/3). Forcing retry.`);
                    session.recordAction(action, {
                      success: false,
                      error: 'Return rejected: no tasks created',
                    });
                    contextMemory.add(
                      'user',
                      `❌ RETURN REJECTED. You claimed to have planned work but the task list is EMPTY — you never called task_create. ` +
                      `Do NOT print another summary and do NOT call return yet. Instead, emit a batch of task_create actions NOW, one per step in your plan, with hyper-detailed descriptions (200-500 words each, covering file paths, class names, imports, constraints, tests, gotchas). ` +
                      `After all task_create calls succeed, wire dependencies with task_update addBlockedBy, THEN call return. ` +
                      `This is attempt ${session._plannerRejectCount}/3 — after 3 failures the plan will be abandoned.`,
                      `Return rejected (${session._plannerRejectCount}/3): no tasks created`,
                      null
                    );
                    thinkingHint = _h('creatingTasks', 'Creating tasks');
                    continue;
                  }
                  channel.log('task', `${this.name}: Return accepted after ${session._plannerRejectCount} rejections — giving up on validation.`);
                } else {
                  // Runtime-measured taskCount overrides whatever the LLM said.
                  // Don't let the model hallucinate the number.
                  if ('taskCount' in returnData || _realCount > 0) {
                    returnData.taskCount = _realCount;
                  }
                  channel.log('task', `${this.name}: Return verified: ${_realCount} task(s) in TaskManager.`);
                }
              } catch (err) {
                channel.log('task', `${this.name}: Return validation failed (non-fatal): ${err?.message || err}`);
              }
            }
          }

          if (isDelegate) {
            channel.log('agent', `${this.name}: Delegate task completed, returning to caller`);
            // Fire-and-forget: harvest durable artifacts (URLs visited,
            // files touched) from this delegate's session into the
            // shared session-knowledge store so sibling / follow-up
            // tasks can recall_memory them instead of re-running the
            // same web searches. Kept off the return path — any
            // failure is swallowed by the harvester and logged.
            import('./delegate-artifact-harvester.js')
              .then(({ harvestAndPersist }) => harvestAndPersist(this, session))
              .catch(() => { /* non-fatal */ });
          }
          session.terminate(returnData);
          terminated = true;
          break;
        }

        // ── AUTO-RECOVERY: intercept prompt_user when tasks are still pending ──
        // The LLM sometimes forgets to execute all tasks before prompting the user.
        // Cap at 3 attempts to avoid blocking legitimate prompt_user calls
        // (e.g. when the LLM needs to ask the user about a failed task).
        // Note: only intercept for PENDING tasks — in_progress tasks may be
        // legitimately waiting for the user (delegate returned { success: false }).
        if (intent === 'prompt_user' && process.env.KOI_CLI_MODE === '1' && !isDelegate) {
          if (!session._promptUserRecoveryAttempts) session._promptUserRecoveryAttempts = 0;
          if (session._promptUserRecoveryAttempts < 3) {
            try {
              const { taskManager: _tm2 } = await import('../state/task-manager.js');
              const _pendingOnly = _tm2.list().filter(t => t.status === 'pending');
              if (_pendingOnly.length > 0) {
                session._promptUserRecoveryAttempts++;
                const _pendingList = _pendingOnly.map(t => `  [${t.id}] ${t.subject}`).join('\n');
                channel.log('agent', `${this.name}: Auto-recovery: prompt_user intercepted — ${_pendingOnly.length} task(s) still pending (attempt ${session._promptUserRecoveryAttempts}/3)`);
                session.recordAction(action, { answer: '__tasks_pending__' });
                contextMemory.add(
                  'user',
                  `AUTO-RECOVERY: You called prompt_user but the following tasks are still PENDING (not yet delegated or executed):\n${_pendingList}\n\nDo NOT call prompt_user. Call task_list immediately and continue delegating and executing all remaining tasks. Mark completed tasks as "completed". Never leave tasks pending.`,
                  `Unfinished pending tasks (${_pendingOnly.length})`,
                  null
                );
                thinkingHint = _h('resumingPlan', 'Resuming plan');
                continue;
              } else {
                session._promptUserRecoveryAttempts = 0;
              }
            } catch { /* non-fatal */ }
          }
        }
        // ────────────────────────────────────────────────────────────────────

        // Delegates must NEVER prompt the user directly — convert to ask_parent.
        // Only the root (System) agent should talk to the user.
        // Delegates without explicit prompt_user permission get redirected to ask_parent.
        // Delegates WITH the permission (e.g. ProjectOnBoarding) talk to the user directly.
        const _hasDirectPrompt = this.hasPermission?.('prompt_user') ?? false;
        if ((intent === 'prompt_user' || intent === 'prompt_form') && isDelegate && _parentAnswerFn && !_hasDirectPrompt) {
          const question = action.question || action.prompt || action.title || 'Need clarification';
          channel.log('agent', `${this.name}: Redirecting ${intent} → ask_parent: "${question.substring(0, 80)}"`);
          const _answer = await _parentAnswerFn(question);
          const _answerMsg = `✅ ask_parent answered: "${_answer}"\n\nContinue your task using this answer.`;
          session.recordAction(action, { answer: _answer });
          contextMemory.add('user', _answerMsg, `Parent answered: "${_answer}"`, null);
          thinkingHint = _h('reviewingAnswer', 'Reviewing answer');
          continue;
        }

        // Release busy state before giving control to the user.
        // keepSlots=true: named delegate slots stay visible while we wait for input.
        if (intent === 'prompt_user') {
          Agent._cliHooks?.onBusy?.(false, { keepSlots: true });
        }

        // Commit pending changes before returning control to the user (prompt_user)
        if (intent === 'prompt_user' && sessionTracker && sessionTracker.hasPendingChanges()) {
          await this._commitSessionChanges(interpolatedPlaybook);
          const lastSummary = sessionTracker.lastCommitSummary;
          if (lastSummary) channel.print(`\x1b[2m${lastSummary}\x1b[0m`);
        }

        // EXECUTE ACTION
        try {
          // Update hint BEFORE execution so the user sees what's about to happen
          const actionDef = actionRegistry.get(intent);
          if (actionDef?.thinkingHint) {
            thinkingHint = typeof actionDef.thinkingHint === 'function' ? actionDef.thinkingHint(action) : actionDef.thinkingHint;
          } else if (action.actionType === 'delegate') {
            const _agentKey = intent.split('::')[0];
            thinkingHint = `Delegating to ${_agentKey.charAt(0).toUpperCase() + _agentKey.slice(1)}`;
          }
          channel.planning(channel.buildActionDisplay(this.name, action));

          // Reset action grouping for user-facing actions (print, prompt, delegate)
          const _userFacing = new Set(['print', 'prompt_user', 'call_llm', 'return']);
          if (_userFacing.has(intent) || action.actionType === 'delegate') {
            channel.resetActionGroup();
          }

          // For tool actions that don't manage their own display (shell does its own),
          // emit beginAction so consecutive reads/writes/edits are visually grouped.
          // Emit beginAction for all tool actions that don't manage their own
          // display (shell does its own). This lets the GUI show activity shimmer.
          const _SELF_MANAGED = new Set(['shell', 'prompt_user', 'prompt_form', 'print', 'update_state', 'return']);
          const _isGroupedTool = !_SELF_MANAGED.has(intent) && action.actionType !== 'delegate';
          if (_isGroupedTool) channel.beginAction(intent, action.url || action.path || action.pattern || action.query || action.subject || '');

          // Propagate user-attached images to delegate agent so it sees them too.
          // session._lastConsumedImages is set by llm-provider after injecting images.
          if (action.actionType === 'delegate' && session._lastConsumedImages?.length > 0) {
            this._lastConsumedImages = session._lastConsumedImages;
            session._lastConsumedImages = null;
          }

          // ── BACKGROUND DELEGATION ─────────────────────────────────────────
          // Handlers declared with 'async' in .koi run in background automatically.
          // The caller can override with "await": true to wait synchronously.
          let _isAsyncHandler = false;
          if (action.actionType === 'delegate' && !action.await) {
            try {
              const _tm = await this.findTeamMemberForIntent(intent);
              if (_tm) {
                const _handler = _tm.agent.handlers?.[_tm.event];
                if (_handler?.__async__) _isAsyncHandler = true;
              }
            } catch { /* non-fatal */ }
          }
          if (_isAsyncHandler && action.actionType === 'delegate') {
            if (!session._backgroundDelegates) session._backgroundDelegates = [];

            // Prevent duplicate: if a background delegate for the same intent is already running, skip
            const _alreadyRunning = session._backgroundDelegates.some(bg => bg.intent === intent);
            if (_alreadyRunning) {
              channel.log('agent', `${this.name}: Skipping duplicate background delegate for ${intent} (already running)`);
              contextMemory.add('user',
                `Background task for ${intent} is already running. Waiting for it to complete.`,
                `Duplicate delegate skipped`, null);
              continue;
            }
            action._background = true;
            // Pre-mark agent name as background so spinner is suppressed immediately
            const _bgAgentName = intent.split('::')[0];
            channel.markSlotBackground?.(_bgAgentName);
            const _bgAction = { ...action };
            const _bgEntry = { promise: null, action: _bgAction, intent, startedAt: Date.now() };
            const _bgContextMemory = contextMemory;
            const _bgChannel = channel;
            const _bgSession = session;
            const _bgIntent = intent;
            const _bgPromise = this._executeAction(_bgAction, _bgAction, session.actionContext)
              .then(({ result: bgResult }) => {
                // Inject result into context memory so System knows about it
                const _agent = _bgIntent.split('::')[0];
                const _preview = bgResult ? JSON.stringify(bgResult).substring(0, 300) : 'null';
                _bgContextMemory.add('user',
                  `Background task completed: ${_bgIntent} returned: ${_preview}\nInform the user about the result.`,
                  `Background ${_agent} done`, null);
                _bgSession.recordAction(_bgAction, bgResult);
                _bgChannel.log('agent', `Background delegate completed: ${_bgIntent}`);
                return { action: _bgAction, result: bgResult, error: null };
              })
              .catch(err => {
                const _agent = _bgIntent.split('::')[0];
                _bgContextMemory.add('user',
                  `Background task FAILED: ${_bgIntent} — ${err.message}`,
                  `Background ${_agent} failed`, null);
                _bgSession.recordAction(_bgAction, { _background: true, success: false, error: err.message });
                _bgChannel.log('agent', `Background delegate failed: ${_bgIntent} — ${err.message}`);
                // Revert task to pending so System doesn't spawn a duplicate delegate
                if (_bgAction._taskId) {
                  try {
                    const wq = _bgSession._workQueue || globalThis.__koiWorkQueue;
                    if (wq) {
                      const task = wq.get(_bgAction._taskId);
                      if (task && task.status === 'in_progress') {
                        wq.update(_bgAction._taskId, { status: 'pending' });
                        _bgChannel.log('agent', `Reverted task ${_bgAction._taskId} to pending after background failure`);
                      }
                    }
                  } catch {}
                }
                return { action: _bgAction, result: null, error: err };
              })
              .finally(() => {
                // Remove from list and update footer
                const idx = _bgSession._backgroundDelegates?.indexOf(_bgEntry);
                if (idx >= 0) _bgSession._backgroundDelegates.splice(idx, 1);
                const remaining = _bgSession._backgroundDelegates?.length || 0;
                if (remaining > 0) {
                  _bgChannel.setInfo('background', `↗ ${remaining} background`);
                } else {
                  _bgChannel.setInfo('background', null);
                }
                // Wake up the prompt if System is waiting for user input
                // by submitting a synthetic "background task done" signal
                try {
                  const _uiBridge = Agent._cliHooks?.getUiBridge?.();
                  if (_uiBridge?.submitInput) {
                    _uiBridge.submitInput({ text: '', _backgroundResult: true });
                  }
                } catch { /* non-fatal */ }
              });
            _bgEntry.promise = _bgPromise;
            session._backgroundDelegates.push(_bgEntry);
            const _bgAgent = intent.split('::')[0];
            channel.log('agent', `${this.name}: Background delegate started: ${intent}`);
            // Record as "started" — the real result comes later
            session.recordAction(action, { _background: true, status: 'running', message: `${intent} running in background` });
            // Inform the user that the task is running in the background.
            // Then tell the LLM to wait for user input.
            const _taskSubject = action.task?.subject || action.subject || intent.split('::').pop();
            contextMemory.add('user',
              `${_bgAgent} is now working on "${_taskSubject}" in the background. You MUST print a brief message to the user telling them what is being done and that you'll notify them when it's ready. Example: "I'm working on your infographic in the background — I'll let you know when it's done. In the meantime, feel free to ask me anything else." Then call prompt_user to wait for the user's next request. The background task will deliver its result automatically when done.`,
              `${_bgAgent} dispatched to background`, null);
            continue;
          }

          let { result } = await this._executeAction(action, action, session.actionContext);

          channel.clear();

          // Emit endAction for every grouped tool — channels decide what to render.
          // GUI needs the signal to clear the ephemeral activity shimmer; terminal
          // skips empty-detail success lines to stay uncluttered.
          if (_isGroupedTool) {
            const _ok = result?.success !== false && !result?.denied;
            if (!_ok) {
              const _errMsg = intent === 'web_fetch' && result?.error
                ? `Error: ${result.error.substring(0, 80)}`
                : (result?.error ? result.error.substring(0, 60) : 'failed');
              channel.endAction(false, _errMsg);
            } else if (intent === 'web_fetch') {
              const _chars = result?.chars || result?.fileSize || 0;
              const _size = _chars >= 1024 ? `${(_chars / 1024).toFixed(1)}KB` : `${_chars}B`;
              channel.endAction(true, `Received ${_size} (200 OK)`);
            } else {
              channel.endAction(true, '');
            }
          }

          // Intercept slash commands from prompt_user (e.g. /history, /diff, /undo)
          while (intent === 'prompt_user' && typeof result?.answer === 'string' && result.answer.startsWith('/')) {
            const slashResult = await this._handleSlashCommand(result.answer, action, session);
            if (!slashResult.handled) break;
            // If the slash command returned an answer, use it as the user's response
            // (e.g. /init injects a prompt for the agent to process)
            if (slashResult.result?.answer) {
              result = { answer: slashResult.result.answer };
              break;
            }
            channel.planning(channel.buildActionDisplay(this.name, action));
            const { result: newResult } = await this._executeAction(action, action, session.actionContext);
            channel.clear();
            result = newResult;
          }

          // Re-enter busy state after prompt_user resolves
          if (intent === 'prompt_user') {
            // Check if this is a synthetic wake-up from a background delegate completing
            const _isBgWakeup = result && typeof result === 'object' && result._backgroundResult;
            if (_isBgWakeup) {
              // Don't echo to user — the result was already injected into context memory
              // by the .then() handler. Just continue the loop so the LLM sees it.
              result = { answer: '' };
            }
            Agent._cliHooks?.onBusy?.(true);
            channel.planning(`🤖 \x1b[1m\x1b[38;2;173;218;228m${this.name}\x1b[0m \x1b[38;2;185;185;185m${thinkingHint || 'Processing your answer'}\x1b[0m`);
            // Build the user message string the rest of the runtime will
            // treat as "what the user just said". When attachments came
            // with the prompt, append a markdown bullet list of file
            // paths so the CURRENT FOCUS block (system-prompt-builder.
            // _buildTriggerTask reads `_lastUserMessage`) and downstream
            // consumers know about them. Full paths — never basenames —
            // so a delegate can copy the list verbatim into a
            // referenceImages / referenceVideos call.
            let _lastUserText = _isBgWakeup ? null : (result?.answer || null);
            // A voice-note / image-only message has an EMPTY answer but is STILL
            // a real user turn (the user spoke their instructions instead of
            // typing). Append the attachment paths even when the text is empty
            // so `_lastUserMessage` is non-null — otherwise the turn is treated
            // as "the user said nothing": no markTurnStart, no reclassify, no
            // user.message reaction, and the model keeps the stale (non-audio)
            // route from the previous turn.
            if (!_isBgWakeup && Array.isArray(result?.attachments) && result.attachments.length > 0) {
              const _paths = result.attachments
                .filter(a => a && a.path)
                .map(a => a.path);
              if (_paths.length > 0) {
                _lastUserText = `${_lastUserText ? _lastUserText + '\n\n' : ''}**Attached files:**\n${_paths.map(p => `- ${p}`).join('\n')}`;
              }
            }
            this._lastUserMessage = _lastUserText;
            // New user message → reset the blocked-result window so the
            // handling block (gated on `recentFailure`) drops once the user
            // moves on from whatever failed last turn.
            if (!_isBgWakeup && _lastUserText) session.markTurnStart();
            channel.log('agent', `${this.name}: _lastUserMessage set to: ${this._lastUserMessage ? `"${this._lastUserMessage.substring(0, 50)}"` : 'null'} (isBgWakeup=${_isBgWakeup}, answer=${result?.answer ? `"${result.answer.substring(0, 50)}"` : 'null'})`);

            // Fire user.message reaction
            if (!_isBgWakeup && this._lastUserMessage) {
              fireReaction(this, 'user.message', null, {
                user: { message: this._lastUserMessage, attachments: result?.attachments || [] },
                state: this.state,
              });
            }

            // Share with session tracker so delegate commits can also use the user's request
            if (sessionTracker && this._lastUserMessage) {
              sessionTracker._lastUserRequest = this._lastUserMessage;
            }

            // ── FORCED-WORKFLOW HOOK ──────────────────────────────────────────
            // No more LLM-classifier auto-match: workflows are now surfaced
            // to the agent as bare names in the system prompt and invoked
            // explicitly via the `run_workflow` tool. We still call into
            // `_autoMatchWorkflow` here because the GUI Workflows tab's
            // "Run" button drops a `_forceWorkflow` flag on the root agent
            // plus a hidden user message; this hook reads the flag and
            // runs the requested workflow without going through the LLM.
            if (!isDelegate && this._lastUserMessage) {
              try {
                await this._autoMatchWorkflow(this._lastUserMessage);
              } catch (e) {
                channel.log('workflow', `${this.name}: Forced-workflow hook failed: ${e.message}`);
              }

              // NOTE: the root coordinator (System) does NOT auto-activate
              // skills here. System's role is to route, not to execute —
              // and domain skills (mobile-development, docx, …) would
              // pollute System's routing prompt without ever being used,
              // because delegates get their own skills at delegate-start
              // via the `isDelegate` branch earlier in handle(). Skills
              // live on the executor, not the router. If System falls
              // through to direct execution (whitelist cases only — pure
              // lookups with no state change), it doesn't need skills
              // either.
            }

            // Clear completed tasks on new user input (keeps the slate clean).
            // Do NOT clear pending/in-progress tasks — the user may be continuing
            // work from a resumed session or referring to existing tasks.
            try {
              const { taskManager: _tmCleanup } = await import('../state/task-manager.js');
              const _allTasks = _tmCleanup.list();
              const _allCompleted = _allTasks.length > 0 && _allTasks.every(t => t.status === 'completed');
              if (_allCompleted) {
                channel.log('agent', `${this.name}: Clearing ${_allTasks.length} completed task(s) on new user input`);
                _tmCleanup.reset();
              }
              // Reset recovery counter for the new request
              session._recoveryAttempts = 0;
            } catch { /* non-fatal */ }
          }

          // Flag the session for reclassification — the user's new message may require a different model.
          // An empty-text message that carries attachments (a voice note / image)
          // still counts: it's a new user turn that may need a different (e.g.
          // audio-capable) model.
          if (intent === 'prompt_user' && (result?.answer || (Array.isArray(result?.attachments) && result.attachments.length > 0))) {
            session._needsReclassify = true;
            // New user message → reset compliance exhaustion so providers get a fresh chance
            session._complianceExhausted = false;
            session._complianceRetries = 0;
            session._declinedProviders?.clear();
          }

          // Save input history, dialogue, and context memory after prompt_user
          // (persists memory in case user closes with Ctrl+C before loop ends)
          if (intent === 'prompt_user' && sessionTracker && result) {
            // appendDialogue FIRST — it creates the session dir (via mkdirSync),
            // which saveInputHistory and saveConversation depend on.
            //
            // Persist BOTH the user's text AND the attached file paths. The
            // dialogue.jsonl is the canonical session log that delegates
            // replay into their own contextMemory (see ~line 1599 of this
            // file). If we only stored `text`, the Planner / Worker would
            // wake up with the user's words but ZERO attachment paths —
            // exactly the failure mode where `generate_image` was getting
            // called with no `referenceImages`. Storing `attachments` as a
            // sibling field lets the replay reconstruct the full
            // "text + **Attached files:** bullet list" verbatim, so the
            // delegate sees the same message body the root agent saw.
            const { attachmentTypeFromPath: _attType } = await import('../state/attachment-registry.js');
            const _dialogueAtts = Array.isArray(result.attachments)
              ? result.attachments
                  .filter(a => a && a.path)
                  // Type from the extension (not a bare 'file') so a replayed
                  // delegate session sees a mic recording as 'audio' too.
                  .map(a => ({ path: a.path, type: (a.type && a.type !== 'file') ? a.type : _attType(a.path) }))
              : [];
            sessionTracker.appendDialogue({
              ts: Date.now(),
              type: 'user_input',
              text: result.answer || '',
              ...(_dialogueAtts.length > 0 ? { attachments: _dialogueAtts } : {}),
            });
            try {
              const getInputHistory = (await import('../io/channel.js')).channel.getHistory;
              sessionTracker.saveInputHistory(getInputHistory());
            } catch { /* non-fatal */ }
            if (!this.amnesia) {
              sessionTracker.saveConversation(this.name, contextMemory.serialize());
            }
          }

          // Log action results to dialogue.
          //
          // USER-VISIBLE assistant output (`print` / `assistant_message` /
          // `show_result`) IS the shared conversation that every agent replays
          // (see the cross-agent replay near line 1622) — so it must be stored
          // IN FULL. Truncating it (the old `substring(0, 200)`) meant a
          // delegate that printed a long shot-list table only persisted its
          // first 200 chars, so the coordinator replayed a headless snippet
          // with zero rows and still had nothing to work from. Everything else
          // is tool noise (shell, read_file, …) → keep a short preview so the
          // log doesn't balloon.
          if (intent !== 'prompt_user' && sessionTracker) {
            const _isUserVisible =
              intent === 'print' || intent === 'assistant_message' || intent === 'show_result';
            const resultPreview = result
              ? (_isUserVisible
                  ? (typeof result === 'string' ? result : JSON.stringify(result))
                  : JSON.stringify(result).substring(0, 200))
              : 'null';
            sessionTracker.appendDialogue({ ts: Date.now(), type: 'action', intent, result: resultPreview });
          }

          session.recordAction(action, result);

          // ── Ephemeral delegate info ──────────────────────────────────────
          // When a delegate returns, store ephemeral info so compose templates
          // can use @if (delegate) { ... } to show context-specific instructions.
          // Cleared at the start of the next LLM call (see _buildReactiveSystemPrompt).
          if (action.actionType === 'delegate') {
            const _delegateAgent = (action.intent || '').split('::')[0];
            const _delegateEvent = (action.intent || '').split('::')[1] || '';
            this._ephemeralDelegate = {
              agent: _delegateAgent,
              event: _delegateEvent,
              success: result?.success !== false && !result?.error,
              data: result || null,
            };

            // Fire <delegateAgent>.result reaction. Also expose the same
            // result under the `any` alias so catch-all clauses
            // `when any.result { ... any.result.success ... }` can read it.
            const _resultPayload = {
              success: result?.success !== false && !result?.error,
              data: result?.data ?? result ?? null,
              error: result?.error ?? null,
              taskCount: result?.taskCount ?? result?.data?.taskCount ?? 0,
              cancelled: result?.cancelled ?? false,
            };
            const _reactionCtx = {
              [_delegateAgent]: { result: _resultPayload },
              any: { result: _resultPayload },
              state: this.state,
            };
            fireReaction(this, `${_delegateAgent}.result`, null, _reactionCtx);
          }

          // ── Auto-register external project dependencies ──────────────────
          // When any action touches a file outside the project root (read_file,
          // edit_file, write_file, search, shell with file paths, etc.), detect
          // the external project root and register it as a dependency.
          // This ensures .koi/dependencies.json stays in sync with what the
          // agent actually uses, regardless of whether config files declare it.
          try {
            const _actionPath = action.path || action.file || action.filePath;
            if (_actionPath) {
              const _projectDir = process.env.KOI_PROJECT_ROOT || process.cwd();
              const _resolvedActionPath = path.resolve(_actionPath);
              if (!_resolvedActionPath.startsWith(_projectDir + path.sep) && _resolvedActionPath !== _projectDir) {
                const { addManualDependency: _addDep } = await import('../code/local-dependency-detector.js');
                const _markers = ['package.json', 'pom.xml', 'build.gradle', 'Cargo.toml', 'go.mod', 'pyproject.toml', 'settings.gradle'];
                let _extRoot = fs.existsSync(_resolvedActionPath) && fs.statSync(_resolvedActionPath).isDirectory()
                  ? _resolvedActionPath
                  : path.dirname(_resolvedActionPath);
                for (let _i = 0; _i < 5; _i++) {
                  if (_markers.some(_m => fs.existsSync(path.join(_extRoot, _m)))) break;
                  const _parent = path.dirname(_extRoot);
                  if (_parent === _extRoot) break;
                  _extRoot = _parent;
                }
                if (_markers.some(_m => fs.existsSync(path.join(_extRoot, _m)))) {
                  _addDep(_projectDir, _extRoot, path.basename(_extRoot), 'auto-detected: agent accessed files in this project');
                }
              }
            }
          } catch { /* non-critical — never break the agent loop for this */ }

          // Inject streaming progress snapshots collected during generator actions (e.g. shell).
          // The LLM will see these checkpoints in its next context window, allowing it to reason
          // about intermediate output that occurred during long-running commands.
          if (this._pendingProgressUpdates?.length) {
            const updates = this._pendingProgressUpdates;
            this._pendingProgressUpdates = null;
            for (const { action: progressAction, update } of updates) {
              const label = progressAction.description || progressAction.intent || 'command';
              const outputSoFar = update.output_so_far || '';
              const truncated = outputSoFar.length > 2000
                ? outputSoFar.slice(-2000) + '\n...[earlier output not shown]'
                : outputSoFar;
              const msg = truncated
                ? `[${label} — streaming output at ${update.elapsed}s]\n${truncated}`
                : `[${label} — streaming output at ${update.elapsed}s] (no output yet)`;
              contextMemory.add('user', msg, `${label} streaming (${update.elapsed}s)`, null);
            }
          }

          // ── Task refresh: check if the task description was updated mid-flight ──
          // The System agent may have updated our task's description with user feedback
          // while we were working. If so, inject the updated spec into our context.
          if (_refreshTaskId) {
            try {
              const { taskManager: _tmRefresh } = await import('../state/task-manager.js');
              const _currentTask = _tmRefresh.get(String(_refreshTaskId));
              if (_currentTask && _currentTask.description !== _refreshLastDesc) {
                const _diff = _currentTask.description.slice((_refreshLastDesc || '').length).trim();
                const _feedbackMsg = _diff
                  ? `[TASK UPDATE] Your task has been updated with new user feedback:\n${_diff}`
                  : `[TASK UPDATE] Your task description has been replaced:\n${_currentTask.description}`;
                contextMemory.add('user', _feedbackMsg, 'task feedback injection', null);
                channel.log('agent', `${this.name}: Task #${_refreshTaskId} description updated mid-flight — injected feedback into context`);
                _refreshLastDesc = _currentTask.description;
              }
            } catch { /* non-fatal */ }
          }

          // ── Delegate feedback mailbox: drain pending messages from parent ──
          // The System agent (or feedback handler) can push messages to a running
          // delegate without aborting it. Check the mailbox between actions.
          if (isDelegate) {
            // Check by agent name and by slot ID
            const _slotId = channel.getCurrentSlotId?.();
            const _feedbackKeys = [this.name, _slotId].filter(Boolean);
            for (const _fbKey of _feedbackKeys) {
              const _fbMessages = Agent.drainDelegateFeedback(_fbKey);
              if (_fbMessages) {
                for (const _fbMsg of _fbMessages) {
                  contextMemory.add('user', `[FEEDBACK FROM USER] ${_fbMsg}`, 'delegate feedback', null);
                  channel.log('agent', `${this.name}: Received delegate feedback: ${_fbMsg.substring(0, 100)}`);
                }
              }
            }
          }

          // ask_parent: pause, get answer from parent, inject into memory, continue loop.
          // Works like prompt_user — no re-entry, no new session, memory stays intact.
          if (result && result.__askParent__ === true && isDelegate) {
            // ── ARGS GUARD: intercept delegates asking for their own task spec ──
            // Some LLMs ignore the injected 📋 YOUR TASK SPEC and ask the parent
            // "what is my task?" / "provide args". Short-circuit this by re-injecting
            // the args directly instead of wasting a parent LLM call.
            const _question = (result.question || '').toLowerCase();
            const _isAskingForArgs = /\b(provide|what|give|send|share|full)\b.*\b(args|task|description|instruction|fields|spec)\b/i.test(_question)
              || /\b(what should i do|what is my task|no task|missing task)\b/i.test(_question);
            if (_isAskingForArgs && session.iteration <= 3) {
              const _taskArgs = session.actionContext?.args;
              if (_taskArgs && Object.keys(_taskArgs).length > 0) {
                const _argsStr = Object.entries(_taskArgs)
                  .filter(([, v]) => v != null && v !== '')
                  .map(([k, v]) => `  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
                  .join('\n');
                channel.log('agent', `${this.name}: Intercepted ask_parent for task spec — re-injecting args directly`);
                contextMemory.add(
                  'user',
                  `⚠️ Your task spec was ALREADY provided. Here it is again:\n\n📋 YOUR TASK SPEC:\n${_argsStr}\n\nDo NOT ask again. Read the fields above and start implementing immediately. If args.description is present, that is your task. If args.instruction is present, that is your task. Use whatever fields are available.`,
                  `Task spec re-injected`,
                  null
                );
                thinkingHint = _h('readingTaskSpec', 'Reading task spec');
                continue;
              }
            }

            if (_parentAnswerFn) {
              const _answer = await _parentAnswerFn(result.question);
              const _answerMsg = `✅ ask_parent answered: "${_answer}"\n\nContinue your task using this answer. If you have no more questions, implement the task now.`;
              contextMemory.add('user', _answerMsg, `Parent answered: "${_answer}"`, null);
              thinkingHint = _h('reviewingAnswer', 'Reviewing answer');
              continue;
            }
            // No parent answer fn available — terminate (fallback for non-delegate context).
            session.terminate(result);
            terminated = true;
            break;
          }

          // Update token info in status bar after every action
          this._printTokenSummary(session, contextMemory);

          const full = result ? JSON.stringify(result) : 'null';
          channel.log('result', `${this.name}: ${full.length > 300 ? full.substring(0, 300) + '…' : full}`);

          if (process.env.KOI_DEBUG_LLM) {
            console.error(`[Agent:${this.name}] ✅ Result: ${full.length > 500 ? full.substring(0, 500) + '…' : full}`);
          }

          // Update thinking hint based on what just happened
          if (result && result.success === false) {
            thinkingHint = _h('retrying', 'Retrying');
            // Stop batch on ANY action returning success:false. The
            // tail of a batch almost always assumes earlier actions
            // succeeded — running `prompt_user` after a failed
            // `add_clip_to_timeline` (the canonical bug this guard
            // exists for), or `show_result` after a failed
            // `write_file`, or `return` after a failed `edit_file`,
            // are all bad UX: the user gets prompted / sees a result
            // built on broken state. Surfacing the error in the next
            // LLM iteration lets the agent correct course before any
            // dependent action runs. Truly independent batches (N
            // unrelated `task_create`s) lose one round-trip of
            // efficiency in exchange — acceptable trade.
            const intent = action?.intent || '';
            if (process.env.KOI_DEBUG_LLM) {
              console.error(`[Agent:${this.name}] ⛔ Action "${intent}" returned success:false — stopping batch.`);
            }
            break;
          } else {
            thinkingHint = this._describeNextStep(action, result) || 'Thinking';
          }
          // Immediately update spinner so there's no gap between action end and next LLM call
          channel.planning(`🤖 \x1b[1m\x1b[38;2;173;218;228m${this.name}\x1b[0m \x1b[38;2;185;185;185m${thinkingHint}\x1b[0m`);
        } catch (error) {
          channel.clear();
          const failedIntent = action?.intent || action?.type || 'unknown';
          // Quota exceeded thrown from inside a tool (embeddings, search, image
          // gen, etc.) — show the upgrade dialog, mark the session so we skip
          // the recovery LLM call, and break out of the turn. The loop does
          // NOT die: CLI mode will then wait for the user's next prompt.
          const { isQuotaExceededError, toQuotaExceededError } = await import('../llm/quota-exceeded-error.js');
          if (isQuotaExceededError(error)) {
            const quotaErr = toQuotaExceededError(error) || error;
            const { showQuotaExceededDialog } = await import('../llm/quota-dialog.js');
            await showQuotaExceededDialog(quotaErr);
            channel.log('agent', `${this.name}: Action "${failedIntent}" aborted — quota exceeded, waiting for user input`);
            session._quotaExceeded = true;
            break;
          }
          channel.log('error', `${this.name}: Action "${failedIntent}" failed [iter=${session.iteration}, delegate=${isDelegate}]: ${error.message}\n${error.stack}`);
          if (process.env.KOI_DEBUG_LLM) {
            console.error(`[Agent:${this.name}] ❌ Action "${failedIntent}" failed: ${error.message}\n${error.stack}`);
          }
          session.recordAction(action, null, error);
          thinkingHint = _h('rethinking', 'Rethinking');
          break;
        }
      }

      // Only EXTRA prompts get surfaced now (the first prompt was moved to the
      // batch end and ran normally — see the SAFETY block above). A turn can
      // have a single wait point, so any additional prompts were dropped; tell
      // the agent to re-issue them on a later turn. In the common case
      // (one prompt) this loop is empty — no synthetic "DROPPED" noise.
      for (const _dp of _droppedPrompts) {
        const _intent = _dp.intent || _dp.type || 'prompt_*';
        const _q = typeof _dp.question === 'string'
          ? _dp.question
          : (typeof _dp.message === 'string' ? _dp.message : '');
        const _ctx = _q ? ` (question was: "${_q.length > 120 ? _q.substring(0, 120) + '…' : _q}")` : '';
        const _msg =
          `⚠ ${_intent} was not run${_ctx}: a turn can only have ONE user-prompt (wait point), and another prompt already took that slot this turn. Re-issue it on a later turn if you still need it.`;
        try {
          session.recordAction(_dp, { success: false, error: _msg, dropped: true });
        } catch { /* non-fatal */ }
        try {
          contextMemory.add(
            'user',
            `⏸ ${_intent} deferred: ${_msg}`,
            `⏸ ${_intent} deferred (one wait point per turn)`,
            null,
          );
        } catch { /* non-fatal */ }
      }

      // ── MOBILE LOOP GUARD ──────────────────────────────────────────────
      // Detect when a mobile navigator repeats the same action pattern across
      // iterations. Instead of killing the navigator, escalate warnings so it
      // changes strategy. Only force-terminate after many repeats (truly stuck).
      // Tracks batches with at least one mutating action (tap, type, swipe, key).
      // Pure observation batches (observe, elements) are excluded.
      if (!terminated && actionBatch.length > 0) {
        const _MUTATING = new Set(['mobile_tap', 'mobile_type', 'mobile_swipe', 'mobile_key']);
        const _mutatingActions = actionBatch.filter(a => _MUTATING.has(a.intent || ''));
        if (_mutatingActions.length > 0) {
          const _batchSig = _mutatingActions.map(a =>
            `${a.intent||''}:${a.element||a.cell||a.text||a.key||a.direction||''}`
          ).join('|');
          if (!session._mobileLoopSigs) session._mobileLoopSigs = [];
          const _prevSigs = session._mobileLoopSigs;
          const _dupCount = _prevSigs.filter(s => s === _batchSig).length;
          _prevSigs.push(_batchSig);
          if (_prevSigs.length > 20) _prevSigs.shift();

          if (_dupCount >= 4) {
            // 5th repeat → strong warning + reset counter for fresh attempts
            contextMemory.add(
              'user',
              '🚨 STUCK: You have repeated the EXACT same actions 5 times with no progress. ' +
              'Your current approach is NOT working. STOP and RETHINK completely: ' +
              '(a) call mobile_observe(high) to see the actual screen state, ' +
              '(b) try completely different elements, cells, or navigation path, ' +
              '(c) go back/home and find an alternative route to the goal. ' +
              'You MUST change strategy NOW.',
              'Loop warning (strong)',
              null
            );
            session._mobileLoopSigs.length = 0;
          } else if (_dupCount >= 3) {
            // 4th repeat → medium warning
            contextMemory.add(
              'user',
              '⚠️ You have repeated the same actions 4 times. ' +
              'This approach is likely not working. Try a different strategy: ' +
              'different elements, different cells, or a different navigation path.',
              'Loop warning (medium)',
              null
            );
          } else if (_dupCount >= 2) {
            // 3rd repeat → gentle nudge
            contextMemory.add(
              'user',
              '💡 You repeated the same actions as a previous iteration. ' +
              'Consider whether this approach is making progress or if you should try something different.',
              'Loop warning',
              null
            );
          }
        }
      }

      if (terminated) {
        // Action batch was interrupted. Three possibilities:
        //   1. Explicit early-exit from the handler (stay gone).
        //   2. User-stop / error abort (exitedOnAbort set, stay gone).
        //   3. Cross-agent modify abort — RESUME the outer loop so the
        //      next iteration drains the updated inbox / queue instead
        //      of bailing out of the agent entirely.
        if (this._abortController?.signal?.aborted && this._abortReason === 'modify') {
          channel.log('agent', `${this.name}: mid-batch modify abort — resuming loop`);
          this._resetAbortController();
          continue;
        }
        break;
      }
    }

    // Clean up per-slot context memory reference
    _contextMemoryBySlot.delete(_ctxMemSlotKey);

    // Clear busy state when loop exits (root agent only — delegates skip this).
    if (!isDelegate) Agent._cliHooks?.onBusy?.(false);

    // Commit ALL pending file changes as ONE changeset when control returns to user
    if (sessionTracker && sessionTracker.hasPendingChanges()) {
      await this._commitSessionChanges(interpolatedPlaybook);
    }

    // Save final input history on loop exit
    if (sessionTracker) {
      try {
        const getInputHistory = (await import('../io/channel.js')).channel.getHistory;
        sessionTracker.saveInputHistory(getInputHistory());
      } catch { /* non-fatal */ }
    }

    if (process.env.KOI_DEBUG_LLM) {
      console.error(`[Agent:${this.name}] 🔄 Reactive loop finished after ${session.iteration} iterations`);
    }

    // The step cap of a call from code is a hard stop: the caller gets the error,
    // never a recovery turn that waits for a user who is not there.
    if (session._stepLimitHit) {
      throw new KoiStepLimitError(this.name, session.maxSteps);
    }

    // Save context memory state — only for non-delegate (main) agents.
    // Delegates have per-invocation amnesia: no cross-task memory bleed,
    // and parallel delegates of the same type don't race on this.contextMemoryState.
    if (!isDelegate && !this.amnesia) {
      this.contextMemoryState = contextMemory.serialize();
      if (sessionTracker) {
        sessionTracker.saveConversation(this.name, this.contextMemoryState);
      }
    }

    // In CLI mode, if the loop exited (consecutive errors, abort, etc.),
    // add a recovery message and re-enter. The loop should normally never exit
    // in CLI mode (return actions are handled as continue above).
    // Delegates must NOT enter this recovery path — they should propagate errors
    // back to the calling agent so it can handle them.
    if (process.env.KOI_CLI_MODE === '1' && !isDelegate) {
      const lastError = session.actionHistory.at(-1)?.error;
      const exitedOnErrors = session.consecutiveErrors >= session.maxConsecutiveErrors
        || (session._pivotCount || 0) > 3;

      channel.log('agent', `${this.name}: CLI mode — loop exited (errors: ${session.consecutiveErrors}, abort: ${exitedOnAbort}, recovery: ${_isRecovery})`);

      // Quota exceeded: do NOT recurse into the reactive loop (that would just
      // re-fire the same 402). Park the agent on a persistent prompt_user so
      // the process stays alive waiting for whatever the user types next.
      // Loop until we actually get a non-empty answer — exceptions and empty
      // results are swallowed so a transient channel hiccup can't bring down
      // the agent.
      if (session._quotaExceeded) {
        channel.log('agent', `${this.name}: Quota wait — parking on prompt_user until user types`);
        // Disable the WS idle-shutdown safety net: in GUI mode, opening the
        // subscription URL in the browser may steal focus from the Flutter
        // app and briefly tear down the WS connection. That 10s timer would
        // kill the engine right as the user is about to come back.
        const _hasSuppress = typeof Agent._cliHooks?.suppressShutdown === 'function';
        channel.log('agent', `${this.name}: suppressShutdown hook present=${_hasSuppress}`);
        try {
          Agent._cliHooks?.suppressShutdown?.(true);
          channel.log('agent', `${this.name}: suppressShutdown(true) invoked`);
        } catch (_e) {
          channel.log('agent', `${this.name}: suppressShutdown threw: ${_e?.message || _e}`);
        }
        let _quotaAnswer = null;
        let _quotaAttachments = [];
        // eslint-disable-next-line no-constant-condition
        while (true) {
          try {
            Agent._cliHooks?.onBusy?.(false);
            if (Agent._cliHooks?.hasPendingRequests?.()) {
              const queuedInput = Agent._cliHooks.consumePendingRequest();
              const queuedText = typeof queuedInput === 'string' ? queuedInput : (queuedInput?.text ?? '');
              if (queuedText) {
                _quotaAnswer = queuedText;
                break;
              }
            }
            const { result } = await this._executeAction(
              { intent: 'prompt_user', _runtime: true },
              { intent: 'prompt_user', _runtime: true },
              session.actionContext
            );
            if (result?.answer) {
              _quotaAnswer = result.answer;
              _quotaAttachments = Array.isArray(result.attachments) ? result.attachments.filter(a => a.path) : [];
              break;
            }
            // Empty answer — the GUI may have dismissed the prompt while the
            // user opened the subscription page. Sleep briefly and ask again.
            await new Promise(r => setTimeout(r, 500));
          } catch (_err) {
            // Channel error (disconnect, etc.) — keep retrying, never die.
            await new Promise(r => setTimeout(r, 500));
          }
        }

        // Got a real answer — re-enable the idle shutdown safety net and
        // restart the reactive loop with the user's message injected.
        try { Agent._cliHooks?.suppressShutdown?.(false); } catch { /* */ }
        this._lastUserMessage = _quotaAnswer;
        let _attNote = '';
        if (_quotaAttachments.length > 0) {
          // Markdown bullet list so the LLM (and a human reading the
          // log) can scan the paths line-by-line. Full path always
          // included — the LLM needs it to pass to media tools as
          // referenceImages / referenceVideos.
          const _bullets = _quotaAttachments.map((a) => `- ${a.path}`).join('\n');
          _attNote = `\n\n**Attached files:**\n${_bullets}`;
        }
        contextMemory.add('user', _quotaAnswer + _attNote, _quotaAnswer + _attNote, null,
          _quotaAttachments.length > 0 ? { attachments: _quotaAttachments } : {});
        this.contextMemoryState = contextMemory.serialize();
        if (!this.amnesia && sessionTracker) {
          sessionTracker.saveConversation(this.name, this.contextMemoryState);
        }
        const _quotaFreshPlaybook = playbookResolver ? await playbookResolver() : interpolatedPlaybook;
        this._nextSessionIsContinuation = true;
        return await this._executePlaybookReactive(eventName, _quotaFreshPlaybook, args, context, this.contextMemoryState, false, false, playbookResolver);
      }

      // Ctrl+C abort: stop silently. No LLM call, no recovery greeting.
      // agentBusy is already false (cleared above). Directly show the input
      // prompt and wait for the user's next message, then restart fresh.
      // NOTE: Do NOT add a "Cancelled" user message — it confuses the LLM
      // into ignoring the user's next real message.
      if (exitedOnAbort) {
        // Check if the abort was triggered by the FeedbackArbitrator (user sent
        // a correction while the agent was busy). If so, inject the feedback
        // directly into context without prompting the user again.
        const _hasFeedbackHook = Agent._cliHooks?.hasPendingFeedback;
        const hasFeedback = typeof _hasFeedbackHook === 'function'
          ? _hasFeedbackHook.call(Agent._cliHooks)
          : !!_hasFeedbackHook;
        if (hasFeedback) {
          const feedbackInput = Agent._cliHooks.consumePendingFeedback();
          const feedbackText = typeof feedbackInput === 'string' ? feedbackInput : (feedbackInput?.text ?? '');

          if (feedbackText) {
            channel.log('agent', `${this.name}: Injecting user feedback: ${feedbackText.substring(0, 100)}`);

            // Merge feedback into the active task's description using an LLM.
            // This ensures the delegate sees an updated, coherent task spec
            // (not just the raw feedback appended to context).
            try {
              const { taskManager } = await import('../state/task-manager.js');
              const allTasks = taskManager.list();
              const activeTask = allTasks.find(t => t.status === 'in_progress') || allTasks.find(t => t.status === 'pending');
              if (activeTask && this.llmProvider) {
                const mergeSystem = 'You are a task editor. Merge user feedback into an existing task specification. Return ONLY valid JSON with "subject" and "description" fields. Keep the description precise and actionable. Do not add commentary.';
                const mergeUser =
                  `Current task:\n  Subject: ${activeTask.subject}\n  Description: ${activeTask.description || '(none)'}\n\n` +
                  `User feedback (correction/refinement):\n  ${feedbackText}\n\n` +
                  `Produce an updated task that incorporates the feedback. If the feedback contradicts the original, the feedback takes priority. Return JSON: {"subject":"...","description":"..."}`;
                const mergeResult = await this.llmProvider.callUtility(mergeSystem, mergeUser, 500);
                try {
                  const cleaned = mergeResult.replace(/```(?:json)?\n?|\n?```/g, '').trim();
                  const match = cleaned.match(/\{[\s\S]*\}/);
                  if (match) {
                    const merged = JSON.parse(match[0]);
                    if (merged.subject) taskManager.update(activeTask.id, { subject: merged.subject });
                    if (merged.description) taskManager.update(activeTask.id, { description: merged.description });
                    channel.log('agent', `${this.name}: Task #${activeTask.id} updated with merged feedback`);
                  }
                } catch { /* parse failed — feedback still injected into context below */ }
              }
            } catch { /* non-fatal — task merge is best-effort */ }

            // Inject as a user correction so the LLM knows this is a mid-task correction
            contextMemory.add(
              'user',
              `User interrupted with feedback: ${feedbackText}`,
              feedbackText,
              null
            );
            this.contextMemoryState = contextMemory.serialize();
            // Track feedback as user message for compose templates
            this._lastUserMessage = feedbackText;
            Agent._cliHooks?.onBusy?.(true);
            const freshPlaybook = playbookResolver ? await playbookResolver() : interpolatedPlaybook;
            // Mark next session as a continuation (not a session resume) so it
            // doesn't inject "SESSION RESUMED" and reset the conversation.
            this._nextSessionIsContinuation = true;
            return await this._executePlaybookReactive(eventName, freshPlaybook, args, context, this.contextMemoryState, false, false, playbookResolver);
          }
        }

        // If the loop exited while a classified inbox message is still
        // undrained (classic case: cancel_task / cancel_plan aborted
        // the loop mid-batch, before the next top-of-loop drain could
        // run), drain it NOW so:
        //   1. the cancel note is written into contextMemory
        //   2. `deliverClassifiedInput` queues the user's text for
        //      the prompt_user below, so the agent doesn't wait
        //      silently with no visible ACK.
        //
        // NOTE: input the user typed BEFORE pressing Stop is already
        // gone by this point — uiBridge.abort() clears the input queues
        // AND every agent inbox at the moment Stop is pressed (the abort
        // barrier), and the inbox generation guard drops any message that
        // was still mid-classification when the barrier fired. So this
        // drain only ever sees messages typed AFTER the Stop, which the
        // user DOES want answered.
        if (this._inbox?.hasWork?.()) {
          try {
            const processed = this._inbox.drainProcessed();
            for (const entry of processed) {
              await this._applyInboxResult(entry.message, entry.result, contextMemory, session);
            }
            channel.log('inbox', `${this.name}: drained ${processed.length} pending inbox result(s) in recovery path`);
          } catch (err) {
            channel.log('inbox', `${this.name}: recovery drain error: ${err?.message || err}`);
          }
        }

        let promptResult;
        try {
          // Re-mark busy so Ctrl+C during this wait triggers cancel (not exit warning)
          Agent._cliHooks?.onBusy?.(true);

          // Check for queued new requests from the FeedbackArbitrator before prompting
          if (Agent._cliHooks?.hasPendingRequests?.()) {
            const queuedInput = Agent._cliHooks.consumePendingRequest();
            const queuedText = typeof queuedInput === 'string' ? queuedInput : (queuedInput?.text ?? '');
            if (queuedText) {
              promptResult = { answer: queuedText };
            }
          }

          if (!promptResult) {
            const { result } = await this._executeAction(
              { intent: 'prompt_user', _runtime: true },
              { intent: 'prompt_user', _runtime: true },
              session.actionContext
            );
            promptResult = result;
          }
          Agent._cliHooks?.onBusy?.(false);
        } catch (_) { Agent._cliHooks?.onBusy?.(false); return {}; }

        if (!promptResult?.answer) return {};

        // Add user's new message to context and restart the reactive loop.
        // Re-evaluate the playbook via playbookResolver so compose blocks pick up
        // any runtime state changes (e.g. tasks created since the session started).
        const { attachmentTypeFromPath: _attType } = await import('../state/attachment-registry.js');
        const _promptAtts = Array.isArray(promptResult.attachments)
          ? promptResult.attachments
              .filter(a => a.path)
              // Type from the extension so audio is recognised (the GUI sends
              // bare paths typed 'file'); an explicit non-'file' type wins.
              .map(a => ({ ...a, type: (a.type && a.type !== 'file') ? a.type : _attType(a.path) }))
          : [];
        // Audio attachments ride as NATIVE input_audio with their own 🎤 note
        // ("listen to it directly"). Listing the audio path as an "Attached
        // files:" bullet makes the model hunt for the file (read_file /
        // recall_media) instead of just listening — the reported bug. So the
        // bullet lists only NON-audio files; the audio still rides via the
        // entry's `attachments` metadata below.
        const _bulletAtts = _promptAtts.filter(a => a.type !== 'audio');
        // Track user message so compose templates can use {{userMessage}} /
        // @if (userMessage). Append a markdown bullet list of attached
        // file paths when the prompt carried attachments so the CURRENT
        // FOCUS block surfaces them. Use FULL paths (not basenames) so
        // a downstream agent can copy the list verbatim into a
        // referenceImages / referenceVideos call without further
        // resolution.
        {
          let _msg = promptResult.answer;
          if (_bulletAtts.length > 0) {
            const _bullets = _bulletAtts.map(a => `- ${a.path}`).join('\n');
            _msg = `${_msg}\n\n**Attached files:**\n${_bullets}`;
          }
          this._lastUserMessage = _msg;
        }
        // Same bullet-list format goes into the contextMemory user
        // entry. Attachments are also kept on the entry's metadata so
        // the multimodal pipeline can resolve the bytes for vision/audio.
        const _attNote = _bulletAtts.length > 0
          ? `\n\n**Attached files:**\n${_bulletAtts.map(a => `- ${a.path}`).join('\n')}`
          : '';
        contextMemory.add('user', promptResult.answer + _attNote, promptResult.answer + _attNote, null,
          _promptAtts.length > 0 ? { attachments: _promptAtts } : {});
        this.contextMemoryState = contextMemory.serialize();
        // Persist immediately so the user entry survives even if process.exit() is
        // called (e.g. two quick Ctrl+C presses) before the next save at line 973.
        // This ensures hasHistory() returns true on resume, triggering the pending
        // tasks check before any LLM calls are made.
        if (!this.amnesia && sessionTracker) {
          sessionTracker.saveConversation(this.name, this.contextMemoryState);
        }
        const freshPlaybook = playbookResolver ? await playbookResolver() : interpolatedPlaybook;
        this._nextSessionIsContinuation = true;
        return await this._executePlaybookReactive(eventName, freshPlaybook, args, context, this.contextMemoryState, false, false, playbookResolver);
      }

      // If already in recovery, do NOT recurse again — print error and stop.
      if (_isRecovery) {
        if (lastError) {
          channel.print(`\x1b[31m⚠ ${lastError.message}\x1b[0m`);
        }
        return {};
      }

      // Loop exited on consecutive errors: show the error before recovering
      if (exitedOnErrors && lastError) {
        channel.print(`\x1b[31m⚠ ${lastError.message}\x1b[0m`);
      }

      if (!this.amnesia) {
        this.contextMemoryState = contextMemory.serialize();
      }
      contextMemory.add(
        'user',
        'The previous task encountered an error. Wait for the user — use prompt_user now.',
        'Error recovery.',
        null
      );
      this.contextMemoryState = contextMemory.serialize();
      this._nextSessionIsContinuation = true;
      return await this._executePlaybookReactive(eventName, interpolatedPlaybook, args, context, this.contextMemoryState, false, true, playbookResolver);
    }

    // Return final result
    if (session.finalResult) return session.finalResult;

    // If a delegate agent exits without a return action (exhausted pivots / too many errors),
    // it MUST inform the user and return a failure result so the calling agent knows what happened.
    if (isDelegate) {
      const exitedOnErrors = session.consecutiveErrors >= session.maxConsecutiveErrors
        || (session._pivotCount || 0) > 3;

      if (exitedOnErrors && !exitedOnAbort) {
        // Find the most informative error in recent history
        const recentError = [...session.actionHistory].reverse().find(e => e.error || (e.result?.success === false));
        const errorMsg = recentError?.error?.message
          || recentError?.result?.error
          || `Reached retry limit after ${session.iteration} attempts without completing the task`;

        channel.print(`\x1b[31m⚠ [${this.name}] Could not complete task: ${errorMsg}\x1b[0m`);
        channel.print(`\x1b[33mThe agent was unable to recover. Please review the problem and provide guidance or try a different approach.\x1b[0m`);

        return { success: false, error: `[${this.name}] ${errorMsg}`, agentName: this.name };
      }
    }

    // Fallback: return last action result if loop exhausted
    const lastEntry = session.actionHistory[session.actionHistory.length - 1];
    return lastEntry?.result || {};
  }

  /** Scan textual fields of `args` for `@handle` mentions, resolve
   *  each against the MediaLibrary, and weave the result into args so
   *  the agent never has to look up paths manually.
   *
   *  Side effects (all idempotent — re-running on already-resolved args
   *  is a no-op via the `## RESOLVED @MENTIONS` marker check):
   *   • Appends a `## RESOLVED @MENTIONS` block to `args.description`
   *     (or creates one when there's no description yet) listing each
   *     handle → absolute path on disk + media type.
   *   • Stamps `args._resolvedMentions = { sara: { path, mediaType }, … }`
   *     so callers / playbooks can read the mapping structurally.
   *   • For IMAGE mentions, queues the image bytes onto
   *     `this._pendingImagesToPropagate` so the agent's next LLM call
   *     gets them as multimodal blocks. Videos / audios are NOT
   *     inlined (too heavy); the agent reads them with `read_file`
   *     when it actually needs the bytes.
   *
   *  No-ops when:
   *   • args has no `@handle` tokens in any scanned text field.
   *   • MediaLibrary is unavailable (lazy import fails).
   *   • Every found handle resolves to nothing (we don't pollute the
   *     description with an empty block).
   *  @private */
  async _autoResolveMentionsInArgs(args) {
    if (!args || typeof args !== 'object') return;
    // Collect every plain-string field we want to scan. Recursively
    // walk the `task` sub-object too because that's the shape
    // delegates often receive.
    const fields = [];
    const _collect = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      for (const key of ['description', 'subject', 'instruction', 'intent', 'title', 'userRequest', 'request', 'goal', 'prompt']) {
        const v = obj[key];
        if (typeof v === 'string' && v.includes('@')) fields.push(v);
      }
      if (obj.task && typeof obj.task === 'object') _collect(obj.task);
    };
    _collect(args);
    if (fields.length === 0) return;

    // Pull unique @handle tokens. Same regex used by the input bar /
    // generate_* tools so the user's autocomplete and the agent's
    // backstop see the same set.
    const RE = /(^|\s)@([A-Za-z0-9_\-]+)/g;
    const handles = [];
    const seen = new Set();
    for (const text of fields) {
      for (const m of text.matchAll(RE)) {
        const h = (m[2] || '').toLowerCase();
        if (!h || seen.has(h)) continue;
        seen.add(h);
        handles.push(m[2]);
      }
    }
    if (handles.length === 0) return;

    // Already-resolved guard: if the description already carries the
    // resolution block, the prior handle() pass did the work — skip
    // re-injecting (would duplicate the block on retries / pivots).
    if (typeof args.description === 'string' && args.description.includes('## RESOLVED @MENTIONS')) {
      return;
    }

    // Lazy-load the MediaLibrary so this helper stays a no-op in
    // contexts where the gallery isn't wired (unit tests, headless CI).
    let lib;
    try {
      const mod = await import('../state/media-library.js');
      lib = mod.MediaLibrary.global();
    } catch { return; }
    if (!lib) return;

    const resolved = {};
    const imageRecords = []; // for multimodal injection
    for (const raw of handles) {
      try {
        const rows = await lib.findByMention(raw);
        if (!rows || rows.length === 0) continue;
        const top = rows[0]; // newest-first per findByMention's sort
        const filePath = top?.filePath;
        if (!filePath) continue;
        if (!fs.existsSync(filePath)) continue;
        const mediaType = top?.mediaType || 'file';
        resolved[raw] = { path: filePath, mediaType };
        if (mediaType === 'image') {
          imageRecords.push({ path: filePath, mediaType });
        }
      } catch { /* per-handle failure is non-fatal */ }
    }
    if (Object.keys(resolved).length === 0) return;

    // 1. Stamp the structured mapping so callers can read it.
    args._resolvedMentions = { ...(args._resolvedMentions || {}), ...resolved };

    // 2. Append a textual block to `description`. The bullet format
    //    matches the `## ATTACHED MEDIA` block used elsewhere — same
    //    visual language so the LLM doesn't have to learn two shapes.
    const bullets = Object.entries(resolved)
      .map(([h, info]) => `- @${h} → ${info.path} (${info.mediaType})`)
      .join('\n');
    const block = `\n\n## RESOLVED @MENTIONS (auto-attached by Koi — do NOT recall_memory for these, the paths are below)\n${bullets}`;
    if (typeof args.description === 'string') {
      args.description = args.description + block;
    } else {
      args.description = block.trimStart();
    }

    // 3. Multimodal queue for IMAGE handles. Mirrors the
    //    `_pendingImagesToPropagate` shape the delegate-handoff path
    //    populates (data: base64, mimeType, _debugPath, role).
    if (imageRecords.length > 0) {
      const sharp = (await import('sharp')).default;
      const records = [];
      for (const rec of imageRecords) {
        try {
          const buf = fs.readFileSync(rec.path);
          // Optimise > 200 KB the same way llm-provider does so we
          // don't push raw multi-MB PNGs into the next LLM context.
          let optimized = buf;
          let mime = 'image/png';
          if (buf.length > 200_000) {
            try {
              optimized = await sharp(buf)
                .resize(1568, 1568, { fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 80 })
                .toBuffer();
              mime = 'image/jpeg';
            } catch { /* keep original */ }
          }
          records.push({
            data: optimized.toString('base64'),
            mimeType: mime,
            _debugPath: rec.path,
            role: 'mention_resolution',
          });
        } catch { /* unreadable file — skip */ }
      }
      if (records.length > 0) {
        const prev = Array.isArray(this._pendingImagesToPropagate)
          ? this._pendingImagesToPropagate : [];
        this._pendingImagesToPropagate = [...prev, ...records];
      }
    }

    channel.log(
      'agent',
      `${this.name}: auto-resolved ${Object.keys(resolved).length} @mention(s) → ${
        Object.entries(resolved).map(([h, i]) => `@${h}(${i.mediaType})`).join(', ')
      }`,
    );
  }

  /**
   * Normalize a delegate action: everything that isn't actionType, intent or id
   * gets collected into "data".
   * E.g. { actionType, intent, name, age } → { actionType, intent, data: { name, age } }
   * @private
   */
  async _normalizeActionData(action) {
    if (!action || action.actionType !== 'delegate') return;

    // If the LLM sent a "task" field, resolve it:
    //   - task: { id: "5" } → resolve to the LIVE task object from task manager (by reference)
    //   - task: { subject: "...", description: "..." } → pass as data (new task, auto-created by handle())
    // Task references are live: mutations (status, description, etc.) are visible everywhere.
    if (action.task && !action.data) {
      let taskData = action.task;
      // Resolve task reference by id — returns the live object, not a copy
      if (taskData.id && !taskData.description) {
        try {
          const { taskManager: _tm } = await import('../state/task-manager.js');
          const resolved = _tm.get(String(taskData.id));
          if (resolved) {
            taskData = resolved; // live reference — NOT a copy
            if (process.env.KOI_DEBUG_LLM) {
              console.error(`[Agent:${this.name}] 🔧 Resolved task reference #${resolved.id}: "${resolved.subject}"`);
            }
          }
        } catch { /* non-fatal — pass through as-is */ }
      }
      action.data = taskData;
      delete action.task;
    }

    if (action.data) return;

    const reserved = new Set(['actionType', 'intent']);
    const data = {};
    for (const [k, v] of Object.entries(action)) {
      if (!reserved.has(k)) {
        data[k] = v;
        if (k !== 'id') delete action[k];
      }
    }

    if (Object.keys(data).length > 0) {
      action.data = data;
      if (process.env.KOI_DEBUG_LLM) {
        console.error(`[Agent:${this.name}] 🔧 Normalized stray fields into data: ${Object.keys(data).join(', ')}`);
      }
    }
  }

  /**
   * Generate a descriptive thinking hint based on the last completed action.
   * @private
   */
  _describeNextStep(lastAction, result) {
    const intent = lastAction.intent || lastAction.type || '';

    // Ask the action itself — each action defines its own thinkingHint
    const actionDef = actionRegistry.get(intent);
    if (actionDef?.thinkingHint) {
      const hint = actionDef.thinkingHint;
      return typeof hint === 'function' ? hint(lastAction) : hint;
    }

    if (lastAction.actionType === 'delegate') {
      const agentKey = intent.split('::')[0];
      const agentName = agentKey.charAt(0).toUpperCase() + agentKey.slice(1);
      return `Processing response from ${agentName}`;
    }
    return 'Thinking';
  }

  /**
   * Commit pending session file changes with an LLM-generated summary.
   * Called after all actions from a prompt have been executed.
   * @private
   */

  // ─── Slash Commands ─────────────────────────────────────────────────

  /**
   * Handle a slash command typed by the user in prompt_user.
   * Commands are auto-loaded from the path in KOI_CLI_COMMAND_REGISTRY_PATH env var
   * (set by the CLI tool, e.g. koi-cli, before spawning the runtime process).
   * @returns {{ handled: boolean, action?, result? }}
   */
  async _handleSlashCommand(input, originalAction, session) {
    const trimmed = input.trim();
    const [cmd, ...args] = trimmed.substring(1).split(/\s+/);

    try {
      const registryPath = process.env.KOI_CLI_COMMAND_REGISTRY_PATH;
      if (!registryPath) {
        channel.log('warn', `Slash command /${cmd}: KOI_CLI_COMMAND_REGISTRY_PATH not set`);
        return { handled: false };
      }
      const { getCommand, getCommands } = await import(registryPath);
      const command = await getCommand(cmd);

      if (!command) {
        // No command or unknown command — show interactive menu of available commands
        channel.clearProgress();
        const cliSelect = (await import('../io/channel.js')).channel.select;
        const cmds = await getCommands();
        const options = [...cmds.values()]
          .map(c => ({ title: `/${c.name}`, value: c.name, description: c.description }));

        const promptText = originalAction.question || originalAction.prompt || '';
        const selected = await cliSelect('Commands:', options, 0, { filterable: true, inlinePrefix: promptText, initialFilter: '/' });
        if (!selected) {
          return { handled: true };
        }

        // Execute the selected command
        return this._handleSlashCommand(`/${selected}`, originalAction, session);
      }

      channel.progress('\x1b[2mplease wait...\x1b[0m');
      // Slash commands always run against the root (System) agent, not the delegate
      const targetAgent = Agent._rootAgent || this;
      const result = await command.execute(targetAgent, args);
      channel.clearProgress();
      // Add executed slash command to input history (navigable with up/down arrows)
      const addToHistory = (await import('../io/channel.js')).channel.addToHistory;
      addToHistory(`/${cmd}${args.length > 0 ? ' ' + args.join(' ') : ''}`);
      return { handled: true, result };
    } catch (err) {
      channel.clearProgress();
      channel.log('error', `Slash command /${cmd} failed: ${err.message}\n${err.stack}`);
      // Show the error to the user so they know what happened
      channel.print(`\x1b[31m/${cmd} failed:\x1b[0m ${err.message}`);
      // Return handled: true so the input doesn't get sent to the LLM
      return { handled: true };
    }
  }

  /**
   * Print a single dim summary line with token usage and memory tier breakdown.
   * Called once before prompt_user or return — then resets the accumulator.
   */
  _printTokenSummary(session, contextMemory, { reset = false } = {}) {
    const fmt = (n) => n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
    const est = (text) => text ? Math.ceil(text.length / 4) : 0;

    // Update tokens slot with ↑↓ (input + output tokens from last response)
    // Only update if there's actual data so last known value persists.
    // Only show ↑ when input > 0 — some streaming APIs don't report input tokens.
    const last = session.lastUsage || { input: 0, output: 0 };
    if (last.output > 0 || last.input > 0) {
      const _parts = [];
      if (last.input > 0) _parts.push(`↑${fmt(last.input)}`);
      if (last.output > 0) _parts.push(`↓${fmt(last.output)}`);
      channel.setInfo('tokens', _parts.join(' '));
    }

    // Update context slot with memory breakdown
    let sysTk = est(contextMemory.systemPrompt), longTk = 0, midTk = 0, shortTk = 0;
    for (const e of contextMemory.entries) {
      if (e.tier === 'long-term') longTk += est(e.permanent);
      else if (e.tier === 'medium-term') midTk += est(e.shortTerm);
      else if (e.tier === 'short-term') shortTk += est(e.immediate);
    }
    const totalCtx = sysTk + longTk + midTk + shortTk;
    if (totalCtx > 0 && process.env.KOI_SHOW_TOKEN_STATS === '1') {
      const latentTk = (contextMemory._latentCount || 0) * 300;
      const latentLabel = `${fmt(latentTk)} latent`;
      channel.setInfo('context', `\u{1F9E0} ${fmt(sysTk)} sys / ${fmt(longTk)} long / ${fmt(midTk)} mid / ${fmt(shortTk)} short / ${latentLabel}`);
    }

    if (reset) {
      const accum = session.tokenAccum;
      if (accum) session.tokenAccum = { input: 0, output: 0, thinking: 0, calls: 0 };
    }
  }

  async _commitSessionChanges(promptContext) {
    if (!sessionTracker || !sessionTracker.hasPendingChanges()) return;

    try {
      const files = [...sessionTracker.pendingFiles];

      // Use the user's original request as commit message for better history readability.
      // Falls back to LLM-generated diff summary, then to plain file list.
      let summary = '';
      const userRequest = this._lastUserMessage || sessionTracker?._lastUserRequest;
      if (userRequest) {
        // Truncate long user messages to a reasonable commit message length
        const msg = userRequest.trim().split('\n')[0]; // first line only
        summary = msg.length > 120 ? msg.substring(0, 117) + '...' : msg;
      }

      if (!summary) {
        summary = `Changed: ${files.join(', ')}`;

        // Get the actual diff of staged changes to feed the summary LLM
        let diffText = '';
        try {
          diffText = sessionTracker._git('diff --cached');
        } catch { /* fallback to no diff */ }

        // Generate natural language summary via LLM (fast, non-critical)
        if (this.llmProvider && diffText) {
          try {
            summary = await this.llmProvider.callUtility(
              'Summarize the code diff in one short sentence (max 80 chars). Be specific about WHAT changed, not the files. No markdown, no quotes. Examples: "Added execute command as alias for run", "Removed unused import and helper function"',
              diffText.substring(0, 2000),
              100
            );
          } catch {
            // Fallback to file list if LLM fails
          }
        }
      }

      const commitResult = sessionTracker.commitChanges(summary);
      // Note: legacy commit-embedding pipeline removed — RMH retrieval
      // via the Context Compiler covers cross-session recall now, and
      // the conversations index covers session-summary recall.
      void commitResult;
      sessionTracker.lastCommitSummary = summary;
      return summary;
    } catch {
      // Non-fatal
    }
  }

  /**
   * Start background semantic indexing (fire-and-forget).
   * Uses BackgroundTaskManager + SemanticIndex + SQLite.
   * @private
   */
  async _startBackgroundIndexing() {
    try {
      if (!this.llmProvider) {
        this.llmProvider = new LLMProvider(this.llm);
      }
      const projectDir = process.env.KOI_PROJECT_ROOT || process.cwd();
      const { backgroundTaskManager } = await import('../api/background-task-manager.js');
      backgroundTaskManager.startSemanticIndexing(projectDir, this.llmProvider);
    } catch (err) {
      channel.log('background', `Indexing start failed: ${err.message}`);
    }
  }

  /**
   * Pre-flight permission check for a parallel action group.
   * Asks the user ONCE per unique directory before launching concurrent actions,
   * so they don't each pop their own permission dialog.
   * Grants permission even for "yes" (not just "always") so all parallel actions
   * in the group inherit the approval without re-asking.
   * @private
   */
  async _preflightParallelPermissions(group) {
    const { getFilePermissions } = await import('../code/file-permissions.js');
    const cliSelect = (await import('../io/channel.js')).channel.select;
    const _pathMod = await import('path');
    const path = _pathMod.default ?? _pathMod;
    const _fsMod = await import('fs');
    const fs = _fsMod.default ?? _fsMod;

    // Determine what path and permission level each action needs
    const getPermissionTarget = (action) => {
      const intent = action.intent || action.type || '';
      // Path may be on action directly or nested in data
      const rawPath = action.path ?? action.data?.path;
      switch (intent) {
        case 'grep':
        case 'search':
        case 'read_file':
        case 'semantic_code_search':
          return { targetPath: rawPath || process.cwd(), level: 'read' };
        case 'edit_file':
        case 'write_file':
          // Writes are NEVER preflighted at directory level: the user must see
          // the diff per file before granting. Each write_file/edit_file action
          // handles its own per-file permission dialog with diff preview.
          return null;
        default:
          return null; // no file permission needed
      }
    };

    const permissions = getFilePermissions(this);

    // Build deduplicated set of (resolvedDir, level) pairs that lack permission
    const toCheck = new Map(); // key: `${dir}:${level}` → { dir, level }

    for (const action of group) {
      const target = getPermissionTarget(action);
      if (!target) continue;

      const resolved = path.resolve(target.targetPath);
      let dir;
      try {
        const stat = fs.statSync(resolved);
        dir = stat.isFile() ? path.dirname(resolved) : resolved;
      } catch {
        // Path doesn't exist yet (write target) — use dirname
        dir = fs.existsSync(path.dirname(resolved)) ? path.dirname(resolved) : process.cwd();
      }

      if (!permissions.isAllowed(dir, target.level)) {
        const key = `${dir}:${target.level}`;
        if (!toCheck.has(key)) {
          toCheck.set(key, { dir, level: target.level });
        }
      }
    }

    if (toCheck.size === 0) return; // everything already permitted

    // Auto-approve read access within the project root — the agent is expected to
    // read project files without asking. This eliminates the most common preflight delay.
    const projectRoot = process.env.KOI_PROJECT_ROOT || process.cwd();
    for (const [key, { dir, level }] of toCheck.entries()) {
      if (level === 'read' && (dir === projectRoot || dir.startsWith(projectRoot + path.sep))) {
        permissions.allow(dir, 'read');
        channel.log('permissions', `Auto-granted read for project dir: ${dir}`);
        toCheck.delete(key);
      }
    }
    if (toCheck.size === 0) return;

    // Ask once per unique (dir, level) — sequentially to avoid concurrent prompts.
    // Permission dialogs go through select() only (interactive zone), never to Static log.
    for (const { dir, level } of toCheck.values()) {
      channel.clearProgress();
      const op = level === 'write' ? 'write to' : 'read from';
      const _t = (k, fb) => globalThis.__koiStrings?.[k] || fb;
      const _header = `${this.name} ${level === 'write' ? _t('wantsToWrite', 'wants to write') : _t('wantsToRead', 'wants to read')}`.replace(':', '');
      const _dirBase = path.basename(dir);
      const value = await cliSelect('', [
        { title: _t('permYes', 'Yes'),  value: 'yes' },
        { title: `${_t('permAlwaysAllow', 'Always allow')} (${_dirBase}/)`, value: 'always' },
        { title: _t('permNo', 'No'),   value: 'no' }
      ], 0, { meta: {
        type: 'bash',
        header: _header,
        command: dir,
        // Tag the category so the GUI renders the correct headline
        // ("Allow Braxil to read/write files in your project?") with
        // the proper icon. Without this, the card falls back to the
        // generic "Allow Braxil to run a command on your computer?"
        // and shows the bare directory path as if it were a shell exec.
        permissionCategory: level === 'write' ? 'WRITE' : 'READ',
      } });

      if (value === 'yes' || value === 'always') {
        permissions.allow(dir, level);
        channel.log('permissions', `Pre-granted ${level} for parallel group: ${dir}`);
      }
    }
  }

  /**
   * Execute a single action (common code for both streaming and batch execution)
   * @private
   * @returns {Object} { result, shouldExitLoop }
   */
  async _executeAction(action, resolvedAction, context) {
    const actionRegistry = (await import('./action-registry.js')).actionRegistry;
    let result;
    let shouldExitLoop = false;

    // Check if this is a delegation action
    if (action.actionType === 'delegate') {
      // Delegation: route to appropriate team member
      if (process.env.KOI_DEBUG_LLM) {
        console.error(`[Agent:${this.name}] 🔀 Delegating action: ${action.intent}`);
      }

      // ── PLAN-IN-FLIGHT GUARD ──────────────────────────────────────────
      // Workflows already instantiate their full task plan (see
      // `run_workflow`) and the System is told (in
      // `has-pending-tasks.md`) to execute the existing tasks rather
      // than re-plan. If the LLM ignores that and tries to delegate to
      // the Planner anyway — or any other agent re-enters the planner
      // mid-execution — short-circuit here. Re-planning at this point
      // produces a duplicate/competing task list that collides with the
      // live one (the "25 tangled tasks" failure mode). We synthesise a
      // success result; the post-delegate code at the call site re-fires
      // `planner.result { success: true }`, transitioning the System
      // back to `running_plan` to keep working through what's already
      // queued.
      const _intentAgentLower = (action.intent || '').split('::')[0].toLowerCase();
      if (_intentAgentLower === 'planner') {
        let _existingCount = 0;
        const _activeWorkflow = this.state?.activeWorkflow ?? null;
        try {
          const { taskManager: _tmGuard } = await import('../state/task-manager.js');
          _existingCount = _tmGuard.list().filter(
            t => t.status === 'pending' || t.status === 'in_progress'
          ).length;
        } catch { /* non-fatal */ }
        if (_activeWorkflow || _existingCount > 0) {
          channel.log(
            'agent',
            `${this.name}: Plan already in flight — short-circuiting delegate to '${action.intent}' (activeWorkflow=${_activeWorkflow || 'none'}, pendingTasks=${_existingCount}). Re-planning is blocked while a plan is running.`
          );
          return {
            result: {
              success: true,
              alreadyPlanned: true,
              activeWorkflow: _activeWorkflow,
              taskCount: _existingCount,
              summary:
                'Plan already in progress — execute existing tasks instead of re-planning.',
            },
            shouldExitLoop: false,
          };
        }
      }

      // Auto-mark the associated task as in_progress before delegating,
      // and completed/failed after — so the UI always reflects the real state
      // regardless of whether the LLM remembered to call task_update.
      let _taskId = action.data?.id ?? action.data?.taskId ?? action.task?.id ?? resolvedAction.data?.id ?? resolvedAction.data?.taskId;
      // Fallback: if taskId was omitted, find the task by matching subject.
      // This covers cases where the LLM forgot to include taskId in the delegate data.
      if (!_taskId) {
        const _subject = action.data?.subject ?? resolvedAction.data?.subject;
        if (_subject) {
          try {
            const { taskManager: _tmFb } = await import('../state/task-manager.js');
            const _norm = s => (s || '').toLowerCase().trim().replace(/\s+/g, ' ');
            const _ns = _norm(_subject);
            const _open = _tmFb.list().filter(t => t.status === 'pending' || t.status === 'in_progress');
            // Prefer an EXACT normalized subject match. Only accept a substring
            // match when it is UNAMBIGUOUS (exactly one candidate): with several
            // similar subjects (e.g. "Generate photoshoot - Studio Elegance / -
            // Urban Lifestyle / - Sleek Tech Grid") the old loose `.find()`
            // substring match would claim the WRONG task — checking off a
            // sibling, or letting two parallel delegates both grab the first
            // match. When ambiguous, do NOT guess; leave taskId unresolved.
            let _match = _open.find(t => _norm(t.subject) === _ns);
            if (!_match) {
              const _subMatches = _open.filter(t =>
                _ns.includes(_norm(t.subject)) || _norm(t.subject).includes(_ns));
              if (_subMatches.length === 1) {
                _match = _subMatches[0];
              } else if (_subMatches.length > 1) {
                channel.log('agent', `${this.name}: subject "${_subject}" ambiguously matches ${_subMatches.length} open tasks — not auto-resolving taskId (the delegate should pass an explicit taskId).`);
              }
            }
            if (_match) _taskId = _match.id;
          } catch { /* non-fatal */ }
        }
      }
      // Derive owner from the delegate intent ("ApiDeveloper::handle" → "ApiDeveloper").
      // This is set on the task before the sub-agent starts so my_task() always finds it.
      const _intentAgentKey = (action.intent || '').split('::')[0];
      const _intentAgentName = _intentAgentKey
        ? _intentAgentKey.charAt(0).toUpperCase() + _intentAgentKey.slice(1)
        : null;
      if (_taskId) {
        try {
          const { taskManager } = await import('../state/task-manager.js');
          const _task = taskManager.get(String(_taskId));
          if (_task && _task.status === 'pending') {
            taskManager.update(String(_taskId), {
              status: 'in_progress',
              ...(_intentAgentName && { owner: _intentAgentName }),
            });
          } else if (_task && _intentAgentName && !_task.owner) {
            // Already in_progress but owner was never set — fix it now
            taskManager.update(String(_taskId), { owner: _intentAgentName });
          }

          // ── PRIOR STEPS + WORKFLOW WORKSPACE INJECTION ────────────────
          // When this task is part of a workflow run (`workflowRunId` set),
          // prepend two blocks to the delegate's `data.description`:
          //   • PRIOR STEPS — sibling tasks already completed in this run,
          //     each with its truncated `result` so the delegate inherits
          //     the work the previous steps did (no need to re-fetch the
          //     same URL, re-run the same shell, etc.).
          //   • WORKFLOW_WORKSPACE — absolute path to a per-run directory
          //     where the delegate should save heavy artifacts (downloads,
          //     HTML dumps, intermediate files) and reference them by path
          //     so later steps read them instead of duplicating work.
          // Reason this lives at the delegate site (not in run_workflow):
          // the snapshot must be FRESH at the moment of delegation —
          // siblings completed *after* run_workflow rendered the plan
          // need to appear in the next task's spec.
          if (_task?.workflowRunId) {
            const _runId = _task.workflowRunId;
            const _path = (await import('path')).default;
            const _workspace = _path.join(
              process.env.KOI_PROJECT_ROOT || process.cwd(),
              '.koi', 'workflows', _runId,
            );
            const _siblings = taskManager.list()
              .filter(t =>
                t.workflowRunId === _runId &&
                t.status === 'completed' &&
                String(t.id) !== String(_taskId)
              )
              .sort((a, b) => Number(a.id) - Number(b.id));
            const _sections = [];
            if (_siblings.length > 0) {
              _sections.push('## PRIOR STEPS (already completed in this workflow run)');
              for (const _s of _siblings) {
                const _preview = typeof _s.result === 'string' && _s.result
                  ? (_s.result.length > 1500 ? `${_s.result.slice(0, 1500)}\n…[truncated]` : _s.result)
                  : '(no output recorded)';
                _sections.push(`### Step #${_s.id} — ${_s.subject}\n${_preview}`);
              }
              _sections.push(
                'Use these outputs to skip work already done. If a prior step saved an ' +
                'artifact under the workflow workspace (see RUNTIME CONTEXT row), read it ' +
                'from disk instead of re-fetching.',
              );
            }
            // Workflow workspace path is surfaced via RUNTIME CONTEXT
            // (see system-prompt-builder's "Workflow workspace" row) — no
            // need to repeat it inline in the task description. _prelude
            // may be empty when there are no prior siblings; in that case
            // we leave the original description untouched below.
            const _prelude = _sections.join('\n\n');
            if (!resolvedAction.data) resolvedAction.data = {};
            const _origDesc = resolvedAction.data.description
              ?? resolvedAction.data.task
              ?? resolvedAction.data.instruction
              ?? '';
            resolvedAction.data.description = _prelude
              ? `${_prelude}\n\n---\n\n${_origDesc}`
              : _origDesc;
            resolvedAction.data.workflowRunId = _runId;
            resolvedAction.data.workflowWorkspace = _workspace;
          }
        } catch { /* non-fatal */ }
      }

      // ── QUEUE TRANSFER ────────────────────────────────────────────────
      // Delegation = ownership transfer in the queue model: the work item
      // leaves the caller's queue and appears in the delegate's queue
      // already in_progress (the delegate is about to run it). This is
      // what keeps System's queue clean after routing — it never "started"
      // the item, so System never activated skills for it. The delegate,
      // when its `isDelegate` branch runs, finds the item in its own queue
      // and uses its subject/description to drive workflow match + skill
      // activation.
      //
      // Match priority:
      //   1. Explicit `queueItemId` on the action — unambiguous.
      //   2. Subject match (normalised, fuzzy) against caller's pending
      //      items — covers the common case where the LLM doesn't wire
      //      the id but uses the same subject that was queued.
      //   3. No match → skip silently. Not every delegation maps to a
      //      queue item (sub-agents creating sub-tasks, workflow-expanded
      //      tasks, etc.). In those cases the delegate still receives
      //      subject/description via args and runs normally.
      if (_intentAgentName) {
        try {
          const { WorkQueue } = await import('../state/work-queue.js');
          const callerQueue = this._workQueue;
          if (callerQueue) {
            let _qItem = null;
            const _explicitQid = action.queueItemId
              ?? resolvedAction.data?.queueItemId
              ?? action.data?.queueItemId;
            if (_explicitQid) {
              _qItem = callerQueue.get(String(_explicitQid));
            } else {
              const _sub = action.data?.subject ?? resolvedAction.data?.subject;
              if (_sub) {
                const _norm = s => (s || '').toLowerCase().trim().replace(/\s+/g, ' ');
                const _ns = _norm(_sub);
                const _list = callerQueue.list({ status: 'pending' });
                _qItem = _list.find(i =>
                  _norm(i.subject) === _ns
                  || _ns.includes(_norm(i.subject))
                  || _norm(i.subject).includes(_ns)
                );
              }
            }
            if (_qItem && _qItem.status !== 'deleted' && _qItem.status !== 'completed') {
              // Mark caller's item as `deleted` with a feedback trail —
              // semantically: it left the caller's active queue, but the
              // audit trail survives. Using `completed` would falsely
              // imply the caller did the work; introducing a new status
              // would leak through every status check. `deleted` with a
              // feedback note is the pragmatic compromise.
              callerQueue.update(_qItem.id, {
                status: 'deleted',
                feedback: `Transferred to ${_intentAgentName}`,
              });
              // Drop into the delegate's queue in_progress. The delegate
              // isn't instantiated yet here — we write to disk via a
              // fresh WorkQueue(delegateName). The delegate's Agent
              // instance lazy-inits `_workQueue` on next queue_* action
              // and reads the same file, so it'll see this item.
              const delegateQueue = new WorkQueue(_intentAgentName);
              const _newItem = delegateQueue.add({
                subject: _qItem.subject,
                description: _qItem.description || '',
                owner: _intentAgentName,
              });
              delegateQueue.update(_newItem.id, { status: 'in_progress' });
              channel.log(
                'queue',
                `${this.name}: Transferred queue item #${_qItem.id} "${_qItem.subject}" → ${_intentAgentName} (#${_newItem.id})`,
              );
            }
          }
        } catch (err) {
          channel.log('queue', `${this.name}: Queue transfer failed: ${err.message}`);
        }
      }

      try {
        result = await this.resolveAction(resolvedAction, context);
      } catch (err) {
        // Delegate threw — revert task to pending so System can see it and retry/ask user.
        // (Distinguish from a deliberate { success: false } return, which stays in_progress.)
        if (_taskId) {
          try {
            const { taskManager: _tm } = await import('../state/task-manager.js');
            const _t = _tm.get(String(_taskId));
            if (_t && _t.status === 'in_progress') {
              _tm.update(String(_taskId), { status: 'pending' });
            }
          } catch { /* non-fatal */ }
        }
        throw err;
      }

      // ── Post-delegate clip-assignment guard ──────────────────────────
      // When the delegate's task description targets a specific
      // timeline clip (format: "id: tl-..., clipId: clip-...") AND the
      // delegate returned success, verify the clip is actually no
      // longer a placeholder. The Worker is supposed to call
      // `assign_generated_media_to_clip` after a successful
      // `generate_image` / `generate_video` / etc.; without it the
      // file lands on disk but the timeline never gets the swap, and
      // the user sees the stripey placeholder forever despite the
      // agent saying "lo he asignado".
      //
      // We DON'T call assign_to_clip ourselves here — that hides the
      // bug. We just downgrade the success result to failure with a
      // clear message so the System layer surfaces the real state and
      // can either retry or report honestly.
      if (result && result.success !== false) {
        try {
          const _desc = resolvedAction?.data?.description || '';
          const _timelineMatch = _desc.match(/(?:timelineId|id)\s*[:=]\s*['"`]?(tl-[a-zA-Z0-9-]+)['"`]?/);
          const _clipMatch = _desc.match(/clipId\s*[:=]\s*['"`]?(clip-[a-zA-Z0-9]+)['"`]?/);
          if (_timelineMatch && _clipMatch) {
            const _tlId = _timelineMatch[1];
            const _clipId = _clipMatch[1];
            const { _findClipIndexById, _readTimeline } = await import('../state/timelines.js').catch(() => ({}));
            // No exported helper for read-only access — go through fs.
            const fs = (await import('fs')).default;
            const path = (await import('path')).default;
            const { docDir } = await import('../state/doc-root.js');
            const _tlPath = path.join(docDir('timelines'), `${_tlId}.json`);
            if (fs.existsSync(_tlPath)) {
              const { readDocJson } = await import('../state/project-paths.js');
              const _tl = readDocJson(_tlPath);
              const _clip = (_tl.clips || []).find((c) => c.id === _clipId);
              if (_clip && typeof _clip.path === 'string' && _clip.path.startsWith('placeholder-')) {
                channel.log(
                  'agent',
                  `Post-delegate guard: ${this.name} delegate claimed success on ${_clipId} ` +
                  `but the clip is still '${_clip.path}'. assign_generated_media_to_clip was NOT called. ` +
                  `Downgrading to failure so System surfaces the real state.`,
                );
                result = {
                  ...result,
                  success: false,
                  error:
                    `Delegate claimed completion for clip ${_clipId} but the clip is still at ` +
                    `'${_clip.path}' (placeholder unchanged). The delegate either skipped ` +
                    `\`assign_generated_media_to_clip\` or it failed silently. ` +
                    `Re-issue the assignment with the generated mediaPath.`,
                  guard: 'placeholder-unchanged',
                };
              }
            }
          }
        } catch (guardErr) {
          // Guard is best-effort; never fail the actual call because
          // the check itself threw. Just log so we can debug if it
          // misbehaves.
          channel.log('agent', `Post-delegate clip guard threw (non-fatal): ${guardErr?.message || guardErr}`);
        }
      }

      if (_taskId) {
        try {
          const { taskManager } = await import('../state/task-manager.js');
          const _task = taskManager.get(String(_taskId));
          if (_task && _task.status === 'in_progress') {
            const _failed = result && result.success === false;
            if (!_failed) {
              // Persist the delegate's return value BEFORE marking
              // completed: the next task in the workflow run will read
              // it as PRIOR STEPS during its own delegation, and
              // task-manager's auto-deactivate hook fires on completion.
              try { taskManager.setResult(String(_taskId), result); } catch { /* non-fatal */ }
              taskManager.update(String(_taskId), { status: 'completed' });
            }
          }
        } catch { /* non-fatal */ }
      }
    } else {
      // Direct action: if params are nested inside "data", lift them to top level
      if (resolvedAction.data && typeof resolvedAction.data === 'object') {
        for (const [k, v] of Object.entries(resolvedAction.data)) {
          if (resolvedAction[k] === undefined) {
            resolvedAction[k] = v;
          }
        }
      }

      // Emit beginAction for tool actions so the GUI shows activity shimmer.
      const _intent = action.intent || action.type || '';

      // Phase-scoped enforcement: apply the current phase's permission model
      // (can / cant) to the action about to run. Mirrors the filter in
      // action-registry.js::generatePromptDocumentation so the LLM and the
      // dispatcher agree on what is allowed. Rejections surface as error
      // tool-results so the LLM retries (typically with `phase_done`).
      if (_intent) {
        const _phaseName = this.state?.statusPhase;
        const _phaseConfig = this.phases?.[_phaseName];
        const _phaseCan = Array.isArray(_phaseConfig?.permissions) ? _phaseConfig.permissions : null;
        const _phaseCant = Array.isArray(_phaseConfig?.deniedPermissions) ? _phaseConfig.deniedPermissions : null;
        if (_phaseCan || _phaseCant) {
          const { actionRegistry: _ar } = await import('./action-registry.js');
          const _actionDef = _ar.get(_intent);
          const _required = _actionDef?.permission;
          if (_required) {
            let _blocked = false;
            let _reason = '';
            if (_phaseCant && _phaseCant.includes(_required)) {
              _blocked = true;
              _reason = `permission '${_required}' is denied (\`cant ${_required}\`)`;
            } else if (_phaseCan && _required !== 'return' && !_phaseCan.includes(_required)) {
              _blocked = true;
              _reason = `permission '${_required}' is not in the phase's \`can\` list (${_phaseCan.join(', ') || 'empty'})`;
            }
            if (_blocked) {
              const _errMsg = `Action '${_intent}' is not allowed in phase '${_phaseName}': ${_reason}. Call 'phase_done' when you are finished with this phase to advance.`;
              channel.log('agent', `${this.name}: phase-gate rejected '${_intent}' in phase '${_phaseName}' — ${_reason}`);
              return { result: { success: false, error: _errMsg, phaseGated: true }, shouldExitLoop: false };
            }
          }
        }
      }

      const _SELF_MANAGED = new Set(['shell', 'prompt_user', 'prompt_form', 'print', 'update_state', 'return', 'recall_memory', 'add_memory', 'list_skills', 'activate_skill', 'deactivate_skill', 'describe_workflow', 'run_workflow', 'deactivate_workflow', 'queue_add', 'queue_update']);
      if (_intent && !_SELF_MANAGED.has(_intent)) {
        channel.beginAction(_intent, action.url || action.path || action.pattern || action.query || action.subject || '');
      }

      // Check if this is a registered action with an executor
      const actionDef = actionRegistry.get(_intent);

      if (actionDef && actionDef.execute) {
        // Fast path: execute registered action.
        // Support async generators: actions may yield progress updates (_isProgress: true)
        // followed by a final result. Progress snapshots are collected for later injection
        // into context memory so the LLM can see streaming output after completion.
        const maybeGen = actionDef.execute(resolvedAction, this);
        if (maybeGen && typeof maybeGen[Symbol.asyncIterator] === 'function') {
          // Manual iteration (instead of for-await) so we can pass values back
          // via iter.next(value) — required for the _inputNeeded two-way protocol.
          const iter = maybeGen[Symbol.asyncIterator]();
          const iterState = { killed: false }; // Coordinates async classify callbacks with the generator
          let _classifyLastDispatch = 0;       // Timestamp-based rate limiter (replaces boolean guard)
          const _CLASSIFY_COOLDOWN = 3000;     // Min 3s between classification dispatches

          this._shellKilledByClassifier = null;
          this._shellKilledNonInteractive = false;

          let item = await iter.next();
          while (!item.done && !iterState.killed) {
            const update = item.value;
            if (update._isProgress) {
              if (update._inputNeeded) {
                // Process went silent — first classify whether it crashed, is
                // waiting for input, or has already FINISHED its work and is
                // just idling (a polling loop / lingering open handle / a
                // forgotten process.exit left running after the success
                // message). A silent process IS the idle signal, so classify
                // with isStale:true so the "done" verdict is in play — without
                // this the silent path could only kill/ask/wait, so an
                // already-finished idle process (e.g. a Telegram bot that found
                // its chat ID and sent the test message but keeps long-polling)
                // would sit on "Running" forever.
                const outputSoFar = update.output_so_far || '';
                const preClassify = await this._classifyShellOutput(outputSoFar, resolvedAction.command || '', { isStale: true });
                if (preClassify === 'kill') {
                  channel.log('shell', `${this.name}: silence → classified as crash/error, killing process`);
                  this._shellKilledByClassifier = outputSoFar;
                  iterState.killed = true;
                  try { iter.return(); } catch {}
                  break;
                }
                if (preClassify === 'done' && update._actionId) {
                  // Task completed but the process is idling without exiting.
                  // Close the shell as SUCCESS with the captured output (the
                  // generator's gracefulComplete path reports exit 0 and the
                  // GUI card flips from "Running" to done) instead of asking the
                  // agent for input it will never need. Resume the generator
                  // with `null` (write nothing to stdin); completeShellByActionId
                  // kills the idle process, which drives the generator to its
                  // final success result.
                  channel.log('shell', `${this.name}: silence → classified as task-complete but idling — terminating gracefully`);
                  import('../tools/shell/shell.js')
                    .then(m => { try { m.completeShellByActionId(update._actionId); } catch {} })
                    .catch(() => {});
                  item = await iter.next(null);
                  continue;
                }

                // Not a crash — ask the running agent to decide what input to provide.
                const answer = await this._resolveProcessInput(update, resolvedAction);
                if (answer === '__KILL__') {
                  // LLM determined process crashed/errored, not waiting for input
                  this._shellKilledByClassifier = outputSoFar;
                  iterState.killed = true;
                  try { iter.return(); } catch {}
                  break;
                }
                if (answer === '__WAIT__') {
                  // LLM determined process is running normally (slow command) — don't write to stdin, just continue waiting
                  item = await iter.next(null);
                  continue;
                }
                if (answer === null && isNonInteractive()) {
                  // Non-interactive: can't provide input — kill process and return error
                  this._shellKilledByClassifier = update.output_so_far || '';
                  this._shellKilledNonInteractive = true;
                  iterState.killed = true;
                  try { iter.return(); } catch {}
                  break;
                }
                item = await iter.next(answer);
              } else {
                if (!this._pendingProgressUpdates) this._pendingProgressUpdates = [];
                this._pendingProgressUpdates.push({ action, update });

                // Fire-and-forget LLM classification of shell output.
                // Uses timestamp-based rate limiter: at most 1 dispatch per 5 seconds.
                // Stale output (_isStale) bypasses the cooldown to escalate quickly.
                // Progress heuristics skip classification for obvious download/build progress.
                const outputSoFar = update.output_so_far || '';
                const cmd = update.command || resolvedAction.command || '';
                const isShell = (action.intent || action.type) === 'shell';
                const isStale = !!update._isStale;
                const now = Date.now();
                const cooldownOk = isStale || (now - _classifyLastDispatch >= _CLASSIFY_COOLDOWN);

                if (outputSoFar.length > 50 && isShell && cooldownOk) {
                  _classifyLastDispatch = now;
                  this._classifyShellOutput(outputSoFar, cmd, { isStale }).then(verdict => {
                    if (verdict === 'kill' && !iterState.killed) {
                      channel.log('shell', `[${this.name}] LLM classified output as fatal error — killing process`);
                      this._shellKilledByClassifier = outputSoFar;
                      iterState.killed = true;
                      try { iter.return(); } catch {} // triggers generator finally → proc.kill()
                    } else if (verdict === 'done' && isStale && !iterState.killed && update._actionId) {
                      // Task completed but the process is idling without exiting.
                      // Gate on `isStale` so we only terminate a genuinely IDLE
                      // process (output unchanged for a sustained period), never
                      // one still doing work. The generator reports SUCCESS with
                      // the captured output (see completeShellByActionId) and the
                      // GUI card flips from "Running" to done.
                      channel.log('shell', `[${this.name}] LLM classified task complete but process idling — terminating gracefully`);
                      import('../tools/shell/shell.js')
                        .then(m => { try { m.completeShellByActionId(update._actionId); } catch {} })
                        .catch(() => {});
                    }
                    // 'ask' verdict is handled naturally by the _inputNeeded path
                    // when the process goes silent after asking for input
                  }).catch(() => {});
                }

                item = await iter.next();
                if (iterState.killed) break;
              }
            } else {
              result = update;
              item = await iter.next();
            }
          }
          // If the classifier killed the process, provide a synthetic error result
          // so the agent knows the command failed and can see the output.
          if (!result && this._shellKilledByClassifier) {
            const killedOutput = this._shellKilledByClassifier;
            const wasNonInteractive = this._shellKilledNonInteractive;
            this._shellKilledByClassifier = null;
            this._shellKilledNonInteractive = false;
            const truncOut = killedOutput.length > 3000 ? killedOutput.slice(-3000) : killedOutput;
            const errorMsg = wasNonInteractive
              ? 'Process killed — it required interactive input which is not available in non-interactive mode. Use a different approach that does not require user input (e.g. pass all arguments via command line flags, use config files, or pipe input).'
              : 'Process killed — LLM analysis detected a fatal error in the output. Review stderr and fix the issue.';
            result = { success: false, exitCode: 1, stdout: '', stderr: truncOut, error: errorMsg };
          }
        } else {
          result = await maybeGen;
        }

        // Special handling for return action with conditions
        if ((action.intent === 'return' || action.type === 'return') && action.condition !== undefined) {
          shouldExitLoop = true;
        }
      } else if (action.intent || action.description) {
        // Resolve via router (legacy fallback)
        result = await this.resolveAction(resolvedAction, context);
      } else {
        // Fallback legacy
        result = await this.executeLegacyAction(resolvedAction);
      }
    }

    return { result, shouldExitLoop };
  }

  /**
   * Classify streaming shell output using a fast/cheap LLM call.
   * @param {string} output - Raw shell output
   * @param {string} command - The command being run
   * @param {{ isStale?: boolean }} [opts] - Options (isStale: output appears to be repeating)
   * @returns {'wait'|'kill'|{ask: string}} — wait (keep going), kill (fatal error), or ask (needs user input)
   */
  async _classifyShellOutput(output, command, { isStale = false } = {}) {
    if (!this.llmProvider) return 'wait';
    const _ANSI_STRIP = /\x1b\[[0-9;]*[mABCDEFGHJKLMPSTfhinsu]/g;
    const clean = output.replace(_ANSI_STRIP, '').trim();
    const lastLines = clean.split('\n').slice(-40).join('\n');
    if (!lastLines) return 'wait';

    try {
      const system = 'Classify shell output. Return ONLY valid JSON, no markdown.';
      const staleNote = isStale
        ? '\n\nNOTE: The output appears to be repeating the same content for a sustained period. The process may be stuck in a loop or printing the same error repeatedly. Consider whether this is a fatal condition that will not resolve on its own.'
        : '';
      const user = `A shell command is running and has produced output. Classify the situation.

Command: ${command}
Last output:
\`\`\`
${lastLines.slice(-1500)}
\`\`\`

Respond with ONE of:
- {"action":"wait"} — process is running normally (compiling, downloading, starting up, showing logs, warnings). Keep waiting.
- {"action":"kill","reason":"brief reason"} — process has hit a fatal error and will NOT recover on its own (missing env vars, missing modules, syntax errors, crash, stuck in infinite loop). It should be killed so the agent can fix the problem.
- {"action":"ask","question":"what to ask the user"} — process is interactively asking for input (a question, a prompt, a confirmation). The question field should contain what the process is asking.
- {"action":"done","reason":"brief reason"} — the process has CLEARLY COMPLETED its one-shot task SUCCESSFULLY (it printed its final result / a success or confirmation message, e.g. "saved", "sent", "✓ done", "captured X", "finished") but is NOT exiting — it sits idle producing no new output, kept alive by a lingering open handle / polling loop / a forgotten process.exit. Terminate it so the agent gets the result. STRICT: only use "done" when BOTH (a) the output shows the task genuinely finished, AND (b) it is NOT a server / watcher / REPL / dev-server / long-running listener meant to stay up — i.e. NONE of "listening on", "ready on", "watching for changes", "waiting for connections", "server running", "compiled successfully" (dev server), "press q to quit". When unsure, return "wait", NEVER "done".

IMPORTANT: Only "kill" for truly FATAL and IRRECOVERABLE errors where the process cannot continue or will not recover on its own. If the output shows warnings, deprecation notices, notices, informational logs, progress, or non-fatal errors that could be retried/recovered, return "wait". Only choose "kill" when you are confident the process is doomed (e.g., hard crashes, unrecoverable missing requirements, infinite error loops).

Many commands are inherently slow and produce little or no output for extended periods — this is NORMAL. Examples: nmap, nikto, gobuster, sqlmap, ffuf, wget, rsync, docker build, npm install, compilation, test suites, database migrations, video encoding. If the command is slow-by-nature and started successfully, ALWAYS return "wait". Silence is NOT an error.${staleNote}`;

      const raw = await this.llmProvider.callSummary(system, user);
      const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim());

      if (parsed?.action === 'kill') return 'kill';
      if (parsed?.action === 'done') return 'done';
      if (parsed?.action === 'ask') return { ask: parsed.question || 'Please provide input' };
      return 'wait';
    } catch (err) {
      channel.log('shell', `_classifyShellOutput failed: ${err.message}`);
      return 'wait';
    }
  }

  /**
   * Called when a shell (or other generator) action yields { _inputNeeded: true },
   * meaning the running process has gone silent and may be waiting for interactive input.
   *
   * Uses the running agent's full context (conversation history + the command being
   * executed) to decide what value to enter — no standalone context-free LLM call.
   *
   *   • If a value can be inferred from context → returns it (written silently to stdin)
   *   • If truly unknown (password, API key, etc.) → asks the user via prompt_user action
   *   • On error → returns null (process receives nothing; will eventually time out)
   *
   * @param {Object} update        - The _inputNeeded yield from the generator
   * @param {Object} resolvedAction - The original action (contains .command, .description)
   * @returns {Promise<string|null>} - Value to write to stdin, or null
   */
  async _resolveProcessInput(update, resolvedAction) {
    if (!this.llmProvider) return null;
    const _ANSI_STRIP = /\x1b\[[0-9;]*[mABCDEFGHJKLMPSTfhinsu]/g;
    try {
      // Build a condensed view of recent conversation context so the agent has
      // enough background to infer sensible answers (DB names, regions, paths, etc.)
      let recentContext = '';
      // Use per-slot context memory to avoid race with parallel delegates
      const _slotKey = channel.getCurrentSlotId() ?? '_main';
      const _ctxMem = _contextMemoryBySlot.get(_slotKey) || this._activeContextMemory;
      if (_ctxMem) {
        const messages = await _ctxMem.toMessages({ agent: this });
        recentContext = messages
          .filter(m => m.role !== 'system')
          .slice(-8)
          .map(m => {
            const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
            return `${m.role.toUpperCase()}: ${content.slice(0, 400)}`;
          })
          .join('\n---\n');
      }

      const promptContext = (update.promptContext || '').replace(_ANSI_STRIP, '').trim();
      const command = resolvedAction.command || update.command || '';

      const system = `You are ${this.name}. A shell command has gone silent (no output for 10+ seconds). Analyze the output and respond ONLY with valid JSON, no markdown.`;
      const user =
        `Recent task context:\n${recentContext || '(no history yet)'}\n\n` +
        `Running command: ${command}\n` +
        `Recent terminal output (last 20 lines):\n\`\`\`\n${promptContext.slice(-600)}\n\`\`\`\n\n` +
        `FIRST: Determine if the process is actually waiting for input, or if it has crashed/errored/hung.\n\n` +
        `IMPORTANT: Many commands are inherently slow and produce no output for long periods — this is NORMAL behavior, NOT a hang or crash. Examples: nmap (port scanning), nikto, gobuster, sqlmap, ffuf, wget (large files), rsync, docker build, npm install, compilation, test suites, database migrations, video encoding. If the command is one of these slow-by-nature tools and the output shows it started successfully (e.g. "Starting Nmap"), return {"autoAnswer":null,"isSecret":false,"label":"Process is running normally, just slow"} — do NOT kill it.\n\n` +
        `Only use __KILL__ for CLEAR fatal errors visible in the output (stack traces, "command not found", segfaults, unhandled exceptions). "No recent output" alone is NEVER a reason to kill.\n\n` +
        `If the output shows errors, stack traces, crashes, unhandled exceptions, or error boundaries → the process is NOT waiting for input. Set autoAnswer to "__KILL__" to terminate it.\n\n` +
        `If the process IS genuinely waiting for interactive input, detect the type of prompt:\n\n` +
        `1. **Arrow-key menu / selector** (lines with ❯, >, ●, ○, or indented options like "~ X rename" / "+ X create"):\n` +
        `   - Analyze ALL the options listed in the menu.\n` +
        `   - Decide which option is the CORRECT one based on the task context.\n` +
        `   - Count which position that option is at (0-indexed from the highlighted/first item).\n` +
        `   - Set autoAnswer to "__MENU_SELECT__:N" where N is the 0-based index.\n\n` +
        `2. **Yes/No confirmation** (e.g. "Are you sure? [Y/n]"): Set autoAnswer to "y" or "n" as appropriate.\n\n` +
        `3. **Text input** (DB name, env, region, path, etc.): Set autoAnswer to the inferred value.\n\n` +
        `4. **Password, API key, secret, or truly unknown value**: Set autoAnswer to null.\n\n` +
        `- isSecret: true only for passwords, API keys, tokens, secrets.\n` +
        `Reply ONLY with JSON: {"autoAnswer":"value or __KILL__ or null","isSecret":bool,"label":"one-sentence description (question for user when null, or kill reason when __KILL__)"}`;

      const responseText = await this.llmProvider.callUtility(system, user, 200);

      // Parse JSON — tolerate markdown fences or surrounding whitespace
      let parsed = null;
      try {
        const cleaned = responseText.replace(/```(?:json)?\n?|\n?```/g, '').trim();
        const match = cleaned.match(/\{[\s\S]*\}/);
        if (match) parsed = JSON.parse(match[0]);
      } catch { /* ignore */ }

      if (!parsed) return null;

      // "Just slow" — LLM determined process is running normally, no input needed
      // autoAnswer=null + label contains "running normally" or "just slow" → let it continue
      if (parsed.autoAnswer === null && parsed.label && /running normally|just slow|still running|in progress|working/i.test(parsed.label)) {
        channel.log('shell', `[${this.name}] process classified as running normally — continuing to wait (${parsed.label})`);
        return '__WAIT__';
      }

      // Auto-answer: write directly to stdin, no user interaction needed
      if (parsed.autoAnswer != null) {
        let answer = String(parsed.autoAnswer);

        // Kill: LLM determined the process crashed/errored, not waiting for input
        if (answer === '__KILL__') {
          channel.log('shell', `[${this.name}] process classified as crashed/errored — killing (${parsed.label || 'no reason'})`);
          return '__KILL__';
        }

        // Menu selection: send N arrow-down keys + Enter
        const menuMatch = answer.match(/^__MENU_SELECT__:(\d+)$/);
        if (menuMatch) {
          const index = parseInt(menuMatch[1], 10);
          // Arrow down = \x1b[B, Enter = \n
          const arrowDown = '\x1b[B';
          answer = arrowDown.repeat(index) + '\n';
          channel.log('shell', `[${this.name}] auto-input → menu select option ${index} (${index} arrows + Enter)`);
          return answer;
        }

        // Convert literal escape sequences from JSON (e.g. "\\n" → actual newline)
        answer = answer.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
        channel.log('shell', `[${this.name}] auto-input → "${parsed.autoAnswer}"`);
        return answer;
      }

      // Need user input — use cliInput directly for secret support (asterisks)
      const label = parsed.label || 'Please enter a value';
      if (parsed.isSecret) {
        const _cliInput = (await import('../io/channel.js')).channel.prompt;
        const answer = await _cliInput(label, { secret: true });
        return answer ?? null;
      }
      // Non-interactive (--exit or YOLO): can't ask the user — kill the process
      if (isNonInteractive()) {
        channel.log('shell', `[${this.name}] _resolveProcessInput: no auto-answer in non-interactive mode — returning null to kill process`);
        return null;
      }
      // Non-secret: use prompt_user action for full UI integration
      const promptUserDef = actionRegistry.get('prompt_user');
      if (promptUserDef) {
        const res = await promptUserDef.execute(
          { intent: 'prompt_user', question: label },
          this
        );
        return res?.answer ?? null;
      }

      return null;
    } catch (err) {
      channel.log('shell', `[${this.name}] _resolveProcessInput error: ${err.message}`);
      return null;
    }
  }


  /**
   * Handle a forced-workflow activation initiated by the GUI's "Run" button
   * on the Workflows tab. The button sets `_forceWorkflow` on the root agent
   * and injects a hidden user message; this hook reads the flag and runs
   * the workflow directly.
   *
   * The previous LLM-classifier branch (auto-match a workflow against every
   * fresh user message) has been removed — workflows are now surfaced to the
   * agent as bare names in the system prompt and invoked explicitly via the
   * `run_workflow` tool. This function exists ONLY for the manual GUI Run
   * path; with no `_forceWorkflow` set it returns immediately.
   *
   * Best-effort: any failure here falls through silently.
   */
  async _autoMatchWorkflow(userMessage, _options = {}) {
    const text = (userMessage || '').trim();
    const forced = this._forceWorkflow;
    if (!forced) return;
    this._forceWorkflow = null;
    try {
      const { listWorkflowsCatalog } = await import('../state/workflows-catalog.js');
      const workflows = listWorkflowsCatalog();
      const matched = workflows.find(w => w.name === forced);
      if (!matched) {
        channel.log('workflow', `${this.name}: forced workflow "${forced}" not found in catalog`);
        return;
      }
      if (matched.requireConfirmation === true) {
        const activationId = `wf-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        channel.workflowActivating({
          activationId,
          name: forced,
          description: matched.description,
          requireConfirmation: true,
          cancelWindowMs: 0,
        });
        const verdict = await channel.waitForActivationDecision(activationId, 0);
        if (verdict === 'cancel') return;
      }
      channel.log('workflow', `${this.name}: Forced workflow "${forced}" — running`);
      await this.callAction('run_workflow', {
        name: forced,
        userMessage: text || `Run workflow "${forced}"`,
      });
    } catch (e) {
      channel.log('workflow', `${this.name}: forced workflow activation failed: ${e.message}`);
    }
  }

  async callAction(intent, data = {}) {
    if (intent === 'frame_server_state') {
      return await this._getFrameServerState(data.precision || 'low');
    }
    const actionDef = actionRegistry.get(intent);
    if (!actionDef) return null;
    return await actionDef.execute({ intent, ...data }, this);
  }

  /** Call syntax: `this.tool('name').call({ data })` — equivalent to callAction. */
  tool(intent) {
    return { call: (data = {}) => this.callAction(intent, data) };
  }

  async _executeComposePrompt(composeDef, _composeArgs) {
    // Prefer compile-time generated resolver (embedded by transpiler, no runtime LLM call)
    if (composeDef.resolve) {
      const resolvedFragments = {};
      for (const [key, value] of Object.entries(composeDef.fragments || {})) {
        if (typeof value === 'function') {
          resolvedFragments[key] = value();
        } else if (value && value.__isCompose__) {
          // Recursively resolve nested compose prompts.
          // Flatten structured results — fragments must be strings for interpolation.
          let nestedResult = await this._executeComposePrompt(value, _composeArgs);
          if (typeof nestedResult === 'object' && nestedResult?._cacheKey !== undefined) {
            nestedResult = [nestedResult.static, nestedResult.dynamic].filter(Boolean).join('\n');
          }
          resolvedFragments[key] = nestedResult;
        } else {
          resolvedFragments[key] = value || '';
        }
      }
      const callAction = async (intent, data = {}) => {
        return await this.callAction(intent, data);
      };

      // ── Interpolate fragment strings ──────────────────────────────────
      // .md fragments are plain text but may contain {{expr}}, @if, @let
      // constructs. Resolve them here so .md files support the same template
      // syntax as .koi templates. Escaped \{{expr}} is left as literal {{expr}}.
      const _interpolateFragments = (fragments, ctx) => {
        const _resolve = (expr, ctx) => {
          try {
            const parts = expr.split('.');
            let val = ctx;
            for (const p of parts) {
              if (val == null) return undefined;
              val = val[p];
            }
            return val;
          } catch { return undefined; }
        };

        const _processText = (text) => {
          if (typeof text !== 'string') return text;

          // 1. Process @let declarations
          const letRegex = /^@let\s+(\w+)\s*=\s*(.+)$/gm;
          const localVars = {};
          text = text.replace(letRegex, (_, name, expr) => {
            const val = _resolve(expr.trim(), { ...ctx, ...localVars });
            localVars[name] = val;
            return '';
          });
          const fullCtx = { ...ctx, ...localVars };

          // 2. Process @if (condition) { ... } blocks
          // Simple single-level @if — no nesting support in .md
          text = text.replace(/@if\s*\(([^)]+)\)\s*\{([\s\S]*?)\n\}/g, (_, cond, body) => {
            const val = _resolve(cond.trim(), fullCtx);
            return val ? body : '';
          });

          // 3. Replace escaped \{{ → placeholder, then interpolate {{expr}}, then restore
          const ESCAPE_PLACEHOLDER = '\x00ESC_OPEN\x00';
          text = text.replace(/\\\{\{/g, ESCAPE_PLACEHOLDER);
          text = text.replace(/\{\{([^}]+)\}\}/g, (match, expr) => {
            const val = _resolve(expr.trim(), fullCtx);
            return val !== undefined && val !== null ? String(val) : match;
          });
          text = text.replace(new RegExp(ESCAPE_PLACEHOLDER, 'g'), '{{');

          return text;
        };

        for (const [key, value] of Object.entries(fragments)) {
          if (typeof value === 'string') {
            fragments[key] = _processText(value);
          }
        }
      };

      // Build context object with built-in template variables
      const context = {
        args: _composeArgs || {},
        state: this.state || {},
        agentName: this.name,
        // Phase accessor — lets templates write `phase.is(exploring)`,
        // `phase.in(a, b)`, `{{phase.name}}` instead of reading
        // `state.statusPhase` directly. Validates bare idents at runtime
        // against the agent's declared `phases { }` block.
        phase: createPhaseAccessor(this),
        nonInteractive: isNonInteractive(), // --exit OR per-session YOLO
        // True when an action in the CURRENT user turn was blocked/failed.
        // Gates the blocked-result handling block: `@if (recentFailure) { … }`
        // — keeps ~150 lines of failure-recovery instructions out of every
        // normal turn, present only when the agent must react to a failure.
        recentFailure: this._activeSession?.hasRecentFailure?.() ?? false,
        // User object — accessible as user.message, user.language, user.email, etc.
        user: {
          message: this._lastUserMessage ?? _composeArgs?.goal ?? null,
          language: this.state?.userLanguage || globalThis.__koiUserLanguage || null,
          email: process.env.KOI_LOGIN_EMAIL || null,
          name: process.env.KOI_LOGIN_NAME || null,
          plan: process.env.KOI_PLAN_NAME || null,
          interactive: !isNonInteractive(),
        },
      };

      // Inject team agent variables — each team member gets a variable with ephemeral .result
      // Usage in .koi: @if (projectOnboarding.result) { ... projectOnboarding.result.data ... }
      const _ephemeral = this._ephemeralDelegate;
      const _allTeams = [...(this.usesTeams || []), ...(this.peers ? [this.peers] : [])];
      for (const team of _allTeams) {
        if (!team?.members) continue;
        for (const [memberKey, memberAgent] of Object.entries(team.members)) {
          if (memberAgent === this) continue; // skip self
          context[memberKey] = {
            name: memberAgent.name || memberKey,
            // .result is ephemeral — only set when this specific agent just returned
            result: (_ephemeral && _ephemeral.agent === memberKey) ? {
              success: _ephemeral.success,
              data: _ephemeral.data,
              event: _ephemeral.event,
            } : null,
          };
        }
      }
      // Clear ephemeral delegate after injecting — it's one-shot.
      if (this._ephemeralDelegate) this._ephemeralDelegate = null;

      // Interpolate {{expr}}, @if, @let in .md fragment strings using the context
      _interpolateFragments(resolvedFragments, context);

      try {
        const result = await composeDef.resolve(resolvedFragments, callAction, context);
        return this._normalizeComposeResult(result);
      } catch (error) {
        console.error(`[Compose] Resolver error for compiled compose, falling back to LLM: ${error.message}`);
        if (process.env.KOI_DEBUG_LLM) {
          console.error(`[Compose] Stack trace:`, error.stack);
        }
        // Fall through to LLM-based compose
      }
    }

    // Fallback: runtime LLM-based compose (used when no compile-time resolver is available)
    if (!this.llmProvider) {
      this.llmProvider = new LLMProvider(this.llm);
    }
    const result = await this.llmProvider.executeCompose(composeDef, this);
    return this._normalizeComposeResult(result);
  }

  /**
   * Normalize compose result: always return a string.
   * If the result is multimodal { text, images }, store images on
   * agent._composePendingImages for the playbookResolver to pick up.
   */
  _normalizeComposeResult(result) {
    // Cache-aware structured result from compiler taint analysis.
    // Pass through for the top-level caller (playbookResolver) to handle.
    // Nested composes flatten this in _executeComposePrompt before use as fragments.
    if (typeof result === 'object' && result?._cacheKey !== undefined && result?.static !== undefined) {
      if (result.images) this._composePendingImages = result.images;
      else this._composePendingImages = null;
      return result;
    }
    if (typeof result === 'object' && result?.text && result?.images) {
      this._composePendingImages = result.images;
      return result.text;
    }
    // Plain string — clear any previous pending images
    this._composePendingImages = null;
    if (typeof result === 'string') return result;
    if (typeof result === 'object' && result !== null) {
      // Safety net: never return raw objects — would become [object Object]
      return result.text || JSON.stringify(result);
    }
    return result || '';
  }

  /**
   * Get the current mobile screen state from the frame server.
   * Used by compose resolvers to inject screenshot + elements into prompts.
   * @returns {{ screenshot: string, mimeType: string, elements: string, elementCount: number }|null}
   */
  async _getFrameServerState(precision = 'low') {
    try {
      const { isRunning: isFrameServerRunning, forceCapture } = await import('../navigation/mobile/frame-server.js');
      if (!isFrameServerRunning()) return null;
      // forceCapture triggers a fresh screenshot + element fetch (not stale cache)
      const { frame, elements } = await forceCapture(precision);
      if (!frame?.jpegBuffer) return null;
      const { formatElementsSummary } = await import('../navigation/mobile/element-matching.js');
      return {
        screenshot: frame.jpegBuffer.toString('base64'),
        mimeType: 'image/jpeg',
        elements: formatElementsSummary(elements),
        elementCount: elements.length,
      };
    } catch { return null; }
  }

  async executeActions(actions) {
    let finalResult = {};
    const context = { state: this.state };

    for (let i = 0; i < actions.length; i++) {
      const action = actions[i];
      const intent = action.intent || action.type || action.description;

      channel.progress(`🤖 \x1b[1m\x1b[38;2;173;218;228m${this.name}\x1b[0m \x1b[38;2;185;185;185mThinking...\x1b[0m`);

      const { result, shouldExitLoop } = await this._executeAction(action, action, context);
      finalResult = result;

      if (shouldExitLoop) {
        i = actions.length;
      }

      channel.clear();

      if (process.env.KOI_DEBUG_LLM) {
        const fullStr = JSON.stringify(finalResult);
        console.error(`[Agent:${this.name}] 🔍 Action ${intent} returned:`, fullStr.length > 150 ? fullStr.substring(0, 150) + '...' : fullStr);
      }
    }

    return finalResult;
  }

  /**
   * Resolve an action using cascading strategy:
   * 1️⃣ Can I handle it myself (do I have a handler)?
   * 2️⃣ Do I have a skill that can do it?
   * 3️⃣ Can I delegate to another agent via router?
   * 4️⃣ Can I execute directly with a simple prompt?
   */
  async resolveAction(action, context = {}) {
    const intent = action.intent || action.type || action.description;
    const callSignature = `${this.name}:${intent}`;

    // Per-async-context stack: parallel branches each have their own isolated stack,
    // so concurrent delegates to the same agent don't produce false loop errors.
    const currentStack = _callStackStorage.getStore() || [];

    if (currentStack.includes(callSignature)) {
      throw new Error(
        `[Agent:${this.name}] Infinite loop detected!\n` +
        `  Call stack: ${currentStack.join(' → ')} → ${callSignature}\n` +
        `  Preventing recursion for intent: "${intent}"`
      );
    }

    // Run the body in a new async context with this call appended to the stack.
    // AsyncLocalStorage.run() automatically restores the parent context on return/throw,
    // so no manual pop() is needed and parallel branches never see each other's entries.
    return _callStackStorage.run([...currentStack, callSignature], async () => {
      // 1️⃣ Do I have a handler for this? (check my own event handlers)
      const matchingHandler = this.findMatchingHandler(intent);
      if (matchingHandler) {
        // Self-delegation (same agent handles it)
        return this.handle(matchingHandler, action.data || action.input || {}, false);
      }

      // 2️⃣ Do I have a matching skill?
      const matchingSkill = this.findMatchingSkill(intent);
      if (matchingSkill) {
        channel.planning(channel.buildActionDisplay(this.name, action));
        const result = await this.callSkill(matchingSkill, action.data || action.input || {});
        channel.clear();
        return result;
      }

      // 3️⃣ Can someone in my teams handle it? (check peers + usesTeams)
      if (this.peers || this.usesTeams.length > 0) {
        // Check delegate permission
        if (!this.hasPermission('delegate')) {
          throw new Error(`Agent "${this.name}" cannot delegate: role "${this.role?.name || 'unknown'}" lacks "can delegate" permission.`);
        }

        // Search within team members - team defines communication boundaries
        let teamMember = await this.findTeamMemberForIntent(intent);
        // Parallel branch → run on an INDEPENDENT fork, never the shared team
        // agent (concurrent siblings would race on its `this`). Wrapping in a
        // new object means the displayName / _pendingImagesToPropagate mutations
        // below touch the fork, not the shared original.
        if (teamMember && action._forkParallelInstance) {
          teamMember = { ...teamMember, agent: teamMember.agent.forkInstance() };
        }

        if (teamMember) {
          // Show delegation with indentation
          const actionTitle = action.title || intent;
          let currentData = action.data || action.input || {};
          let result;

          // Surface the active document's [DocumentBundle] at delegation
          // time — the delegate inherits the full working-area context
          // via the shared openDocumentsStore singleton, so we log the
          // bundle shape here so it's easy to audit which composite
          // piece each task was supposed to operate on.
          try {
            const { openDocumentsStore } = await import('../state/open-documents-store.js');
            const active = openDocumentsStore.getActive?.();
            const b = active?.bundle;
            if (b) {
              const base = (p) => p ? p.split('/').pop() : '-';
              const refs = Array.isArray(b.references) ? b.references : [];
              channel.log(
                'agent',
                `[bundle:${active.id}] (delegate→${teamMember.agent.name}) primary=${base(b.primary?.path)} ` +
                `annotation=${b.annotation?.path ? base(b.annotation.path) : '-'} ` +
                `refs=${refs.length}` +
                `${refs.length ? ' [' + refs.map((r) => base(r.path)).join(', ') + ']' : ''}`,
              );
            }
          } catch { /* non-fatal */ }

          // Unique slot ID so each parallel delegation shows its own spinner row.
          const displayName = teamMember.alias || teamMember.agent.name;
          const _delegateSlot = `${displayName}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          // channel.getCurrentSlotId() returns undefined when the parent runs outside any
          // channel.withSlot context (e.g. the top-level System agent). The main spinner
          // slot uses null as its key, so map undefined → null so channel.clearSlotById
          // actually clears it and the parent spinner doesn't show alongside the delegate.
          const _parentSlotId = channel.getCurrentSlotId() ?? null;
          channel.registerSlotMeta(_delegateSlot, {
            agentName: displayName,
            subject: currentData?.subject || null,
            background: !!action._background,
          });

          // Delegate gets a callback to answer ask_parent questions inline —
          // no re-entry, no new session. Works like prompt_user but the answer
          // comes from this (parent) agent's LLM instead of the terminal.
          const _parentAnswerFn = (question) =>
            this._answerDelegateQuestion(question, currentData, displayName);

          // Hide the parent's spinner — it's waiting for the delegate to finish.
          // The parent will re-show naturally when it resumes after this await.
          channel.clearSlotById(_parentSlotId);
          const originalDisplayName = teamMember.agent.displayName;
          // Open semantic scope for known agent types so their tool calls are grouped
          const _scopeMap = { Explorer: 'Explore', BrowserNavigator: 'Web', MobileNavigator: 'Web' };
          const _scopeType = _scopeMap[teamMember.agent.name] || null;
          const _scopeDesc = currentData?.question || currentData?.subject || currentData?.description?.substring(0, 80) || teamMember.event;
          if (_scopeType) channel.beginScope(_scopeType, _scopeDesc);

          try {
            if (teamMember.alias) {
              teamMember.agent.displayName = teamMember.alias;
            }
            // Propagate user-attached images to delegate so it can see them too
            if (this._lastConsumedImages?.length > 0) {
              teamMember.agent._pendingImagesToPropagate = [...this._lastConsumedImages];
              // Also push the *paths* of the user-attached files into the
              // delegate's args so the executor can reference them by path
              // in tool calls (e.g. generate_image's referenceImages). The
              // multimodal bytes alone are not enough — the LLM writing the
              // task spec often omits paths from the description, leaving
              // the executor unable to cite them by path. We back-stop that
              // here. Only entries flagged as `user_attachment` count;
              // annotation overlays and MCP tool results are excluded.
              const _attachedPaths = this._lastConsumedImages
                .filter((p) => p && p.role === 'user_attachment' && typeof p._debugPath === 'string' && p._debugPath.length > 0)
                .map((p) => p._debugPath);
              if (_attachedPaths.length > 0) {
                if (!currentData || typeof currentData !== 'object') currentData = {};
                const _existing = Array.isArray(currentData.userAttachments) ? currentData.userAttachments : [];
                const _merged = Array.from(new Set([..._existing, ..._attachedPaths]));
                currentData.userAttachments = _merged;
                // Mirror into the description so a plain-text args dump
                // also shows them — the executor's LLM reads
                // args.description verbatim into its prompt and we want
                // the paths to be impossible to miss.
                const _block = `\n\n## ATTACHED MEDIA (provided by the user — pass to media tools as referenceImages / referenceVideos when relevant)\n${_merged.map((p) => `- ${p}`).join('\n')}`;
                if (typeof currentData.description === 'string' && !currentData.description.includes('## ATTACHED MEDIA')) {
                  currentData.description = currentData.description + _block;
                } else if (currentData.description == null) {
                  currentData.description = _block.trimStart();
                }
              }
              this._lastConsumedImages = null; // only propagate once
            }
            result = await channel.withSlot(_delegateSlot, () => teamMember.agent.handle(teamMember.event, currentData, true, _parentAnswerFn));
          } finally {
            if (_scopeType) channel.endScope();
            channel.clearSlotById(_delegateSlot);
            teamMember.agent.displayName = originalDisplayName;
            channel.unregisterSlotMeta(_delegateSlot);
          }
          return result;
        }
      } else if (intent && typeof intent === 'string' && intent.trim() !== '' && !intent.includes('::')) {
        // Global-router fallback for NATURAL-LANGUAGE intents only. We
        // deliberately skip it for an explicit `agent::capability` intent that
        // didn't resolve above: the user/model named a specific target that
        // doesn't exist, so loose-routing the literal "agent::cap" string to
        // the closest agent (matches[0], no confidence floor) would fabricate
        // success — it must fail cleanly instead (→ executeDirectly / throw).
        const { agentRouter } = await import('../router.js');
        let matches = await agentRouter.findMatches(intent, 5);

        // Filter out self-delegation
        matches = matches.filter(match => match.agent !== this);

        if (matches.length > 0) {
          let best = matches[0];
          // Parallel branch → independent fork (see teamMember branch above).
          if (action._forkParallelInstance) {
            best = { ...best, agent: best.agent.forkInstance() };
          }
          const actionTitle = action.title || intent;
          const _routerSlot = `${best.agent.name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          const _routerParentSlotId = channel.getCurrentSlotId() ?? null;
          let _routerData = action.data || action.input || {};
          channel.registerSlotMeta(_routerSlot, {
            agentName: best.agent.name,
            subject: _routerData?.subject || null,
          });
          channel.clearSlotById(_routerParentSlotId);
          // Propagate user-attached images to delegate — both the bytes
          // (for multimodal vision) and the paths (so the executor can
          // cite them in tool calls like generate_image's
          // referenceImages). See the teamMember branch above for the
          // full rationale on why path-propagation is needed.
          if (this._lastConsumedImages?.length > 0) {
            best.agent._pendingImagesToPropagate = [...this._lastConsumedImages];
            const _attachedPaths = this._lastConsumedImages
              .filter((p) => p && p.role === 'user_attachment' && typeof p._debugPath === 'string' && p._debugPath.length > 0)
              .map((p) => p._debugPath);
            if (_attachedPaths.length > 0) {
              if (typeof _routerData !== 'object' || _routerData == null) _routerData = {};
              const _existing = Array.isArray(_routerData.userAttachments) ? _routerData.userAttachments : [];
              const _merged = Array.from(new Set([..._existing, ..._attachedPaths]));
              _routerData.userAttachments = _merged;
              const _block = `\n\n## ATTACHED MEDIA (provided by the user — pass to media tools as referenceImages / referenceVideos when relevant)\n${_merged.map((p) => `- ${p}`).join('\n')}`;
              if (typeof _routerData.description === 'string' && !_routerData.description.includes('## ATTACHED MEDIA')) {
                _routerData.description = _routerData.description + _block;
              } else if (_routerData.description == null) {
                _routerData.description = _block.trimStart();
              }
            }
            this._lastConsumedImages = null;
          }
          let routerResult;
          try {
            routerResult = await channel.withSlot(_routerSlot, () => best.agent.handle(best.event, _routerData, true));
          } finally {
            channel.clearSlotById(_routerSlot);
            channel.unregisterSlotMeta(_routerSlot);
          }
          return routerResult;
        }
      }

      // 4️⃣ Can I execute directly with LLM? (simple tasks, only if no one else can do it)
      if (this.canExecuteDirectly(action)) {
        return this.executeDirectly(action, context);
      }

      // ❌ Cannot resolve
      throw new Error(
        `[Agent:${this.name}] Cannot resolve: "${intent}"\n` +
        `  - I don't have a handler for this\n` +
        `  - I don't have a matching skill\n` +
        `  - No team member available via router\n` +
        `  - Too complex for direct execution`
      );
    });
  }

  /**
   * Find a team member that can handle the intent
   * Searches in peers (if member of a team) and usesTeams (teams this agent uses)
   */
  async findTeamMemberForIntent(intent) {
    if (!intent || typeof intent !== 'string' || intent.trim() === '') {
      return null;
    }

    // Collect all teams this agent can access
    const accessibleTeams = [];

    if (this.peers && this.peers.members) {
      accessibleTeams.push(this.peers);
    }

    for (const team of this.usesTeams) {
      if (team && team.members) {
        accessibleTeams.push(team);
      }
    }

    // Include user-defined markdown agents (.koi/agents/*.md)
    // Available to any agent with delegate permission.
    if (this.role?.can('delegate')) {
      try {
        const { getUserAgentsTeam } = await import('./md-agent-loader.js');
        const userTeam = getUserAgentsTeam();
        if (userTeam?.members) accessibleTeams.push(userTeam);
      } catch { /* non-fatal */ }
    }

    if (accessibleTeams.length === 0) {
      return null;
    }

    // 0. Check for qualified intent: "agentKey::eventName" or legacy "AgentName.eventName"
    const colonIdx = intent.indexOf('::');
    const dotIdx   = intent.indexOf('.');
    if (colonIdx >= 0 || dotIdx >= 0) {
      const sepLen   = colonIdx >= 0 ? 2 : 1;
      const splitIdx = colonIdx >= 0 ? colonIdx : dotIdx;
      const agentPart = intent.substring(0, splitIdx).toLowerCase();
      const eventPart = intent.substring(splitIdx + sepLen);
      for (const team of accessibleTeams) {
        for (const [memberName, member] of Object.entries(team.members)) {
          if (member === this) continue;
          if (memberName.toLowerCase() === agentPart || member.name.toLowerCase() === agentPart) {
            const matchingEvent = member.findMatchingHandler(eventPart);
            if (matchingEvent) {
              if (process.env.KOI_DEBUG_LLM) {
                console.error(`[Agent:${this.name}] ✅ Qualified match: ${memberName}::${matchingEvent} for intent "${intent}"`);
              }
            return { agent: member, event: matchingEvent, alias: memberName };
            }
          }
        }
      }
      // Explicit `agent::capability` delegate whose AGENT half names no
      // accessible member → the target does not exist. Do NOT fall through to
      // the semantic router below: it returns the closest agent regardless of
      // confidence, silently mis-routing a phantom delegate to a generic
      // worker that just echoes the args as a "result" — i.e. it CLAIMS the
      // task was done while nothing ran (the "said it published to X but never
      // tried" bug). Return null so the delegate surfaces a real failure
      // instead of fabricating success. Only enforced for the explicit `::`
      // syntax — a `.` may be incidental (e.g. "node.js" in a prose intent).
      if (colonIdx >= 0) {
        const agentExists = accessibleTeams.some(team =>
          Object.entries(team.members).some(([mn, m]) =>
            m !== this && (mn.toLowerCase() === agentPart || m.name.toLowerCase() === agentPart)));
        if (!agentExists) {
          if (process.env.KOI_DEBUG_LLM) {
            console.error(`[Agent:${this.name}] ✗ Qualified delegate "${intent}" → unknown agent "${agentPart}"; refusing to semantic-route (would fabricate success). Returning null.`);
          }
          return null;
        }
      }
    }

    // 1. Try direct handler name matching first (no LLM call needed!)
    for (const team of accessibleTeams) {
      for (const memberName of Object.keys(team.members)) {
        const member = team.members[memberName];
        if (member === this) continue;

        const matchingEvent = member.findMatchingHandler(intent);
        if (matchingEvent) {
          if (process.env.KOI_DEBUG_LLM) {
            console.error(`[Agent:${this.name}] ✅ Direct match: ${member.name}.${matchingEvent} for intent "${intent}"`);
          }
              return { agent: member, event: matchingEvent, alias: memberName };
        }
      }
    }

    // 2. No direct match — use semantic router as fallback
    const { agentRouter } = await import('../router.js');
    let matches = await agentRouter.findMatches(intent, 10);

    // Filter to only include agents in accessible teams (exclude self)
    matches = matches.filter(match => {
      const isAccessible = accessibleTeams.some(team => {
        return Object.keys(team.members).some(name => {
          const member = team.members[name];
          return member === match.agent || member.name === match.agent.name;
        });
      });
      return isAccessible && match.agent !== this;
    });

    if (matches.length > 0) {
      return matches[0];
    }

    return null;
  }

  /**
   * Find a handler in this agent that matches the intent
   */
  findMatchingHandler(intent) {
    if (!this.handlers || Object.keys(this.handlers).length === 0) {
      return null;
    }

    if (!intent || typeof intent !== 'string') {
      return null;
    }

    const intentLower = intent.toLowerCase().replace(/[^a-z0-9]/g, ''); // Remove non-alphanumeric

    // Try exact match first (case insensitive, ignoring separators)
    for (const eventName of Object.keys(this.handlers)) {
      const eventNormalized = eventName.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (eventNormalized === intentLower) {
        return eventName;
      }
    }

    // Try partial match
    for (const eventName of Object.keys(this.handlers)) {
      const eventLower = eventName.toLowerCase();
      const intentOriginal = intent.toLowerCase();

      if (intentOriginal.includes(eventLower) || eventLower.includes(intentOriginal)) {
        return eventName;
      }
    }

    // Try keyword matching (split by spaces and camelCase)
    const keywords = intent
      .replace(/([a-z])([A-Z])/g, '$1 $2') // Split camelCase
      .toLowerCase()
      .split(/\s+/)
      .filter(k => k.length > 2);

    for (const eventName of Object.keys(this.handlers)) {
      const eventLower = eventName.toLowerCase();

      for (const keyword of keywords) {
        if (eventLower.includes(keyword)) {
          return eventName;
        }
      }
    }

    return null;
  }

  /**
   * Generate documentation of peer capabilities for LLM prompts
   * Returns a string describing what intents can be delegated to which peers
   */
  getPeerCapabilitiesDocumentation() {
    const capabilities = [];
    const processedAgents = new Set();

    // Helper function to collect handlers from an agent
    const collectHandlers = (agent, teamName = null) => {
      if (!agent || processedAgents.has(agent.name)) {
        return;
      }
      processedAgents.add(agent.name);

      if (agent.handlers && Object.keys(agent.handlers).length > 0) {
        const handlers = Object.keys(agent.handlers);
        const agentInfo = teamName ? `${agent.name} (${teamName})` : agent.name;

        // Collect handler details with descriptions
        const handlerDetails = [];
        for (const handler of handlers) {
          const handlerFn = agent.handlers[handler];
          let description = '';

          if (handlerFn && handlerFn.__description__) {
            description = handlerFn.__description__;
          } else if (handlerFn && handlerFn.__playbook__) {
            const playbook = handlerFn.__playbook__;
            const firstLine = playbook.split('\n')[0].trim();
            description = firstLine.replace(/\$\{[^}]+\}/g, '...').substring(0, 60);
            if (description.length < firstLine.length) {
              description += '...';
            }
          }

          handlerDetails.push({
            name: handler,
            description: description || `Handle ${handler}`
          });
        }

        capabilities.push({
          agent: agentInfo,
          role: agent.role ? agent.role.name : 'Unknown',
          handlers: handlerDetails
        });
      }
    };

    // Collect from peers team (if this agent is a member of a team)
    if (this.peers && this.peers.members) {
      const memberNames = Object.keys(this.peers.members);
      for (const memberName of memberNames) {
        const member = this.peers.members[memberName];
        if (member !== this) {
          collectHandlers(member, this.peers.name);
        }
      }
    }

    // Collect from usesTeams (teams this agent uses as a client)
    for (const team of this.usesTeams) {
      if (team && team.members) {
        const memberNames = Object.keys(team.members);
        for (const memberName of memberNames) {
          const member = team.members[memberName];
          collectHandlers(member, team.name);
        }
      }
    }

    if (capabilities.length === 0) {
      return '';
    }

    let doc = '\nAvailable team member capabilities:\n';
    for (const cap of capabilities) {
      doc += `\n${cap.agent} [${cap.role}]:\n`;
      for (const handler of cap.handlers) {
        doc += `  - ${handler.name}: ${handler.description}\n`;
      }
    }
    doc += '\nTo delegate, use a mapping:\nactionType: delegate\nintent: handler_name\ndata: { ... }\n';

    return doc;
  }

  /**
   * Generate peer capabilities formatted as available actions
   * Returns a string listing delegation actions in the same format as action registry
   */
  async getPeerCapabilitiesAsActions() {
    const capabilities = [];
    const processedAgents = new Set();

    // Helper function to collect handlers from an agent
    const collectHandlers = async (agent, teamName = null) => {
      if (!agent || processedAgents.has(agent.name)) {
        return;
      }
      processedAgents.add(agent.name);

      if (agent.handlers && Object.keys(agent.handlers).length > 0) {
        const handlers = Object.keys(agent.handlers);
        for (const handler of handlers) {
          const agentInfo = teamName ? `${agent.name} (${teamName})` : agent.name;

          // Extract affordance/description from handler
          let description = '';
          let inputParams = '{ ... }';
          let returnType = null;
          const handlerFn = agent.handlers[handler];

          if (handlerFn && handlerFn.__playbook__) {
            const playbook = handlerFn.__playbook__;

            if (process.env.KOI_DEBUG_LLM) {
              console.error(`[CollectHandlers] Found playbook for ${handler}, length: ${playbook.length}`);
            }

            // Use LLM to infer metadata from playbook
            const metadata = await inferActionMetadata(playbook);
            description = metadata.description;
            inputParams = metadata.inputParams;
            returnType = metadata.returnType;

            if (process.env.KOI_DEBUG_LLM) {
              console.error(`[CollectHandlers] Inferred metadata for ${handler}:`, metadata);
            }
          } else if (handlerFn && typeof handlerFn === 'function') {
            // For regular functions, generate description from name
            description = `Handle ${handler} event`;
            inputParams = '{ ... }';
            returnType = '{ "result": "any" }';
          }

          capabilities.push({
            intent: handler,
            agent: agentInfo,
            role: agent.role ? agent.role.name : 'Unknown',
            description: description || `Execute ${handler}`,
            inputParams: inputParams,
            returnType: returnType || '{ "result": "any" }'
          });
        }
      }
    };

    // Collect from peers team (if this agent is a member of a team)
    if (this.peers && this.peers.members) {
      const memberNames = Object.keys(this.peers.members);
      for (const memberName of memberNames) {
        const member = this.peers.members[memberName];
        if (member !== this) {
          await collectHandlers(member, this.peers.name);
        }
      }
    }

    // Collect from usesTeams (teams this agent uses as a client)
    for (const team of this.usesTeams) {
      if (team && team.members) {
        const memberNames = Object.keys(team.members);
        for (const memberName of memberNames) {
          const member = team.members[memberName];
          await collectHandlers(member, team.name);
        }
      }
    }

    if (capabilities.length === 0) {
      return '';
    }

    let doc = '\n\nDelegation actions (to team members):\n';
    for (const cap of capabilities) {
      // Build delegation description with inferred metadata
      doc += `- { actionType: delegate, intent: ${cap.intent}, data: ${cap.inputParams} } - ${cap.description} → Returns: ${cap.returnType} (Delegate to ${cap.agent} [${cap.role}])\n`;
    }

    return doc;
  }

  /**
   * Check if action can be executed directly with LLM
   */
  canExecuteDirectly(action) {
    // Has inline playbook
    if (action.playbook) return true;

    // Explicit LLM task
    if (action.type === 'llm_task') return true;

    // Simple state operations
    if (action.type === 'update_state' || action.type === 'return') return true;

    // If it's a very simple task description, LLM can handle it
    const intent = action.intent || action.description || '';
    // An explicit `agent::capability` intent that reached here did NOT resolve
    // to any handler / skill / team member upstream. Letting it "execute
    // directly" drops it into the LLM-execute fallback, which fabricates a
    // result (e.g. "published to X" when nothing ran). The model named a
    // specific target that doesn't exist — fail cleanly so the parent retries
    // with a real approach (activate the skill, run the actual tool/shell).
    if (intent.includes('::')) return false;
    if (intent.length < 100 && !action.requiresExternalAgent) {
      return true;
    }

    return false;
  }

  /**
   * Execute action directly with LLM
   */
  async executeDirectly(action, context) {
    // Check if this is a registered action with an executor.
    // The LLM almost always emits `{actionType:"direct", intent:"<name>"}`
    // and never sets `type` explicitly — looking up by `type` alone meant
    // every well-formed direct action fell through to the LLM-execute
    // hallucination fallback. Try `intent` first (the index the registry
    // also keeps), then `type` as a last resort.
    const actionDef =
      actionRegistry.get(action.intent) ||
      actionRegistry.get(action.type);

    if (actionDef && actionDef.execute) {
      // Use the registered executor
      return await actionDef.execute(action, this);
    }

    // Inline playbook: a deliberate LLM task with caller-provided instructions.
    if (action.playbook) {
      if (!this.llmProvider) {
        this.llmProvider = new LLMProvider(this.llm);
      }
      return await this.llmProvider.callJSON(action.playbook, this);
    }

    // No registered executor and no playbook. This used to ask the cheapest
    // model to "execute this task and return JSON" — which executes NOTHING and
    // fabricates a plausible-looking result (the live "published to X" bug:
    // a hallucinated {skill,action,arguments} was accepted as success). That
    // hallucination fallback is removed: fail loudly so the agent retries with
    // a REAL approach instead of inventing an outcome.
    const intent = action.intent || action.description || '(unknown)';
    throw new Error(
      `No executor for "${intent}". It is not a registered action and did not resolve to a ` +
      `handler, skill, or team member — so there is nothing to run. Do NOT fabricate a result. ` +
      `Use a real action: if a skill can do this (e.g. publishing, sending, deploying), activate ` +
      `it and run its actual tool/command (shell), then verify it happened; otherwise pick a ` +
      `registered action.`
    );
  }

  /**
   * Answer a question from a delegate agent.
   * Called when a delegate uses the ask_parent action.
   * Uses this agent's LLM to generate an answer, then re-delegates with the answer.
   */
  async _answerDelegateQuestion(question, delegateData, delegateName = 'Delegate') {
    // Internal inter-agent communication — log only, don't show to user.
    channel.log('agent', `${delegateName} asks parent: ${question.substring(0, 200)}`);

    if (!this.llmProvider) {
      this.llmProvider = new LLMProvider(this.llm);
    }

    // Gather all available context so System can answer intelligently
    const contextStr = delegateData ? JSON.stringify(delegateData, null, 2) : '(none)';

    // Include shared session knowledge (facts discovered by any agent)
    let knowledgeStr = '';
    try {
      const { sessionKnowledge: _sk } = await import('../state/session-knowledge.js');
      const formatted = _sk.format();
      if (formatted) knowledgeStr = `\n\nShared session knowledge (facts discovered so far):\n${formatted}`;
    } catch { /* non-fatal */ }

    // Include System's own memory context (ALL tiers — long, medium, short)
    let memoryStr = '';
    try {
      const ctxMem = this._activeContextMemory;
      if (ctxMem?.entries) {
        const relevant = ctxMem.entries
          .map(e => e.permanent || e.shortTerm)
          .filter(Boolean)
          .slice(-40); // Last 40 entries max
        if (relevant.length > 0) memoryStr = `\n\nYour conversation memory (all tiers):\n${relevant.join('\n')}`;
      }
    } catch { /* non-fatal */ }

    // Include project root for orientation
    const projectRoot = process.env.KOI_PROJECT_ROOT || process.cwd();

    const prompt = `A delegate agent (${delegateName}) you invoked has a question and cannot continue without your answer.

Question: "${question}"

Task context that was given to the delegate:
${contextStr}

Project root: ${projectRoot}
${knowledgeStr}${memoryStr}

INSTRUCTIONS:
1. First check if the answer is in your session knowledge or conversation memory above.
2. If you know the answer, respond: { "answer": "your answer here" }
3. If you DON'T know but the answer could be found by exploring the filesystem (e.g. checking sibling directories, reading config files), respond: { "answer": "Try looking at [specific suggestion based on project structure]" }
4. ONLY if the answer requires information that truly only the user knows (credentials, business decisions, external service details), respond: { "askUser": true, "question": "clear, specific question for the user" }

CRITICAL — NEVER escalate to the user for these (the delegate MUST handle them itself):
- Command errors (exit code != 0, connection refused, timeouts, missing packages, etc.) → Tell the delegate to diagnose and fix the error itself
- Technical problems that the delegate has the tools to solve → Tell the delegate to investigate and fix
- Missing files or dependencies → Tell the delegate to install/create them
- Questions about how to implement something → Tell the delegate to explore the codebase and figure it out

The user should ONLY be asked for things that are impossible to discover programmatically: passwords, API keys, business decisions, personal preferences, account credentials.

Be specific and concise. Never ask the user for things you or the delegate can discover by exploring.`;

    const response = await this.llmProvider.callJSON(prompt, this);

    // If the parent says "ask the user", use prompt_user style (not chat bubble)
    if (response?.askUser === true) {
      const userQuestion = response.question || question;
      channel.clearProgress();
      // Show context: which agent is asking and what task it's working on
      const taskDesc = delegateData?.description || delegateData?.userRequest || delegateData?.goal || '';
      const _ws = globalThis.__koiStrings || {};
      const _workingOn = _ws.workingOn || 'working on';
      const _needsInput = _ws.needsYourInput || 'needs your input';
      const taskHint = taskDesc ? ` \x1b[2m(${_workingOn}: ${taskDesc.substring(0, 120)}${taskDesc.length > 120 ? '…' : ''})\x1b[0m` : '';
      channel.print(`\x1b[1m${delegateName}\x1b[0m ${_needsInput}${taskHint}:`);
      channel.print(userQuestion);
      const cliInput = (await import('../io/channel.js')).channel.prompt;
      const userAnswer = await cliInput('❯ ');
      return typeof userAnswer === 'string' ? userAnswer : (userAnswer?.text ?? String(userAnswer ?? ''));
    }

    const rawAnswer = response?.answer ?? response;
    const answer = (rawAnswer !== null && typeof rawAnswer === 'object')
      ? JSON.stringify(rawAnswer)
      : String(rawAnswer ?? '');

    // If the parent's answer is empty/useless, escalate to the user as fallback
    if (!answer || answer === '""' || answer === 'null' || answer === '{}') {
      channel.log('agent', `${this.name}: Empty answer for delegate question — escalating to user`);
      channel.clearProgress();
      channel.print(`\x1b[1m${delegateName}\x1b[0m asks: ${question}`);
      const cliInput = (await import('../io/channel.js')).channel.prompt;
      const userAnswer = await cliInput('❯ ');
      return typeof userAnswer === 'string' ? userAnswer : (userAnswer?.text ?? String(userAnswer ?? ''));
    }

    // Internal inter-agent communication — log only, never show to user.
    channel.log('agent', `${this.name} responds to ${delegateName}: ${answer.substring(0, 200)}`);
    return answer;
  }

  /**
   * Find a skill that matches the given intent
   */
  findMatchingSkill(intent) {
    if (!this.skills || this.skills.length === 0) {
      return null;
    }

    if (!intent || typeof intent !== 'string') {
      return null;
    }

    const intentLower = intent.toLowerCase();

    // Try exact or partial match
    for (const skill of this.skills) {
      const skillLower = skill.toLowerCase();

      if (intentLower.includes(skillLower) || skillLower.includes(intentLower)) {
        return skill;
      }
    }

    // Try keyword matching
    const keywords = intentLower.split(/\s+/);

    for (const skill of this.skills) {
      const skillLower = skill.toLowerCase();

      for (const keyword of keywords) {
        if (keyword.length > 3 && skillLower.includes(keyword)) {
          return skill;
        }
      }
    }

    return null;
  }

  /**
   * Execute legacy action (fallback for actions without executors)
   * This should rarely be used now - most actions have executors
   */
  async executeLegacyAction(action) {
    throw new Error(`Action type "${action.type}" has no executor registered and no legacy handler`);
  }

  async callSkill(skillName, functionNameOrInput, inputOrUndefined) {
    if (!this.skills.includes(skillName)) {
      throw new Error(`Agent ${this.name} does not have skill: ${skillName}`);
    }

    // Support two calling conventions:
    // 1. callSkill(skillName, functionName, input) - call specific function
    // 2. callSkill(skillName, input) - legacy: find matching function by intent
    let functionName, input;

    if (inputOrUndefined !== undefined) {
      // Convention 1: explicit function name
      functionName = functionNameOrInput;
      input = inputOrUndefined;
    } else {
      // Convention 2: auto-select function (legacy)
      input = functionNameOrInput;

      // Try to find a matching function using skill selector
      // For now, we'll just use the first available function
      const skillFunctions = globalThis.SkillRegistry?.getAll(skillName);
      if (!skillFunctions || Object.keys(skillFunctions).length === 0) {
        throw new Error(`No functions found in skill: ${skillName}`);
      }

      functionName = Object.keys(skillFunctions)[0];
    }

    // Get the function from SkillRegistry
    const skillFunction = globalThis.SkillRegistry?.get(skillName, functionName);

    if (!skillFunction) {
      throw new Error(`Function ${functionName} not found in skill ${skillName}`);
    }

    // Execute the skill function
    try {
      const result = await skillFunction.fn(input);
      return result;
    } catch (error) {
      throw new Error(`Skill ${skillName}.${functionName} failed: ${error.message}`);
    }
  }

  /**
   * Get available skill functions for tool calling
   * Returns an array of { name, fn, description } for each available function
   */
  getSkillFunctions() {
    const functions = [];

    // Access SkillRegistry from global scope (set by transpiled code)
    if (typeof globalThis.SkillRegistry !== 'undefined') {
      for (const skillName of this.skills) {
        const skillFunctions = globalThis.SkillRegistry.getAll(skillName);
        for (const [funcName, { fn, metadata }] of Object.entries(skillFunctions)) {
          functions.push({
            name: funcName,
            fn,
            description: metadata.affordance || `Function from ${skillName} skill`
          });
        }
      }
    }

    return functions;
  }

  /**
   * Get MCP tool summaries for system prompt generation.
   * Returns tool info from all MCP servers this agent has access to.
   */
  getMCPToolsSummary() {
    const mcpRegistry = globalThis.mcpRegistry;
    if (!mcpRegistry) return [];

    const summaries = [];
    const seen = new Set();

    const makeSummary = (mcpName, client) => ({
      name: mcpName,
      description: client.description || '',
      lazy: client.lazy !== false,
      tools: client.tools.map(t => ({
        name: t.name,
        description: t.description || '',
        inputSchema: t.inputSchema
      }))
    });

    // Agent-specific MCPs (declared with `uses mcp`). The stdio and http
    // clients expose readiness via `initialized`, not `connected` — the
    // earlier `client.connected` check was always falsy, which is why
    // the AVAILABLE MCP SERVERS section never rendered even after a
    // successful handshake.
    const _ready = (c) => !!c && (c.initialized || c.connected);
    for (const mcpName of this.usesMCPNames) {
      const client = mcpRegistry.get(mcpName);
      if (_ready(client) && client.tools.length > 0) {
        seen.add(mcpName);
        summaries.push(makeSummary(mcpName, client));
      }
    }

    // Global MCPs (from .mcp.json / KOI_GLOBAL_MCP_SERVERS / plugin mcp.json)
    // — available to all agents.
    for (const [mcpName, client] of mcpRegistry.entries()) {
      if (!seen.has(mcpName) && mcpRegistry.isGlobal(mcpName) && _ready(client) && client.tools.length > 0) {
        summaries.push(makeSummary(mcpName, client));
      }
    }

    return summaries;
  }

  toString() {
    return `Agent(${this.name}:${this.role.name})`;
  }
}
