---
name: group-meeting
description: Prepare a complete lab group-meeting / weekly progress report from real workspace evidence and deliver slides. Use when the user asks for 组会汇报、组会PPT、周报、进展汇报、lab meeting slides, progress presentation, or "把这周的工作整理成PPT". Collects material with meeting_material, checks last week's plan, drafts an evidence-backed outline, then produces the deck through the open-kimi-ppt skill (PPTD + PPTX) with speaker notes, and archives the report so the next meeting auto-diffs against this one.
---

# Group Meeting Report

A group-meeting report is an evidence audit, then a deck. Every number comes from the ledger, every claim from a note or commit, every follow-up from the previous report. Never reconstruct the week from memory.

## Workflow

### 1. Frame (one question round at most)

Establish: report date, window (default: since the last report, else 7 days), language (default: the user's), slide budget (default 8-12 content pages for a 10-15 minute slot), and anything the advisor emphasized last time. Ask only what you cannot infer; batch it into ONE ask_user_question call.

### 2. Collect evidence

1. `meeting_material` (set `since` to the last report date when known). Read its `last_plan` — that is the commitment list this report must answer item by item.
2. Read the newest previous `report.md` fully (tone, advisor feedback recorded there).
3. For each experiment line you plan to show: pull exact numbers via `exp_list`/`exp_compare` — never retype from memory. For figures, prefer artifact paths recorded in the ledger; inspect candidates with `read_image` before putting them on a slide.
4. If a work line involves literature, confirm ids with `verify_citations` before they appear on a slide.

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
- Follow the skill's own validation loop: pptd schema check, then image QA (`export_images.py` + read the stitched overview with read_image) before PPTX export; fix overflow/overlap/contrast findings and re-check.
- Deliverables in `.research/meetings/<date>/`: the PPTD project, `deck.pptx`, `report.md`, and `speaker-notes.md` (30-60 seconds of script per slide, including the answer you expect to give for each 问题 slide).

If the open-kimi-ppt skill or its Node/python prerequisites are unavailable, deliver `report.md` + `speaker-notes.md` and say plainly that the deck step needs the toolchain installed — do not improvise another PPT pipeline.

### 5. Close the loop

Tell the user where everything landed (absolute paths). The archived `report.md` is what makes the NEXT meeting's 上周计划回顾 automatic — treat its 下周计划 wording as commitments you are willing to be audited against.

## Failure honesty

A thin week stays thin: report what ran, what failed (ledger `failed` tags), and what blocked progress. Never pad the deck with re-described old work — the previous reports are archived and diffable.
