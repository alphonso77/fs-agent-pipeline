# fs-agent-pipeline

A role-specialized, multi-agent pipeline for the software development lifecycle, orchestrated with LangGraph. Each agent owns one stage: planning, design, coding, review, QA and release summaries. A supervisor written in plain code enforces stage order, retry caps and budget.

**Status:** early development. The design is settled; the code is being built in milestones.

## One tool per machine

Every machine that takes part in the pipeline is set up, checked and run with one tool, `fsa`, and a profile for that machine:

- **`fsa install`** sets the machine up. Today it creates the settings directory and the profile's settings file from a template; keys are filled in by hand.
- **`fsa doctor`** checks it, and says what is missing or wrong and how to fix it. Today it checks Node.js, the local Ollama (on loopback), the Claude API key, the audit database, the model config, and that the outside commands the pipeline runs (`git`, `gh`, `claude`) are installed.
- **`fsa run`** runs the pipeline's graphs.

**The rule:** anything the pipeline needs on a machine (a setting, a key, a model, a service, a quiet window, a helper on another box) is created by `fsa install` and checked by `fsa doctor`, in the same change that starts needing it. Nothing is set up by hand and remembered. The goal is that a new machine, or a rebuilt one, is ready when `fsa install` and `fsa doctor` pass.

`src/profiles.ts` declares everything the code needs from a machine, each with its `fsa doctor` check, and a test fails on anything undeclared (see CLAUDE.md).

**Not yet covered** (set up by hand today; to be brought under `install` and `doctor`):

- `models.json`, including its quiet windows;
- the local models in Ollama, and which one stays resident;
- the `gh` sign-in that CI triage uses (`fsa doctor` checks that `gh` and `claude` are installed, not that `gh` is signed in);
- the coding benchmark's grader on the CI machine;
- `fsa` itself as a command on the machine's path.

The idea comes from looking at how established Node.js teams run their stacks: one command line tool sets a machine up, one tells you what is wrong with it, and the same tool runs the work, so setup knowledge lives in code rather than in people's heads or in notes that go stale.

## How it works

- **Roles:** a planner breaks a story into tasks with acceptance criteria; an architect proposes designs for larger stories; coders work in isolated git worktrees; a correctness reviewer with the full context of the change reviews it; a judge checks every finding against the code; a local model drafts text (summaries, descriptions, log triage); QA writes black-box tests from the acceptance criteria.
- **Human gates:** a person approves the plan before code is written, and a person merges every pull request. The pipeline never merges or deploys.
- **Models per role, set in config:** cloud models through an API, local models through Ollama, or a coding agent run headless. Changing a role's model is a config change, not a code change.
- **Policy as code:** what each role may touch, which areas always go to a human, and which data may reach which model live in a reviewed file in each product repo.
- **Checked, not trusted:** only CI's result counts as "tests pass", every review finding is verified, and every model call, tool call and approval is written to a hash-chained audit log.
- **Budgets:** a monthly spend cap, a token cap per run, and caps on review and QA rounds.

## Using `fsa`

```sh
npm ci && npm run build
node bin/fsa.js install     # writes ~/.config/fsa/studio.env (mode 600) from a template
node bin/fsa.js doctor      # checks Node, the local Ollama (loopback only), the API key, the audit database
node bin/fsa.js run         # lists the pipeline graphs
```

Settings live in `~/.config/fsa/<profile>.env` (or `FSA_CONFIG_DIR`), never in the repo; a variable set in the shell overrides the file. `--profile <name>` or `FSA_PROFILE` picks the profile, `studio` by default.

## Review graph (shadow mode)

`fsa run review` reviews a change the way the pipeline will, and writes the result to a file instead of posting it:

```sh
node bin/fsa.js run review --repo ../product --label pr-123 [--base origin/main | --diff pr.diff --head <ref>] [--story story.md] [--ci ci.txt | --ci-run <run id>]
```

- **One correctness reviewer with full context** (a cloud model): besides the diff it gets the full text of the changed files, the checklist rules that match the change as known traps, the CI result when given (`--ci`), and read-only tools to read and search the repository at the reviewed commit. On a benchmark of past changes with known problems, full context took one cloud model from catching half of them to two thirds.
- **CI results by triage:** `--ci-run <run id>` triages the change's CI run (below) and hands the result to the reviewer.
- **More reviewers are opt-in:** the rules reviewer and an independent second correctness pass run only when `models.json` gives their roles a model. Local models proved too slow, and their context too small, to review real changes, so by default they review nothing.
- **Reviewers see the change and the story it implements,** never the author's description.
- **A judge** (a cloud model) checks every finding against the diff and the full text of the files it names, drops what it can't confirm, sets the final severity and merges duplicates.
- **The verdict is a rule in code:** a confirmed must-fix or should-fix means changes requested; only nits, or nothing, approves.
- **No verdict** when the review is incomplete: the correctness reviewer gave no usable answer, no reviewer did, or the judge failed. A failure never reads as "found nothing".
- **Large diffs:** a local reviewer, if one is configured, has a 32K-token context window (`local.contextTokens`) and refuses a diff that doesn't fit, with a note.
- The result (verdict, findings, dropped findings, notes, every model call with its cost) goes to `~/.local/state/fsa/reviews/<label>-<time>.md` and `.json`.

