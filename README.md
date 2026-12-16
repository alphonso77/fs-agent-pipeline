# fs-agent-pipeline

A role-specialized, multi-agent pipeline for the software development lifecycle, orchestrated with LangGraph. Each agent owns one stage: planning, design, coding, review, QA and release summaries. A supervisor written in plain code enforces stage order, retry caps and budget.

**Status:** early development. The design is settled; the code is being built in milestones.

## How it works

- **Roles:** a planner breaks a story into tasks with acceptance criteria; an architect proposes designs for larger stories; coders work in isolated git worktrees; three reviewers from different model families review in parallel; a judge checks every finding against the code; QA writes black-box tests from the acceptance criteria.
- **Human gates:** a person approves the plan before code is written, and a person merges every pull request. The pipeline never merges or deploys.
- **Models per role, set in config:** cloud models through an API, local models through Ollama, or a coding agent run headless. Changing a role's model is a config change, not a code change.
- **Policy as code:** what each role may touch, which areas always go to a human, and which data may reach which model live in a reviewed file in each product repo.
- **Checked, not trusted:** only CI's result counts as "tests pass", every review finding is verified, and every model call, tool call and approval is written to a hash-chained audit log.
- **Budgets:** a monthly spend cap, a token cap per run, and caps on review and QA rounds.

## The `fsa` CLI

`fsa install`, `fsa doctor` and `fsa run` set up, check and run the pipeline on each machine, with a profile per machine.

```sh
npm ci && npm run build
node bin/fsa.js install     # writes ~/.config/fsa/studio.env (mode 600) from a template
node bin/fsa.js doctor      # checks Node, the local Ollama (loopback only), the API key, the audit database
node bin/fsa.js run         # lists the pipeline graphs
```

Settings live in `~/.config/fsa/<profile>.env` (or `FSA_CONFIG_DIR`), never in the repo; a variable set in the shell overrides the file. `--profile <name>` or `FSA_PROFILE` picks the profile, `studio` by default.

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

Each role (planner, architect, the three reviewers, judge, QA, summarizer) names a provider and model in config; the coder role names a runner (headless Claude Code or an API agent loop). Built-in defaults live in `src/models/config.ts`; `~/.config/fsa/models.json` overrides any part of them, a role at a time:

```json
{
  "roles": { "reviewer_independent": { "provider": "ollama", "model": "some-local-coder", "think": true } },
  "budget": { "monthlyUsd": 100 }
}
```

- **Claude** goes through the official Anthropic SDK, with an `effort` per role and server-side fallback if a model declines a request. Each call reserves its worst-case cost first, so calls running in parallel can't pass the monthly cap together; the real cost, priced per model attempt, is recorded after.
- **Local models** go through Ollama on loopback. Thinking, when on, has a token cap; if the model runs out of thinking room, a second call makes it answer from what it reasoned so far. One time limit covers a call and its retries while a model is being swapped in or out. At the end of a run, the machine's resident model is loaded again if another one replaced it.
- **Per run:** a cap on tokens across all providers and on the number of local calls.

## Development

Node 22 or later. `npm run typecheck`, `npm test` (Node's test runner through tsx), `npm run build`. During development, `npm run fsa -- doctor` runs the CLI from source.

## Security

Secrets come from the environment or a local env file that is never committed. Machine names, addresses and keys stay out of this repo.
