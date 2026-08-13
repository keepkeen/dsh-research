---
name: group-meeting
description: Prepare a complete lab group-meeting / weekly progress report from real workspace evidence and deliver slides. Use when the user asks for 组会汇报、组会PPT、周报、进展汇报、lab meeting slides, progress presentation, or "把这周的工作整理成PPT". Collects material with meeting_material, checks last week's plan, drafts an evidence-backed outline, then produces the deck through the open-kimi-ppt skill (PPTD + PPTX) with speaker notes, and archives the report so the next meeting auto-diffs against this one.
---

# Group Meeting Report

A group-meeting report is an evidence audit, then a deck. Every number comes from the ledger, every claim from a note or commit, every follow-up from the previous report. Never reconstruct the week from memory.

## Workflow

### 1. Frame (exactly one question round)

Run `meeting_material` FIRST, then batch every open decision into ONE ask_user_question call: report date, window (default: since the last report, else 7 days), language (default: the user's), slide budget (default 8-12 content pages for a 10-15 minute slot), thin-week/cold-start handling when material came back sparse, presenter name, and anything the advisor emphasized last time. This single round must also settle what the PPT engine would otherwise re-ask — page count and whether content may be expanded beyond the report — so deck production later proceeds without another interruption. Ask only what you cannot infer.

### 2. Collect evidence

1. `meeting_material` (set `since` to the last report date when known). Read its `last_plan` — that is the commitment list this report must answer item by item.
2. Read the newest previous `report.md` fully (tone, advisor feedback recorded there).
3. For each experiment line you plan to show: pull exact numbers via `exp_list`/`exp_compare` — never retype from memory. For figures, prefer artifact paths recorded in the ledger; inspect candidates with `read_image` before putting them on a slide.
4. If a work line involves literature, confirm ids with `verify_citations` before they appear on a slide.

#### Cold start (meeting_material reports `cold_start: true`)

A workspace without ledger, notes, or prior reports still has primary sources — do not spin on empty tool results, and do not reconstruct the week from memory:

1. Discover evidence directly: glob recent run/output directories and decision/summary documents by modification time (`runs/`, `results/`, `docs/`, `*report*.md`, handoff/AGENTS notes), and read the newest few.
2. In the SAME framing question, confirm the baseline with the user: which documents/runs count as this period's work, or which file to treat as the previous plan.
3. Backfill the ledger as you audit: one `exp_record` per run you verified (name, command if known, headline metrics, artifact paths, tag e.g. `backfill`) — this is what makes NEXT week's meeting_material aggregate automatically.
4. The first report you archive under `.research/meetings/<date>/` seeds the loop; say plainly in it that history starts this week.

### 3. Draft the report skeleton (markdown first, deck second)

Write `.research/meetings/<YYYY-MM-DD>/report.md` with this structure:

```markdown
# 组会汇报 — <姓名> — <日期>

## 上周计划回顾        <!-- each item from last_plan: 完成 / 部分(原因) / 未做(原因) -->
## 本周进展总览        <!-- 3-5 bullets, one line each, with evidence refs (exp id / commit / note) -->
## 工作线 A: <名称>    <!-- per work line: what/why, method delta, results table, one figure -->
## 工作线 B: ...
## 问题与讨论          <!-- concrete, decision-seeking questions for the advisor -->
## 下周计划            <!-- verifiable items; this section is machine-read next week -->
```

Rules: results as compact tables (from `exp_compare`); each claim carries its evidence tag (`exp-...`, commit sha, `arXiv:...`); questions must be decidable ("A 还是 B" / "这个反常结果值得深挖吗"), not status updates. Keep the heading 下周计划 literal — `meeting_material` extracts it next week.

Confirm the skeleton with the user (one ask_user_question with the outline) before deck production.

### 4. Produce the deck (open-kimi-ppt)

Load the `open-kimi-ppt` skill and follow it end to end. Deck-specific constraints for the academic setting:

- Page plan: 封面(题目/姓名/日期) → 上周计划回顾(状态标记 ✓/△/✗) → 进展总览 → 每条工作线 1-3 页 → 结果对比页(表格) → 问题与讨论 → 下周计划 → Backup(附录放多余图表)。Match the agreed slide budget; overflow goes to Backup.
- Style: pick ONE restrained preset design system (theme.md lists them; academic default: a clean light theme), dense-text pages are a defect — one message per page, figures over prose.
- Data integrity: numbers on slides must byte-match `report.md`; figures come from workspace artifact files (media/ copies), each labeled with its evidence tag (exp id, dataset, date).
- Validation ladder (in order, before PPTX export):
  1. **Structural lint (always)**: `python3 <this-skill-dir>/scripts/pptd_lint.py <deck.pptd>` — catches out-of-canvas elements, unbalanced rowHeights, full-grid table borders, and multi-line text overflow. Fix every finding or justify it.
  2. **Image QA (only when available)**: probe first with `agent-browser open about:blank` under a short timeout. If the probe fails — sandboxed sessions usually cannot launch Chrome, and `~/.npm` is typically not writable from a sandbox — SKIP image QA and say so in the delivery note; NEVER try to `npm install` tooling mid-session. When the probe works, follow the open-kimi-ppt skill's `export_images.py` flow and read the stitched overview with read_image.
  3. **Targeted page reads (fallback when image QA is skipped)**: re-read the highest-risk `.page` files (dense tables, figure pages) against the lint output before export.
- Deliverables in `.research/meetings/<date>/`: the PPTD project, `deck.pptx`, `report.md`, and `speaker-notes.md` (30-60 seconds of script per slide, including the answer you expect to give for each 问题 slide). State plainly in the delivery message whether visual QA ran or was skipped.

If the open-kimi-ppt skill or its Node/python prerequisites are unavailable, deliver `report.md` + `speaker-notes.md` and say plainly that the deck step needs the toolchain installed — do not improvise another PPT pipeline.

### 5. Close the loop

Tell the user where everything landed (absolute paths). The archived `report.md` is what makes the NEXT meeting's 上周计划回顾 automatic — treat its 下周计划 wording as commitments you are willing to be audited against.

## Failure honesty

A thin week stays thin: report what ran, what failed (ledger `failed` tags), and what blocked progress. Never pad the deck with re-described old work — the previous reports are archived and diffable.
