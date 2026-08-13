---
name: experiment-protocol
description: Discipline for running and recording computational experiments with the exp_record/exp_list/exp_compare ledger. Use when the user asks to run experiments, train/evaluate a model, do an ablation or hyperparameter sweep, reproduce a result, "跑个实验", or asks what was already tried.
---

# Experiment Protocol

The ledger (`.research/experiments.jsonl`, via `exp_record`/`exp_list`/`exp_compare`) is the memory of what was run and what it produced. A run that is not recorded effectively never happened.

## Before running

1. `exp_list` first — check whether this exact configuration (or a close one) was already run; compare against those instead of re-running blindly.
2. Prefer a clean git state for runs that matter: commit or stash so the recorded SHA actually reproduces the code (`exp_record` captures SHA/branch/dirty automatically; a DIRTY flag on an important run is a defect).
3. Fix randomness where the framework allows (seed flags, deterministic ops) and put the seed in `params`.

## While running

- Run through `bash`; long runs with `run_in_background: true`, then poll `job_output` — do not block the session on a training loop.
- Tee stdout to a log file under `.research/logs/<name>.log` so the metrics survive the terminal.
- Save artifacts (checkpoints, plots, result CSVs) under the workspace and note their paths.

## After running (immediately, per run)

Call `exp_record` with:
- `name` — short and grep-able (`baseline-lr3e-4`, `ablation-no-aug`);
- `command` — the exact command line;
- `params` — the hyperparameters that define the run;
- `metrics` — the headline numbers actually observed (from the log, not memory);
- `artifacts` — workspace-relative paths;
- `tags` — series labels (`baseline`, `ablation`, `sweep-lr`);
- `notes` — anything surprising.

Then, for decisions: `exp_compare` over the candidate run ids and state the conclusion with numbers from the table.

## Reporting rules

- Never state an experimental number from memory: read it from `exp_list`/`exp_compare` or from the run's log/artifact.
- Distinguish "did not run" from "ran and failed" from "ran, worse than baseline" — all three are ledger entries (record failures too, tagged `failed`, with the error in `notes`).
- A sweep is one ledger entry per point, sharing a tag, so `exp_compare` can tabulate it.
