# Rex subagents

Adds a `rex_subagent` tool that delegates a task to a fresh pi session running in its own Rex tab.

## How it works

1. The parent creates a run directory in `$TMPDIR/pi-rex-subagents/` and opens a background tab with
   `rex window new -s ${REX_SESSION:-$REX_BLOCK} <label> -- pi --rex-subagent <run-dir> --name <label> -- <task>`.
2. The child loads the same extension. The `--rex-subagent` flag makes it read `<run-dir>/config.json`, apply the
   agent type's prompt, add a system-prompt section describing its role, skip registering `rex_subagent` unless the
   agent allows spawning, and record the current tool call in `<run-dir>/activity`.
3. When the child settles (not when the user aborts it), it writes its final assistant message to
   `<run-dir>/result.json` and quits unless `keep_open` is set.
4. The parent polls the run directory, streams the activity line as progress, and returns the report.
   It also runs `rex wait` on the pane, so a child that exits without reporting fails the call and includes
   the terminal's last lines.

Pressing Escape in the parent closes the subagent's tab. Pressing Escape in the child only interrupts it, so you can
steer it from its tab. The child reports after its next run finishes.

## Agent types

The model picks an agent type with the `agent` parameter. Types load from `~/.pi/agent/agents/*.md` and, in trusted
projects, `.pi/agents/*.md`. A project agent overrides a user agent with the same name. The tool description lists
each type's name, description, tools, model and thinking level, and the `agent` parameter only accepts those names.
Types load at session start, so run `/reload` after adding one.

```markdown
---
name: scout
description: Quickly investigates a codebase and reports relevant findings
tools: read,bash
thinking: low
model: anthropic/claude-haiku-*
spawning: false
auto-exit: true
system-prompt: replace
---
You are a codebase research agent. ...
```

| Field | Effect |
| --- | --- |
| `name` | Agent type name. Default: the filename. |
| `description` | Shown to the parent model when it chooses a type. |
| `tools`, `model`, `thinking` | Defaults for the child. Explicit tool parameters override them; task sizing overrides `model` and `thinking`. `model` may be a family like `anthropic/claude-sonnet-*`. |
| `system-prompt` | `append` (default) adds the body as an `<agent>` section. `replace` replaces pi's default preamble, tools list and rules. |
| `spawning` | `true` lets the child call `rex_subagent` itself. Default: `false`. |
| `auto-exit` | `false` keeps the child's tab open after it reports. Default: `true`. |
| `disabled` | `true` hides the agent. |

## Parameters

