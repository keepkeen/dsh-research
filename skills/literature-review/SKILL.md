---
name: literature-review
description: Structured multi-paper literature survey workflow for the research preset. Use when the user asks for a literature review, related-work section, survey of a topic, "调研一下相关工作", reading list, or comparison of prior methods — anything requiring evidence from several papers rather than one lookup.
---

# Literature Review

Produce surveys where every claim is traceable to a real, verified paper. Work in passes; write notes as you go so the survey never depends on your memory of a PDF you read twenty steps ago.

## Workflow

1. **Frame the question.** Restate the survey question, its scope (time range, subfield, method family), and what a good answer looks like (e.g. "8-15 key papers, grouped by approach, with trade-offs"). Confirm only genuinely user-owned choices; do not ask what search can answer.

2. **Search wide, from several angles.** Run `paper_search` with 2-4 different query formulations, mixing sources:
   - `arxiv` for CS/ML/physics preprints; add `sort: "date"` for the recent-work pass;
   - `openalex` for cross-disciplinary coverage, venues, and citation counts.
   Deduplicate by arXiv id / DOI. Run `verify_citations` on the candidate IDs before saving them. Keep a candidate table in `.research/notes/candidates.md`: title, year, ids, citations, one-line relevance.

3. **Select and read.** Pick the papers that actually answer the question (seminal + recent + contrarian, not just the top-cited). For each: `paper_get` for full metadata, then `pdf_extract` on its PDF and read the saved text (grep it for the specific claims you need). Write one note file per paper at `.research/notes/<arxiv-id-or-doi-slug>.md`:
   - claim(s) the paper supports, each with the section/table it comes from;
   - method in two sentences; datasets/benchmarks; stated limitations;
   - exact ids (arXiv id / DOI) for citation.

4. **Verify before writing.** Run `verify_citations` for the exact IDs and revisions you intend to cite in this agent. The tool checks identifier existence only; compare the returned title and read the supporting section/table. A source miss does not prove fabrication, but it blocks citation: correct or remove it. Retry transient failures. Only the explicit draft policy can permit unavailable checks with a warning; never use those IDs as evidence or present that draft as ready to submit.

5. **Synthesize.** Write the survey with a citation on every non-obvious claim (`arXiv:XXXX.XXXXX` or DOI inline, or `\cite{key}` in LaTeX). Group by approach or question, not by paper. State disagreements between papers explicitly. Close with open problems.

6. **References.** Generate the bibliography with `paper_bibtex` over the final id list, verify the actual generated BibTeX with `verify_citations` (including identifiers added by the publisher), then save it next to the document (e.g. `references.bib`).

## Rules

- A paper you did not retrieve does not exist for citation purposes. No memory-based citations.
- Prefer primary sources over surveys for specific claims; cite the survey only for the framing.
- Quote sparingly and only from extracted text, marking the section.
- When two searches disagree or coverage feels thin, say so in the survey rather than papering over it.
- Long survey across many papers? Delegate per-paper note-taking to subagents (`subagent`, one paper each, note file as the deliverable), then synthesize from the notes yourself.
