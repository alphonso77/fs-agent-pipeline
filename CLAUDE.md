# CLAUDE.md

Guidance for Claude Code sessions working in this repository. The README explains what the pipeline is; this file is how to work on it.

## One tool per machine (the first rule)

Every machine that takes part in the pipeline is set up with `fsa install`, checked with `fsa doctor` and run with `fsa run`, using a profile for that machine (`src/profiles.ts`).

- **A change that needs something new on a machine is not finished until `fsa install` sets it up and `fsa doctor` checks it, in the same PR.** That covers a setting or key, a model, a service, a command-line tool, a quiet window, or a helper on another machine.
- Never leave a step to be done by hand and remembered. If something truly can't be automated yet (a sign-in only a person can do, for example), `fsa doctor` must still check it and say how to fix it.
- A new setting goes in the profile's template, with a note on what it is. `fsa install` writes the template only on a machine with no settings file yet, so the same change must also make `fsa doctor` check the setting, which is how an existing machine learns it is missing. (Having `install` add missing keys to an existing file, and `doctor` flag them, is planned.)
- The README's "Not yet covered" list names what is still set up by hand. Shrink it; never add to it without a story to close the gap.
- **It is checked:** `src/profiles.ts` declares every setting the code reads (`SETTING_KEYS`, `ENV_OVERRIDES`) and every outside command it runs (`COMMANDS`), each with its `fsa doctor` check. `test/needs.test.ts` scans `src/` and fails on anything undeclared or without a check, and the `machine-need` rule in `agents/checklist.json` flags such a change in review. When the test fails, declare the need and add its check; don't loosen the scan.

## This repository is public

- No machine names, addresses, hostnames, usernames or home-directory paths of any real machine. Say "the CI machine" or "the local model host", and take machine-specific values from the profile's settings file.
- No keys, tokens or credentials, and no customer or personal data, including in test fixtures (write synthetic ones).
- No internals of the products the pipeline works on (their file paths, gotchas, Jira contents). Product-specific rules live in each product's repo (`agents/checklist.json`, its policy file).
- PR descriptions and commit messages are public too. GitHub keeps a PR description's edit history, so get them right the first time.

## Working here

- **Commands:** `npm test` (node:test with tsx, no build needed), `npm run typecheck`, `npm run build`. `bin/fsa.js` runs the built `dist/`, so rebuild before running `fsa` after a change; `npm run fsa -- <command>` runs the sources directly.
- **Branches and PRs:** branch from `main` (this repo has no `development` branch) and open a PR into `main`. Every change gets an independent review before it merges; a person merges.
- **Stacked PRs:** before the parent of a stack is merged, retarget the child PR to `main`; deleting the parent's branch can close the child instead of retargeting it.
- **Tests:** every behavior change comes with tests. Dependencies that reach outside the process (model APIs, Ollama, git, `gh`, the file system, child processes) are injected, so tests use fakes and never call a real model.
- **Models:** never run anything against a real model API or the local model as part of tests. Live checks are deliberate, small, and named in the PR.
- **The local model** does text work only (summaries, drafts, log triage); it does not review or write code. Local calls pause across the configured quiet windows. `fsa run` puts the resident model back when a run used another local model, and after a run that died, however the run ends.
- **Writing:** American English (behavior, color, license) in code, docs, commits and PRs.
