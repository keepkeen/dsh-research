---
name: repl-analysis
description: Interactive data analysis in a persistent Python session using the terminal_* tools, with figure inspection via read_image. Use for exploratory data analysis, quick statistics, plotting/matplotlib work, checking datasets, "画个图", "分析一下这个 csv" — iterative work where state should persist between steps.
---

# REPL Analysis

For iterative analysis, keep ONE persistent Python session alive instead of paying import/load cost per bash call. State (loaded dataframes, fitted models) persists across tool calls.

## Session lifecycle

1. `terminal_open` with `type: "shell"`, name it (e.g. `analysis`), then `terminal_send` `python3 -q` (or `ipython --simple-prompt` if installed).
2. Send code in small increments with `terminal_send`; read results with the same call's output or `terminal_read`. Multi-line blocks: prefer defining small functions or use `exec()` on a triple-quoted string — bare indented blocks paste badly into the plain REPL.
3. Keep the session for the whole analysis; `terminal_close` when done. If the interpreter wedges, `terminal_signal` SIGINT before anything harsher.

## Data discipline

- Print SUMMARIES, not dumps: `df.shape`, `df.head(10)`, `df.describe()`, value counts — never a whole dataframe.
- Load once, reuse: the point of the persistent session is not re-reading the parquet on every question.
- When a result matters (a statistic quoted to the user, a table for the paper), write it to a file under the workspace and say where.

## Figures

Matplotlib in a PTY has no display; render to files:

```python
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
# ... plot ...
plt.savefig("figs/loss_curve.png", dpi=150, bbox_inches="tight")
```

Then LOOK at the figure with `read_image` on the saved path and fix what is actually wrong (overlapping labels, unreadable legend, clipped axes) before showing it to the user. A figure you have not looked at is not done. For publication-style figures, check the plotting skills in the catalog (plot-from-data / plot-from-image) and follow their styles.

## Promotion rule

The REPL is for exploration. Any result the user will rely on gets promoted to a rerunnable script (`analysis/<topic>.py`) or recorded in the experiment ledger (`exp_record`) — the session dying must not lose the finding.
