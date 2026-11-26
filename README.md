# adaptive-effort

A Claude Code mod that picks each turn's reasoning effort with a JEV classifier
(TypeSafe System One) instead of a fixed level, shows the choice in the chat,
and measures the tokens the choice saves.

## What it does

1. When a turn starts, the prompt's first 4,000 characters and the last few
   messages of the conversation (`contextMessages`, default 6, 400 characters
   each) go to JEV with one
   choice question: which effort does this task need (`low`, `medium`, `high`,
   `xhigh`, `max`)?
2. Every model request of that turn is sent at the chosen effort. Lowering the
   effort applies whatever JEV's confidence; raising it needs a confident
   verdict (`confidence`, default 0.55). The session's own setting is not
   changed, so turning the mod off restores it at once.
3. When the turn ends, one line appears under the answer:

   `⚡ JEV effort: low 0.80 (session: high) · turn 412 out / 48.2k in · est. saved 1.1k out / 15.0k in · total est. 3.3k out / 36.0k in over 3 turns`

   The status line shows the short form. `/adaptive-effort` prints the table of
   measured turns.

If JEV does not answer within `timeoutMs`, has no key, or returns an error, the
turn runs at the session's effort and the line says why. A turn is never
blocked.

## How the savings are estimated

The estimate uses measured turns only; no assumed ratio between effort levels.

- A share of turns (`holdoutPercent`, default 15) keeps the session's effort
  whatever JEV says. These are baseline samples, marked as such in the chat.
- Turns are grouped by model and by JEV's verdict (the task class). For a turn
  JEV moved off the baseline, the estimate is: mean tokens of baseline turns in
  the same class, minus the tokens this turn used.
- Until a class has `minSamples` baseline turns (default 3) the line says
  `savings: calibrating (n/3 ...)` instead of a number.

Tokens are reported as output tokens and input tokens (cached and uncached
together), as the API reports them for the turn. Subagent turns are neither
classified nor counted.

Limits of the estimate: an unconfident raise also runs at the baseline and
counts as a baseline sample of its class, and those turns are not a random
draw; with few samples the mean is noisy. A negative figure means the turn used
more than the baseline mean.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install adaptive-effort --marketplace smurilosrocha/adaptive-effort
```

From a shell:

```
claude plugin install adaptive-effort --marketplace smurilosrocha/adaptive-effort
```

In the desktop app, where `/plugin` does not run: click + next to the prompt
box, then Plugins, Add marketplace with `smurilosrocha/adaptive-effort`, then
Add plugin.

## Your JEV API key

The mod needs a TypeSafe (JEV) API key. It looks for it in this order:

1. The **JEV API key** option of the mod. The install screen asks for it, and
   Claude Code keeps it in its secure storage, not in the settings file.
2. The `TYPESAFE_API_KEY` environment variable.
3. With `dshCredentialFallback` on (default), the `jev/api-key` record of
   `~/.dsh/.credentials.yaml`, for people who also use the DSH JEV plugin.

With no key, turns run at the session's effort and the line under the answer
says `classifier unavailable (no-key)`.

Each new prompt costs one JEV request (about 500 JEV tokens in the two calls
measured during development); identical prompts within 15 minutes reuse the
verdict.

## Privacy

The first 4,000 characters of every prompt typed in a session where the mod is
loaded, and up to 2,400 characters of the conversation before it, are sent to the JEV endpoint (`baseUrl`, default
`https://api.typesafe.ai`). List the folders whose sessions must send nothing in `excludeFolders`
(separated by semicolons): a session started in one of them, or below it, keeps
its own effort and makes no request.

## Options

`apiKey`, `enabled`, `excludeFolders`, `contextMessages`, `feedback` (`line`, `status`, `off`), `confidence`, `minEffort`,
`maxEffort`, `holdoutPercent`, `minSamples`, `timeoutMs`, `baseUrl`,
`jevModel`, `dshCredentialFallback`. See `.claude-plugin/plugin.json`.

## Development

```
claude plugin validate <folder>
claude plugin test <folder>
```