## CI triage

`fsa run triage-ci --run <run id> [--repo <dir>]` (or `--log <file>`) turns a CI run into which steps failed, which tests, and the key errors.

- **A plain-code pass first:** it trims the failed steps' log to the test runner's or tool's own report of the failure (Mocha, node:test, Jest, tsc, ESLint, npm), drops noise (warnings, passing tests, library stack frames), collapses repeats, and cuts the result to fit a local model.
- **Then the local model** (the `summarizer` role) writes the triage from that extract, quoting the errors and any expected-versus-actual lines.
- **The full raw log is never sent to a model:** the summarizer reads the extract, and the reviewer gets the triage (or the extract, when there is no triage). CI logs come from tests run on synthetic data; a project whose CI logs could hold real personal data should not pass them to a cloud reviewer.
- **Never blocks:** if the local model is unavailable, fails, or a quiet window is near, the extract stands in for the triage, with a note. A passing, cancelled or unfinished run needs no model; a run that timed out is triaged like a failure.
- Written to `~/.local/state/fsa/triage/`.

## Review checklist

Each product repo keeps `agents/checklist.json`: rules that map a change to the review rules it touches (a known pitfall, a design decision, a docs step). A rule fires when a changed path matches one of its globs, or an added line matches its pattern, optionally only for added or deleted files. The rules reviewer then reads only what applies.

```sh
node bin/fsa.js checklist --repo ../product            # diff against the checklist's base branch
node bin/fsa.js checklist --repo ../product --diff pr.diff --json
node bin/fsa.js checklist verify --repo ../product     # run the checklist's own examples
```

```json
{
  "base": "origin/main",
  "rules": [
    { "id": "migrations", "title": "Migrations are expand-only", "ref": "docs/rules.md #1", "when": [{ "paths": ["db/migrations/**"] }] }
  ],
  "examples": [{ "name": "a migration", "changes": ["db/migrations/x.js"], "expect": ["migrations"] }]
}
```

## Models per role

Each role (planner, architect, the reviewers, judge, QA, summarizer) names a provider and model in config; the coder role names a runner (headless Claude Code or an API agent loop). Built-in defaults live in `src/models/config.ts`; `~/.config/fsa/models.json` overrides any part of them, a role at a time:

```json
{
  "roles": { "reviewer_independent": { "provider": "anthropic", "model": "claude-sonnet-5-5", "effort": "high" } },
  "budget": { "monthlyUsd": 100 }
}
```

- **Claude** goes through the official Anthropic SDK, with an `effort` per role and server-side fallback if a model declines a request. Each call reserves its worst-case cost first, so calls running in parallel can't pass the monthly cap together; the real cost, priced per model attempt, is recorded after.
- **Local models** go through Ollama on loopback. Thinking, when on, has a token cap; if the model runs out of thinking room, a second call makes it answer from what it reasoned so far. One time limit covers a call and its retries while a model is being swapped in or out.
- **Per run:** a cap on tokens across all providers and on the number of local calls.
- **The resident local model stays in place:** a run that used another local model reloads the resident one however it ends (normally, or stopped by SIGTERM, SIGINT or SIGHUP), unless another run is still going. A run killed outright is cleaned up by the next one, which finds its lock. A model someone loaded by hand is otherwise left alone.
- **Quiet windows** (`local.quietWindows`, `local.timeZone`): times of day when other jobs need the local model. Local calls, and coding-benchmark cases, that could run into one wait it out with the resident model loaded. None by default.

## Benchmarks

- `fsa run benchmark` replays past changes with known problems through reviewer setups (a reviewer, a model, diff-only or full context) and grades whether their findings cover the known problems, with cost and time per case.
- `fsa run coding-benchmark` gives a coder setup (headless Claude Code against a local, Anthropic-compatible endpoint) the task of a past change, in a worktree at the commit before it. A grader command you supply applies the result, adds that change's own tests, and runs them with the type check and lint.
- Both write one line per setup and case to `~/.local/state/fsa/benchmarks/` and resume where a stopped run left off.

## Development

Node 22 or later. `npm run typecheck`, `npm test` (Node's test runner through tsx), `npm run build`. During development, `npm run fsa -- doctor` runs the CLI from source.

## Security

Secrets come from the environment or a local env file that is never committed. Machine names, addresses and keys stay out of this repo.
