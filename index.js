// cmd-mod-keep-going
//
// Some models (notably the free ones) sometimes end a turn right after a
// status narration like "Continuing — now I'll check X" without emitting any
// tool call. The harness treats a reply with no tool calls as "done" and the
// work never happens; the user has to type "continue".
//
// This mod watches run_end. When a run stops cleanly (end_turn) whose final
// assistant turn made NO tool calls and whose text reads like a narration of
// imminent work (and the user hasn't opted out), it re-queues a short
// continuation nudge so the model acts in the same session. Retries are
// capped per user turn and the mod never fires twice for one run.
//
// Detection is deliberately conservative: it only fires on narration-shaped
// finals (starts with a continuation word and contains a future-tense next
// step), never on answers, questions, or summaries. Set the mod flag
// `disabled=true` to turn it off entirely.

const MAX_RETRIES_PER_USER_TURN = 3;

// Verbs/patterns that mean "I am about to do X" rather than "here is X".
// Apostrophes may be straight or curly (the free model emits both).
const APOS = "['’]";
const NARRATION_START = new RegExp(`^\\W*(continuing|let me(?:\\s+(now|check|verify|first))?|i${APOS}ll|i will|now i|next,? i|first,? i|going to|about to|sure,? let|ok(ay)?,? (now )?(i${APOS}ll|let me)|alright,? (now )?(i${APOS}ll|let me))`, 'i');
// Future/imminent step: "I'll verify", "let me check", "now I'm adding/checking/restoring…"
const NARRATION_STEP = new RegExp(`\\b(i${APOS}ll|i will|let me|now i${APOS}ll|next i${APOS}ll|going to|about to|now i${APOS}m)\\b[^.\\n]{0,80}\\b(check|read|open|verify|test|run|fix|edit|add(?:ing)?|update|create|write|look|inspect|pull|extract|compare|restore|restoring|apply|wire|finish|start|continue|stop|mark|checking|verifying|adding|make|set|put|turn|bring|switch|hook|enable|disable|pause|resume|play|load|build|remove|replace|adjust|tweak)\\b`, 'i');
// Present-continuous narration with no future marker: "Now I'm adding…",
// "Applying the player now", "Adding the controls".
const NARRATION_CONTINUOUS = /\bnow(?:\s+i(?:'m|’m))?\s+(adding|checking|verifying|restoring|fixing|updating|creating|editing|pulling|extracting|comparing|looking|writing|running|marking)\b/i;
const NARRATION_GERUND_START = /^\W*(applying|adding|checking|verifying|restoring|fixing|updating|creating|pulling|extracting|comparing|inspecting|wiring|finishing)\b/i;
// Past-tense/completed reports that contain those same verbs ("Applied …") must not fire.
const COMPLETED_ACTION = /\b(applied|added|checked|verified|updated|created|fixed|restored|pulled|extracted|compared|edited|wrote)\s+(the|a|an|it|that|this)\b/i;
// A completed-action clause at the START of the text is a report, but one
// mid-text ("…verified byte-identical. Now I'll …") is preamble — only the
// leading clause decides. Strip a leading completed clause before testing.
function stripLeadingCompletedClause(t) {
  const m = t.match(COMPLETED_ACTION);
  if (!m) return t;
  const idx = t.indexOf(m[0]);
  const before = t.slice(0, idx).trim();
  // Leading clause = everything before the completed verb is narration
  // preamble or empty (e.g. "Continuing — the copy verified … . Now I'll …").
  if (/continuing|now|next/i.test(before)) return t.slice(idx + m[0].length);
  return t;
}
// Phrases that mean the model finished or is asking, not narrating.
const FINISHED = new RegExp(`\\b(done|complete[d]?|finished|all set|let me know|would you like|shall i|do you want|here${APOS}s (the|what|a)|summary\\b.*\\b(is|was)\\b)`, 'i');

function isNarrationOnlyFinal(text) {
  if (typeof text !== 'string') return false;
  const t = text.trim();
  if (!t) return false;
  if (t.length > 1200) return false; // long finals are answers, not status lines
  if (t.includes('?')) return false; // a question is a legitimate stop
  if (FINISHED.test(t)) return false;
  const stripped = stripLeadingCompletedClause(t);
  if (stripped !== t) return isNarrationOnlyFinal(stripped);
  if (COMPLETED_ACTION.test(t)) return false;
  if (NARRATION_CONTINUOUS.test(t)) return true;
  if (NARRATION_GERUND_START.test(t)) return true;
  if (!NARRATION_START.test(t)) return false;
  return NARRATION_STEP.test(t);
}

function finalTextOfRunEnd(evt) {
  if (!evt || typeof evt !== 'object') return null;
  if (typeof evt.result?.finalText === 'string') return evt.result.finalText;
  if (typeof evt.finalText === 'string') return evt.finalText;
  return null;
}

function stopReasonOfRunEnd(evt) {
  if (!evt || typeof evt !== 'object') return null;
  if (typeof evt.result?.stopReason === 'string') return evt.result.stopReason;
  if (typeof evt.stopReason === 'string') return evt.stopReason;
  return null;
}

export default function keepGoingMod(cmd) {
  if (!cmd || typeof cmd.on !== 'function') return;

  const enabled = !(typeof cmd.getFlag === 'function' && cmd.getFlag('disabled') === true);

  let retriesThisRun = 0;
  let lastNudgeAt = 0;
  let nudgedForRun = false;

  function resetRunState() {
    retriesThisRun = 0;
    nudgedForRun = false;
  }

  cmd.on('run_start', () => {
    resetRunState();
  });

  cmd.on('run_end', (evt) => {
    try {
      if (!enabled) return;
      const reason = stopReasonOfRunEnd(evt);
      if (reason !== null && reason !== 'end_turn') return;
      if (nudgedForRun) return;
      if (retriesThisRun >= MAX_RETRIES_PER_USER_TURN) return;

      const text = finalTextOfRunEnd(evt);
      if (!isNarrationOnlyFinal(text)) return;

      const now = Date.now();
      if (now - lastNudgeAt < 1500) return; // debounce duplicate run_end emissions
      lastNudgeAt = now;
      nudgedForRun = true;
      retriesThisRun += 1;

      const nudge =
        'You ended your turn right after saying you were about to do something, without doing it. ' +
        'Do it now — make the tool calls or produce the output you described; do not just narrate it.';

      if (typeof cmd.queueMessage === 'function') {
        cmd.queueMessage({ content: nudge, deliverAs: 'steer' });
      } else if (typeof cmd.sendUserMessage === 'function') {
        cmd.sendUserMessage(nudge, { isMeta: true });
      }
    } catch {}
  });

  cmd.on('session_start', () => {
    resetRunState();
    lastNudgeAt = 0;
  });

  cmd.on('session_shutdown', () => {
    resetRunState();
  });
}

export { isNarrationOnlyFinal, MAX_RETRIES_PER_USER_TURN };
