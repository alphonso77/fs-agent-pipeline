# fs-agent-pipeline

A role-specialized, multi-agent pipeline for the software development lifecycle, built on LangGraph and LangChain. Each agent owns one stage: planning, design, coding, review, QA and release summaries. A supervisor written in plain code enforces stage order, retry caps and budget.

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

## Security

Secrets come from the environment or a local env file that is never committed. Machine names, addresses and keys stay out of this repo.
