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
// Finished/handoff vocabulary means "I am done" — but only as a leading
// state or a standalone verdict. "wiring is done, now I'll verify…" uses
// "done" as preamble; the guard must not veto the narration tail.
const FINISHED_LEAD = new RegExp(`^\\W*(done|all (done|set)|finished(\\.|!)|complete[d]?[.:!]|that'?s (it|all))`, 'i');
const FINISHED = new RegExp(`\\b(all set|let me know|would you like|shall i|do you want|here${APOS}s (the|what|a)|summary\\b.*\\b(is|was)\\b|work(ed)? for|that'?s (it|all))`, 'i');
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
const NARRATION_START = new RegExp(`^\\W*(continuing|resuming|picking up|back to it|let me(?:\\s+(now|check|verify|first))?|i${APOS}ll|i will|now i|next,? i|first,? i|going to|about to|sure,? let|ok(ay)?,? (now )?(i${APOS}ll|let me)|alright,? (now )?(i${APOS}ll|let me)|applying|adding|checking|verifying|restoring|fixing|updating|creating|pulling|extracting|comparing|inspecting|wiring|finishing)`, 'i');
// The step verb must be a SECOND verb after the opener — the opener's own
// participle ("Checking…") must not double as the step, or plain reports
// ("Checking the config gave high effort") would falsely fire.
const NARRATION_STEP = new RegExp(`\\b(i${APOS}ll|i will|let me|now i${APOS}ll|next i${APOS}ll|going to|about to|now i${APOS}m|now)\\b[^.\\n]{0,90}\\b(check|read|open|verify|test|run|fix|edit|add|update|create|write|look|inspect|pull|extract|compare|restore|apply|wire|finish|start|continue|stop|mark|make|set|put|turn|bring|switch|hook|enable|disable|pause|resume|play|load|build|remove|replace|adjust|tweak)\\b`, 'i');
const NARRATION_CONTINUOUS = /\bnow(?:\s+i(?:'m|’m))?\s+(adding|checking|verifying|restoring|fixing|updating|creating|editing|pulling|extracting|comparing|looking|writing|running|marking)\b/i;
const NARRATION_GERUND_START = /^\W*(applying|adding|checking|verifying|restoring|fixing|updating|creating|pulling|extracting|comparing|inspecting|wiring|finishing)\b/i;

// --- layer 3: short-status fallback ----------------------------------------------
// Short + continuation opener + zero completed-action verbs = status line,
// whatever verb phrasing it uses. Catches novel narrations patterns miss.
const SHORT_STATUS_MAX = 600;
const CONTINUATION_OPENER = /^\W*(continuing|continuation|resuming|picking up|back to it|next up|up next|now|ok(ay)?[,.:!]?\s+(now\s+)?|alright[,.:!]?\s+|so[,.:!]?\s+|great[,.:!]?\s+|perfect[,.:!]?\s+|let me|i'?ll|i will|first[,.:!]?\s+)/i;
// Gerund + second action (layer 4b): "Fixing that indent, restoring CRLF,
// and verifying…" / "now capturing screenshots…". The second verb (or a
// leading "now") is what separates narration from a bare report opener
// ("Checking the config gave high effort" — one verb, no "now", no second).
const GERUND_VERBS = 'fixing|checking|verifying|adding|capturing|restoring|updating|creating|editing|pulling|extracting|comparing|inspecting|wiring|finishing|running|testing|writing|reading|looking|marking|syncing|normali[sz]ing|guard\\w*|removing|tidying|cleaning|polishing|refactoring|renaming|moving|deleting|inserting|appending|replacing|adjusting|tweaking|enabling|disabling|hooking|switching|loading|saving|building|generating|rendering|drawing|measuring|aligning|positioning|resizing|scrolling|navigating|opening|closing|importing|exporting';
// Generic -ing counter: any *ing word counts as an action verb except a
// small stoplist of non-action uses. This ends verb-whack-a-mole — novel
// verbs ("normalizing", "tidying") fire without a pattern update.
const ING_STOPLIST = new Set(['thing', 'something', 'anything', 'nothing', 'everything', 'during', 'being', 'going', 'coming', 'morning', 'evening', 'string', 'spring', 'king', 'ring', 'bring', 'meaning', 'feeling', 'setting', 'meeting', 'following', 'including', 'concerning', 'regarding', 'according', 'existing', 'remaining', 'outstanding', 'corresponding', 'interesting', 'surprising', 'amazing']);
function countGerunds(text) {
  const words = text.toLowerCase().match(/[a-z][a-z'-]*ing\b/g) || [];
  return words.filter((w) => !ING_STOPLIST.has(w.replace(/^-+/, ''))).length;
}
const SECOND_GERUND = new RegExp(`\\b(${GERUND_VERBS})\\b|\\bbefore i (start|begin)\\b|\\bnow\\s+(${GERUND_VERBS})\\b`, 'i');
const GERUND_ACTION = new RegExp(`^\\W*(?:[^.\\n]{0,40}?\\b(?:now\\s+)?)?(${GERUND_VERBS})\\b[^.\\n]{0,120}(${GERUND_VERBS}|before i (?:start|begin))`, 'i');
// "now <gerund> <object>": the action is imminent (mid-text results preamble
// allowed). Base-form second verbs allowed ("…to verify alignment.").
const NOW_GERUND = new RegExp(`\\bnow\\s+(${GERUND_VERBS})\\b[^.\\n]{0,90}\\b(check|verify|test|run|fix|edit|add|update|create|write|look|inspect|pull|extract|compare|restore|apply|wire|captur\\w*|screenshot\\w*|alignment|playback|indent|lines?|spots?|files?|styles?|theme|layout|header|sidebar|dialogs?|panels?)\\b`, 'i');
// Present-participle narration with NO opener: "Re-running the check now",
// "Verifying playback…", "Updating the docs…". The free model loves these.
// A finished report never starts with a bare gerund + object like this
// ("Verifying complete" would be caught by FINISHED first; "Checking the
// config gave high" is a report — guarded by requiring an imminent marker
// (now/next/first/then) OR a short single-sentence status shape.
const PARTICIPLE_START = /^\W*(re-?running|running|verifying|checking|updating|fixing|adding|applying|restoring|creating|editing|pulling|extracting|comparing|inspecting|wiring|finishing|testing|building|loading|starting|stopping|marking|writing|reading|opening|looking|syncing|double-?checking)\b/i;
// Marker may sit anywhere ("…player now — ducking…", "…verification now."),
// not only at the end. Reports like "Checking the config gave high effort"
// carry none of these words, so they stay quiet.
const IMMINENT_MARKER = /\b(now|next|first|then)\b/i;

// --- layer 5: tail-sentence narration ------------------------------------------
// Diagnosis-first finals end with the next step: "…Let me check the gate…",
// "…I'm checking the pool next…". The last one or two sentences carry the
// narration even though the text as a whole starts with findings. Reports
// whose final sentence is a result ("…without errors.") never match.
const TAIL_STEP = new RegExp(`\\b(let me|i${APOS}ll|i will|i${APOS}m|now i${APOS}m|next i${APOS}ll)\\b[^.\\n]{0,90}\\b(check|inspect|look|read|open|trace|verify|test|run|fix|edit|add|update|create|write|pull|extract|compare|restore|apply|wire|finish|start|continue|stop|mark|make|set|put|turn|bring|switch|hook|enable|pause|resume|play|load|build|remove|replace|adjust|tweak)\\b`, 'i');
// Present-continuous next step anywhere: "I'm checking … next", "Now I'm verifying…"
const TAIL_CONTINUOUS = new RegExp(`\\bi${APOS}m\\s+(checking|verifying|adding|restoring|fixing|updating|creating|editing|pulling|extracting|comparing|looking|writing|running|marking|tracing|inspecting)\\b`, 'i');

function tailSentences(t) {
  const parts = t.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  return parts.slice(-2).join(' ');
}

function isNarrationOnlyFinal(text) {
  if (typeof text !== 'string') return false;
  let t = text.trim();
  if (!t) return false;
  if (t.length > 1600) return false; // long finals are answers, not status lines
  if (t.includes('?')) return false; // a question is a legitimate stop

  const stripped = stripLeadingCompletedClause(t);
  const work = stripped !== t ? stripped.trim() : t;

  // Completed reports never fire (judged on the stripped tail when present).
  // Exception: a diagnosis/preamble followed by a narration tail — the tail
  // decides. Only veto when the WHOLE text is a completed report (no tail
  // narration step present). The tail test borrows layer 4c's action-list
  // logic so "Applied the fixes — now re-running…" still fires.
  const tail = tailSentences(work);
  const tailIsNarration = TAIL_STEP.test(tail) || TAIL_CONTINUOUS.test(tail) ||
    /\bnow\s+(re-?running|running|verifying|checking|capturing|testing)\b/i.test(tail) ||
    /\bi(?:'m|’m| am)\s+(guarding|removing|fixing|checking|verifying|adding|restoring|updating|creating|editing|pulling|extracting|comparing|inspecting|wiring|finishing|running|testing)\b/i.test(tail);
  if (COMPLETED_ACTION.test(work) && !tailIsNarration) return false;
  if (FINISHED_LEAD.test(work)) return false;
  if (FINISHED.test(work) && !tailIsNarration) return false;

  // Layer 2: explicit narration patterns on the (possibly stripped) text.
  // The bare-gerund layer additionally needs an imminent marker: "Applying
  // the player now" is narration, "Checking the config gave high effort"
  // (a report) is not.
  if (NARRATION_CONTINUOUS.test(work)) return true;
  // Generic -ing opener: any action gerund at the start ("Normalizing…",
  // "Tidying…") with ≥1 further action gerund anywhere = narration list.
  // Reports ("Checking the config gave…") have exactly one and no second.
  const opensWithGerund = /^\W*[a-z][a-z'-]*ing\b/i.test(work);
  if (opensWithGerund && countGerunds(work) >= 2) return true;
  if (NARRATION_GERUND_START.test(work) && IMMINENT_MARKER.test(work)) return true;
  if (NARRATION_START.test(work) && NARRATION_STEP.test(work)) return true;

  // "Re-running <something>…" with no marker: imminent by construction
  // (a bare gerund-only status line about repeating earlier work).
  if (/^\W*re-?running\b[^.\n]{0,90}\b(pass|check|verification|suite|test|build|screenshots?|playback|flow)\b/i.test(work) && !COMPLETED_ACTION.test(work)) return true;

  // Layer 3: short status line with a continuation opener and no completed
  // verb anywhere — narration even with an unrecognised verb.
  if (work.length <= SHORT_STATUS_MAX && CONTINUATION_OPENER.test(work) && !COMPLETED_ACTION.test(work)) return true;

  // Layer 4: bare participle narration carrying an imminent marker
  // ("Re-running the fixed verification … now."). Single short sentence,
  // no completed verb — a status line, not a report. Reports that merely
  // start with a participle ("Checking the config gave high effort.") have
  // no marker and stay quiet.
  if (work.length <= SHORT_STATUS_MAX && PARTICIPLE_START.test(work) && IMMINENT_MARKER.test(work) && !COMPLETED_ACTION.test(work)) return true;

  // Layer 4b: gerund-action narration with no marker at all.
  // "Fixing that indent, restoring CRLF, and verifying…" /
  // "Fixing my checklist … before I start rewriting…" /
  // "All 137 tests pass — now capturing screenshots…".
  // A gerund opening (or "now <gerund>") followed by an action object is a
  // status line; results-first reports ("Checking the config gave…") have
  // no second action verb and no "now <gerund>", so they stay quiet. The
  // completed/finished guards above already ran — this fires only past them.
  const hasGerundAction = GERUND_ACTION.test(work);
  if (hasGerundAction && !COMPLETED_ACTION.test(work)) return true;
  // "… now capturing/verifying/…" mid-text: results preamble + now-gerund.
  // Requires a following action object so plain "now" statements stay quiet.
  if (NOW_GERUND.test(work) && !COMPLETED_ACTION.test(work)) return true;

  // Layer 4c: findings-first action plans.
  // "Found it — … I'm guarding that, removing …, and fixing …" /
  // "Final cleanup: removing …, checking …, and re-running …" /
  // "Applied the fixes — now re-running the pass …".
  // An action list (≥2 gerunds, or I'm + gerund) AFTER a finding clause is
  // narration of imminent work. Reports state results, not to-do lists.
  // The finding strip must not cut mid-clause: split on sentence boundaries
  // and take everything after the FIRST sentence as the candidate tail.
  const sentences = work.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const afterFinding = sentences.length > 1 ? sentences.slice(1).join(' ') : work;
  const actionList = countGerunds(afterFinding);
  const tailNarration4c =
    actionList >= 2 ||
    /\bi(?:'m|’m| am)\s+(guarding|removing|fixing|checking|verifying|adding|restoring|updating|creating|editing|pulling|extracting|comparing|inspecting|wiring|finishing|running|testing)\b/i.test(afterFinding) ||
    (/^\W*(final cleanup|final pass|next steps?|remaining work)[:—-]/i.test(work) && actionList >= 1) ||
    /\bnow\s+(re-?running|running|verifying|checking|capturing|testing)\b/i.test(afterFinding);
  if (tailNarration4c) return true;

  // Layer 5: diagnosis-first finals — narration lives in the tail sentences.
  if (tailIsNarration) return true;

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

  // Stuck-loop guard: when the model answers a nudge with the SAME narration
  // line again, nudging forever just spins (observed live: identical
  // "Reproducing the extraction…" finals alternating with nudges). Track
  // recent narration texts; if the new one is near-identical to the last
  // nudged one, stop nudging until the user speaks or a different task line
  // appears. Also hard-cap nudges per session-minute so a loop can never
  // burn free quota endlessly.
  let lastNudgedText = '';
  let nudgeTimestamps = [];

  function normText(s) {
    return (typeof s === 'string' ? s : '')
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  function similar(a, b) {
    const na = normText(a), nb = normText(b);
    if (!na || !nb) return false;
    if (na === nb) return true;
    const sa = new Set(na.split(' ')), sb = new Set(nb.split(' '));
    let inter = 0;
    for (const w of sa) if (sb.has(w)) inter++;
    const union = sa.size + sb.size - inter;
    // Reworded-same-line variants score ~0.47+ (word swaps like
    // field→clipped, end-to-end→against the live server); genuinely
    // different steps score <0.2. 0.4 separates them with margin.
    return union > 0 && inter / union >= 0.4;
  }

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

      // Stuck? Same/similar narration as the last nudge → don't re-nudge.
      if (lastNudgedText && similar(text, lastNudgedText)) return;
      // Rate cap: at most 6 nudges per rolling minute, session-wide.
      const now = Date.now();
      nudgeTimestamps = nudgeTimestamps.filter((t) => now - t < 60000);
      if (nudgeTimestamps.length >= 6) return;

      // Debounce only duplicate emissions within the SAME run (same
      // nudgedForRun cycle); across runs the stuck/rate guards decide.
      if (nudgedForRun) return;
      lastNudgeAt = now;
      nudgedForRun = true;
      retriesThisRun += 1;
      lastNudgedText = text;
      nudgeTimestamps.push(now);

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
    lastNudgedText = '';
    nudgeTimestamps = [];
  });

  cmd.on('session_shutdown', () => {
    resetRunState();
  });
}

export { isNarrationOnlyFinal, MAX_RETRIES_PER_USER_TURN };