| Name | Description |
| --- | --- |
| `task` | Self-contained instructions. The subagent does not see the parent conversation. |
| `agent` | Agent type. Omit for a general-purpose subagent. |
| `name` | Tab label, slugged. Default: `<agent or subagent>-<id>`. |
| `cwd` | Working directory. Default: the parent's cwd. |
| `model`, `thinking` | Default: picked by [task sizing](#task-sizing), then the agent's values, then the parent's current model and thinking level. |
| `tools` | Tool allowlist passed to `--tools`. Default: the agent's tools. |
| `keep_open` | Leave the child running in its tab after it reports. Default: the inverse of the agent's `auto-exit`. |
| `background` | Return right after the tab opens instead of waiting for the report. Default: `false`. |

Run several `rex_subagent` calls in one assistant message to run subagents in parallel.

## Background subagents

With `background: true` the call returns as soon as the tab opens, so the parent can keep working. When the child
reports, its result is injected as a `rex-subagent-result` message (steered into the current run, or starting a new
turn if the parent is idle). The footer shows how many are still running.

To block on them, the parent calls `rex_subagent_wait`:

| Name | Description |
| --- | --- |
| `names` | Labels to wait for. Default: every background subagent that has not reported yet. |
| `any` | Return as soon as one finishes. Default: wait for all. |
| `timeout_seconds` | Stop waiting after this long and list the ones still running. `0` just checks status. |

Reports returned by `rex_subagent_wait` are not delivered again as messages. Pressing Escape stops the wait but not
the subagents; any report that finished meanwhile is delivered as a message. Background subagents are not cancelled
with the parent's Escape — close their tabs to stop them. Their watchers stop when the parent session ends or reloads.
A spawning child does not report to its own parent while it still has background subagents pending.

## Task sizing

When a call leaves `model` or `thinking` unset, the parent asks a decision model (a `classifier`, default
`typesafe/jev-latest`, else the first available one) three questions about the task and the agent's role, in one
request:

- **Size** (score): `small`, `medium` or `large`. It judges scope only: files, steps and how much must be read.
- **Difficulty** (score): `mechanical`, `routine`, `tricky` or `hard`. It judges how hard each step is to get right,
  not how much work there is, so a fifty-file rename that follows one pattern is mechanical. Both questions are told
  to ignore wording about importance or care, so "be careful, this is production" does not upgrade the model.
- **Review** (yes/no) sends reviews, audits and critiques of existing work to the top rung whatever their size.
  Acting on review feedback is not a review. The answer counts as yes at a probability of 0.7 or more.

Each score rounds to the nearest level, and `grid[difficulty][size]` picks a rung and a thinking level:

| Difficulty \ size | small | medium | large |
| --- | --- | --- | --- |
| mechanical | cheap, low | cheap, low | mid, low |
| routine | cheap, medium | mid, medium | mid, high |
| tricky | top, medium | top, medium | top, medium |
| hard | top, high | top, high | top, high |

The mode's ladder turns the rung into a model:

| Rung | `claude` (default) | `openai` | `mixed` |
| --- | --- | --- | --- |
| cheap | `claude-haiku-*` | `gpt-*-luna` | `gpt-*-luna` |
| mid | `claude-sonnet-*` | `gpt-*-sol` | `claude-sonnet-*` |
| top | `claude-opus-*` | `gpt-*-astra` | `claude-opus-*` |

A review keeps its cell's thinking level but moves to the top rung. `thinkingRanges` then clamps the chosen
thinking level per model or family; by default `claude-opus-*` stays between `medium` and `high`. A `thinking`
passed in the call is never clamped.

A selection overrides the agent's `model` and `thinking`; those become fallbacks. Sizing falls back to them when no
decision model is available, the request errors or takes longer than `timeoutMs`, either score is missing or its confidence is
below `minConfidence`, or the chosen model has no credentials. If the fallback model's provider is not used by the
mode (say, a Claude agent default in `openai` mode), the `fallback` cell (`mid`, `medium`) is used instead. The result and progress
line show the choice and why, e.g. `auto: small, tricky, review (90%)`, `defaults: no classifier available` or
`openai fallback: mid; timeout`.

Every spawn appends a line to `~/.pi/agent/rex-subagent-decisions.jsonl`: time, cwd, mode, agent, the task (first
4000 characters) and its length, the raw scores, and the chosen model, thinking level and note. Use it to tune the
descriptions against real tasks. Set `"log": false` to turn it off.

## Modes

The mode decides which models sizing may choose from: `claude` (default), `openai` or `mixed`. Set it per session:

- `/subagent-mode openai` (no argument opens a picker). It is saved in the session, so resuming keeps it.
- `pi --subagent-mode mixed` at startup, which wins over a saved choice.
- `defaultMode` in `~/.pi/agent/rex-subagent.json` for sessions that set neither.

The footer shows the current mode. Subagents inherit their parent's mode. A `model` passed in the call is always used,
whatever the mode.

## Staying current

Anywhere a model is named (ladders, agent `model:` frontmatter, the `model` parameter) you can give a family with `*`
in place of the version, like `anthropic/claude-opus-*` or `openai-codex/gpt-*-sol`. It resolves at spawn time to the
highest version among models with working credentials, comparing versions numerically and skipping dated snapshots
such as `claude-opus-4-5-20251101`. A new release is used as soon as pi's model catalog lists it (`pi update`); nothing
in this extension or the agent files needs editing. Pin an exact ID when you want to stay on a version.

## Configuration

Override any of the above in `~/.pi/agent/rex-subagent.json`. Top-level keys replace the defaults. `sizes`,
`difficulties`, `ladders`, `grid` and `fallback` are checked together: the grid needs one row per difficulty and
one cell per size, and every rung it names must exist in all three ladders. If any of them is invalid, all five fall
back to the defaults. An override is any yes/no question with a `threshold` and a `rung`.

```json
{
  "enabled": true,
  "defaultMode": "claude",
  "classifier": "typesafe/jev-latest",
  "timeoutMs": 10000,
  "minConfidence": 0,
  "log": true,
  "thinkingRanges": [{ "model": "anthropic/claude-opus-*", "min": "medium", "max": "high" }],
  "ladders": {
    "claude": { "cheap": "anthropic/claude-haiku-*", "mid": "anthropic/claude-sonnet-*", "top": "anthropic/claude-opus-*" },
    "openai": { "cheap": "openai-codex/gpt-*-luna", "mid": "openai-codex/gpt-*-sol", "top": "openai-codex/gpt-*-astra" },
    "mixed": { "cheap": "openai-codex/gpt-*-luna", "mid": "anthropic/claude-sonnet-*", "top": "anthropic/claude-opus-*" }
  },
  "grid": [
    [{ "rung": "cheap", "thinking": "low" }, { "rung": "cheap", "thinking": "low" }, { "rung": "mid", "thinking": "low" }],
    [{ "rung": "cheap", "thinking": "medium" }, { "rung": "mid", "thinking": "medium" }, { "rung": "mid", "thinking": "high" }],
    [{ "rung": "top", "thinking": "medium" }, { "rung": "top", "thinking": "medium" }, { "rung": "top", "thinking": "medium" }],
    [{ "rung": "top", "thinking": "high" }, { "rung": "top", "thinking": "high" }, { "rung": "top", "thinking": "high" }]
  ],
  "fallback": { "rung": "mid", "thinking": "medium" }
}
```

The tool is only registered when `REX_SESSION` or `REX_BLOCK` is set, so it only appears when pi runs inside Rex.

## Tests

```sh
npm test
```
