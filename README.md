# cmd-mod-keep-going

Safety net for [Command Code](https://commandcode.ai) models that end a turn after only narrating the next step ("Continuing — now I'll check X…") without emitting any tool call. The harness treats a tool-less reply as "done", so the work never happens and you have to type "continue".

This mod watches `run_end`. When a run stops cleanly whose final text is narration-shaped (a continuation opener + a future-tense next step, no question, not a summary), it re-queues a short continuation nudge so the model acts in the same session. Capped at 3 nudges per user turn, debounced, and never fires twice for one run.

```text
⠶ Continuing — duck flag is in. Now I'm adding the pause/resume controls…
   (model stops — no tool call)
→ mod detects the narration-only stop and nudges:
  "You ended your turn right after saying you were about to do something…"
→ model makes the edit instead of stopping
```

## Features

- **Narration-only detection**: conservative patterns — starts with a continuation word, mentions a concrete next step (check/read/fix/edit/verify…), and excludes questions, summaries, and "done" finals.
- **Capped + debounced**: max 3 retries per user turn, 1.5s debounce, one nudge per run.
- **Opt-out**: run with `--mod-option disabled=true` (or set the flag) to disable entirely.
- **Zero dependencies**: pure observer using `cmd.on` + `cmd.queueMessage`/`sendUserMessage`.

## Installation

```bash
cmd mods add Sandeep2062/cmd-mod-keep-going -g
```

Or from a local checkout:

```bash
cmd mods add /path/to/cmd-mod-keep-going -g
```

## Verification

```bash
cmd mods list
cmd mods inspect cmd-mod-keep-going
```

## License

Licensed under the [Creative Commons Attribution-NonCommercial 4.0 International License (CC BY-NC 4.0)](LICENSE).

- **No commercial use** — you may not use this project, or any fork or derivative of it, for commercial purposes.
- **Credit required** — if you fork, reuse, or redistribute it (or any part of it), you must credit **Sandeep Khadka** ([@Sandeep2062](https://github.com/Sandeep2062)) and link back to this repository.
- **Indicate changes** — note if you modified the original.

See [LICENSE](LICENSE) for the full text.
