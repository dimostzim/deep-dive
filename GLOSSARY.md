# Deep Dive Glossary

Deep Dive is a desktop research tool for one scientist. You add papers and data files to a project, ask one or more questions, and inspect a living results document backed by runnable Python checks and verified paper excerpts.

## Core concepts

**Project**:
One investigation folder inside `~/Deep Dive`, holding its `sources/`, `checks/`, `claims.json`, `project.json` and generated `DRAFT.md`.
_Avoid_: Board, dashboard, feed

**Source**:
Any paper (PDF) or data table (CSV or TSV) added to a project, either uploaded locally or added from online recommendations.
_Avoid_: Input, artifact, asset

**Source overview**:
The plain-language summary generated when a project opens, describing the local data, papers and possible research angles.

**Question**:
A research question tracked inside a project. A project can hold multiple interconnected questions that share sources and link findings across questions.

**Answer**:
The concise plain-language answer synthesized from the verified findings for the active question, including its main caveat.

**Direction brief**:
Short clarifying questions shown before a first investigation starts when scope choices would materially change the analysis.

**Finding**:
A tested claim backed by one or more completed checks (data analyses or verified paper passages), with headline numbers bound to check outputs via live values.

**Hypothesis**:
An untested scientific explanation or follow-up question in the **Hypotheses** tab. A hypothesis can belong to the question as a whole or link to one or more findings, and can carry an editable list of **Planned tests**.

**Planned test**:
One concrete analysis step attached to a hypothesis, tagged with its evidence role (`primary`, `control` or `break-it`). You can edit, add, remove or run planned tests before or during execution.

**Check**:
One reproducible verification unit linked to a finding or hypothesis:
- **Data check**: a Python script (`script.py`), parameter file (`params.json`), declared input files and output (`out/result.json` plus optional figure and keyed table), run offline in an OS sandbox.
- **Passage check**: a verbatim quote and page number verified against a source PDF.

**Stress-test**:
An adversarial check (or parallel set of robustness checks) aimed at breaking a finding via confounders, subgroup reversals, cutoff sweeps, leave-one-group-out tests, permutations or negative controls.

**Evidence drawer (detail view)**:
The detail view opened from a finding or hypothesis, showing its linked checks, figures, tables, runnable Python code, editable parameters for zero-AI reruns, provenance hashes, installed packages and compute device.

**Online recommendation**:
A paper or public dataset suggested from web search with a reason, shown for review before anything is downloaded or added to `sources/`.

**Run**:
One investigation pass (an initial investigation, a follow-up question, a hypothesis test, a stress-test or a **Full Auto** session). Parallel runs split work across up to 8 concurrent workers and finish with a synthesis pass.

**Undo**:
One-click rollback of the last run's snapshot, restoring claims, checks and answers if no later edits were made.

**Export bundle**:
A standalone folder created from a project containing `sources/`, `checks/`, lockfiles, `DRAFT.md` and `run_all.py`, which re-executes every data check and verifies all outputs, live values and prediction boundaries.

**Agent program**:
A local CLI agent installed on your machine (Claude Code, Codex or Antigravity) that reads workspace files, writes analysis scripts and proposes findings inside a sandbox.
_Avoid_: Provider, LLM, AI

## Finding and hypothesis states

**Replicated**:
Supported across at least two independent datasets and passed robustness checks.

**Supported**:
Supported by completed data checks in the current data (not yet repeated in an independent dataset).

**Reported**:
Supported only by verified excerpts from linked papers, not yet tested against raw data.

**Fragile**:
Supported by a primary check, but weakened or reversed under a robustness or control check.

**Rejected**:
Contradicted by a completed primary check or failed prediction bound.

**Inconclusive**:
Completed checks did not establish a clear direction.

**Untested**:
A proposed hypothesis with no decisive completed checks yet.

**Needs data**:
Cannot be decided with the current project files; states the missing measurement or dataset required.

**Stale**:
An input file, script or parameter changed since the check last ran, or a check file is unreadable and needs recovery.

**Pinned**:
A finding or hypothesis locked by the scientist so automatic synthesis passes do not reword or drop it.
