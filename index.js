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
// Detection layers (most robust last):
//   1. completed-report guard — "Applied the fix…", "Done — …" never fire.
//   2. narration patterns — future/continuous/gerund next-step shapes, after
//      stripping a leading completed clause ("…verified. Now I'll …").
//   3. short-status fallback — a short final that starts with a continuation
//      opener and contains NO completed-action verb at all is treated as
//      narration even if no pattern matched. This catches phrasings the
//      patterns don't know yet ("code changes are in. Now I'm verifying…"
//      slips past completed-action guards only because of the preamble).
// Answers, questions, summaries and long finals never fire. Set the mod flag
// `disabled=true` to turn it off entirely.

const MAX_RETRIES_PER_USER_TURN = 3;

// --- layer 1: completed reports -------------------------------------------------
const APOS = "['’]";
// Past-tense completed actions ("Applied the fix", "Added the controls").
// Note: "verified byte-identical" mid-text is preamble, handled by stripping.
const COMPLETED_ACTION = /\b(applied|added|checked|verified|updated|created|fixed|restored|pulled|extracted|compared|edited|wrote|finished|completed)\s+(?:the|a|an|it|that|this|byte-?identical|successfully)\b/i;
// Finished/handoff vocabulary anywhere in a short final means "I am done".
const FINISHED = new RegExp(`\\b(done|all set|let me know|would you like|shall i|do you want|here${APOS}s (the|what|a)|summary\\b.*\\b(is|was)\\b|work(ed)? for|that'?s (it|all))`, 'i');
// A completed clause is only decisive when it leads the text or is the whole
// content. Strip a leading completed/preamble clause so the tail ("Now I'll
// …") is judged on its own merits.
function stripLeadingCompletedClause(t) {
  const m = t.match(COMPLETED_ACTION);
  if (!m) return t;
  const idx = t.indexOf(m[0]);
  const before = t.slice(0, idx).trim();
  if (/continuing|now|next|first|so|ok/i.test(before) || !before) return t.slice(idx + m[0].length);
  return t;
}

// --- layer 2: narration patterns -------------------------------------------------
const NARRATION_START = new RegExp(`^\\W*(continuing|let me(?:\\s+(now|check|verify|first))?|i${APOS}ll|i will|now i|next,? i|first,? i|going to|about to|sure,? let|ok(ay)?,? (now )?(i${APOS}ll|let me)|alright,? (now )?(i${APOS}ll|let me)|applying|adding|checking|verifying|restoring|fixing|updating|creating|pulling|extracting|comparing|inspecting|wiring|finishing)`, 'i');
const NARRATION_STEP = new RegExp(`\\b(i${APOS}ll|i will|let me|now i${APOS}ll|next i${APOS}ll|going to|about to|now i${APOS}m|now)\\b[^.\\n]{0,90}\\b(check|read|open|verify|test|run|fix|edit|add(?:ing)?|update|create|write|look|inspect|pull|extract|compare|restore|restoring|apply|wire|finish|start|continue|stop|mark|checking|verifying|adding|make|set|put|turn|bring|switch|hook|enable|disable|pause|resume|play|load|build|remove|replace|adjust|tweak)\\b`, 'i');
const NARRATION_CONTINUOUS = /\bnow(?:\s+i(?:'m|’m))?\s+(adding|checking|verifying|restoring|fixing|updating|creating|editing|pulling|extracting|comparing|looking|writing|running|marking)\b/i;
const NARRATION_GERUND_START = /^\W*(applying|adding|checking|verifying|restoring|fixing|updating|creating|pulling|extracting|comparing|inspecting|wiring|finishing)\b/i;

// --- layer 3: short-status fallback ----------------------------------------------
// Short + continuation opener + zero completed-action verbs = status line,
// whatever verb phrasing it uses. Catches novel narrations patterns miss.
const SHORT_STATUS_MAX = 600;
const CONTINUATION_OPENER = /^\W*(continuing|continuation|next up|up next|now|ok(ay)?[,.:!]?\s+(now\s+)?|alright[,.:!]?\s+|so[,.:!]?\s+|great[,.:!]?\s+|perfect[,.:!]?\s+|let me|i'?ll|i will|first[,.:!]?\s+)/i;

function isNarrationOnlyFinal(text) {
  if (typeof text !== 'string') return false;
  let t = text.trim();
  if (!t) return false;
  if (t.length > 1200) return false; // long finals are answers, not status lines
  if (t.includes('?')) return false; // a question is a legitimate stop

  const stripped = stripLeadingCompletedClause(t);
  const work = stripped !== t ? stripped.trim() : t;

  // Completed reports never fire (judged on the stripped tail when present).
  if (COMPLETED_ACTION.test(work)) return false;
  if (FINISHED.test(work)) return false;

  // Layer 2: explicit narration patterns on the (possibly stripped) text.
  if (NARRATION_CONTINUOUS.test(work)) return true;
  if (NARRATION_GERUND_START.test(work)) return true;
  if (NARRATION_START.test(work) && NARRATION_STEP.test(work)) return true;

  // Layer 3: short status line with a continuation opener and no completed
  // verb anywhere — narration even with an unrecognised verb.
  if (work.length <= SHORT_STATUS_MAX && CONTINUATION_OPENER.test(work) && !COMPLETED_ACTION.test(work)) return true;

  return false;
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
        'Do it now — make the tool calls or produce the output you described; do not just narrate it. ' +
        'Output ONLY tool calls this turn (plus at most a one-line status). If the task is actually ' +
        'complete, state the final result instead.';

      // Delivery matters: at run_end the run is over, so deliverAs:"steer"
      // queues into a drain that never runs until the user speaks again
      // (observed in session logs: the nudge landed as a "steering" message
      // only after the user's next message). sendUserMessage submits
      // immediately and starts a fresh run — use it first.
      if (typeof cmd.sendUserMessage === 'function') {
        cmd.sendUserMessage(nudge, { isMeta: true });
      } else if (typeof cmd.queueMessage === 'function') {
        cmd.queueMessage({ content: nudge, deliverAs: 'follow-up' });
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
