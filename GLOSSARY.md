# Deep Dive Glossary

Deep Dive is a desktop research tool. You can start with a question, papers or data files of any type, and investigate findings backed by runnable Python checks and verified paper excerpts.

## Core concepts

**Project**:
One investigation folder inside `~/Deep Dive`, holding its `sources/`, `checks/`, `claims.json`, `project.json` and generated `DRAFT.md`.
_Avoid_: Board, dashboard, feed

**Source**:
Any paper or data file of any type added to a project, either uploaded locally or added from online recommendations.
_Avoid_: Input, artifact, asset

**Source sampling record**:
A scientist-confirmed provenance record (`sampledPopulation`, `sampleIdSystem`, `cohortId`) bound to one exact source file SHA-256 hash. Both datasets must carry valid scientist-confirmed sampling records with distinct cohorts/populations and comparable non-overlapping sample IDs before a finding can earn **Replicated**.

**Source overview**:
The plain-language summary generated when a project opens, describing the local data, papers and possible research angles.

**Question**:
A research question tracked inside a project. A project can hold multiple interconnected questions that share sources and link findings across questions.

**Answer**:
The concise plain-language answer synthesized from the verified findings for the active question, including its main caveat. When linked findings are dismissed, edited, or have sources removed, the previous Answer stays visible with an **out of date** notice until you run **Refresh Answer**.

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
- **Data check**: a Python script (`script.py`), parameter file (`params.json`), declared input files and output (`out/result.json` plus optional figure and keyed table), run offline in an OS sandbox. Only checks tagged as measured empirical data (`evidenceSourceKind: "measured"`, or legacy omitted) with non-empty verified tabular or binary scientific data inputs can confer measured-data **Supported** or **Replicated**. Checks tagged as `"simulation"` or `"published-values"`, zero-input checks, or notes-only checks never confer measured-data support or replication.
  - _Limitation_: Staging hashes verify which files entered the sandbox, not that a Python script read every declared file.
  - _Verdict rules_: When a link specifies numeric prediction bounds (`predicts`), the evaluator grades `intervals[metric]` mechanically and treats all current predictions as **exploratory** (no prespecified label is assigned without a pre-inspection record fixing both prediction and data before inspection). Without `predicts`, scripts supply their own verdict, and exploratory analyses carry no global multiple-testing correction.
- **Passage check**: a verbatim quote and page number verified against a source PDF.
  - _Quotation policy_: By default, Deep Dive quotes complete sentences for prose passages—especially when a sentence contains a contrast, caveat, or qualification; partial excerpts are allowed for tables, figure captions, and long sentences only when no negation, uncertainty, or contrast cue remains outside the quote in the same sentence, with surrounding context shown and **Inconclusive** assigned otherwise.
  - _Verification guarantee_: A verified quotation guarantees that the quoted words appear on the cited page and that none of Deep Dive's listed negation cues (e.g., `did not`, `no significant`, `failed to`, `did not reach significance`, refutation verbs, or standalone `not`), uncertainty/hedging cues (e.g., `remains unclear`, `whether`, `remains to be determined`, `may not`, `not yet established`), or contrast/scope cues (e.g., `whereas`, `however`, `although`, `though`, `yet`, `but`, `except`, `only in`, `restricted to`, `limited to`) remains anywhere in the same sentence outside the quotation—without requiring punctuation before the cue and even when the quotation itself contains a negation. Narrow benign phrase allowances apply for `"the null hypothesis was rejected"`, methodological phrases (`"without adjustment"`, `"without stratification"`, `"without prior ..."`), `"non-invasive"`, `"non-parametric"`, `"non-inferior"`/`"non-inferiority"`, `"no missing data"`, `"no (serious) adverse events"`, `"not applicable"`, `"No. <n>"`, and nitric oxide `"NO"` context. Quoting the complete sentence resolves partial-quote ambiguity. It verifies textual grounding and these guards, not full semantic entailment. Each passage check may store up to 600 characters of `surroundingContext` in project metadata and exports even when the source publisher PDF is `not_bundled`.

**Stress-test**:
An adversarial check (or parallel set of robustness checks) aimed at breaking a finding via confounders, subgroup reversals, cutoff sweeps, leave-one-group-out tests, permutations or negative controls. Negative controls enforce both ratio (`max_control_ratio`) and absolute (`max_control_abs_effect`) limits when configured and fail if either limit is exceeded. By default, a failing stress-test or negative control marks a supported finding **Fragile**; direct refutation (**Rejected**) occurs only when the scientist explicitly authorizes `refutesClaimOnFailure: true`.

**Evidence drawer (detail view)**:
The detail view opened from a finding or hypothesis, showing its linked checks, figures, tables, runnable Python code, editable parameters for zero-AI reruns, provenance hashes, installed packages and compute device.

**Online recommendation**:
A paper or public dataset suggested from web search with a reason, shown for review before anything is downloaded or added to `sources/`.

**Run**:
One investigation pass (an initial investigation, a follow-up question, a hypothesis test, a stress-test or a **Full Auto** session). Parallel runs split work across up to 8 concurrent workers and finish with a synthesis pass.

**Undo**:
One-click rollback of the last run's snapshot, restoring claims, checks and answers and removing newly fetched online files from that run if no later edits were made.

**Export bundle**:
A standalone folder created from a project containing a paper-style report (`DRAFT.html` with explicitly labeled **original exported figures**, and `DRAFT.md`), `sources/`, `checks/`, lockfiles and `run_all.py`. Running `python3 run_all.py` re-executes every data check (outside the desktop OS sandbox), verifies script/parameter/input hashes, expected figures, live values, prediction boundaries, and per-check lockfiles, and reports any `not_bundled` PDFs separately. Replay does not re-verify PDF passage quotes.

**Agent program**:
A local CLI agent installed on your machine (Claude Code, Codex or Antigravity) that reads workspace files, writes analysis scripts and proposes findings inside a sandbox.
_Avoid_: Provider, LLM, AI

## Finding and hypothesis states

Each live finding or hypothesis is counted in exactly one display state following strict precedence:

**Rejected**:
Contradicted by an eligible measured data check (`primary` or `replication`), a failing negative control or other `control`/`break-it` check ONLY when explicitly authorized by the scientist (`refutesClaimOnFailure: true`), or a paper contradiction without cross-paper disagreement. Takes precedence over staleness; if wording was also edited after evidence ran, an explicit note states that the Rejected verdict came from checks run against earlier wording.

**Papers disagree**:
Supporting and contradicting verified excerpts exist from distinct papers with no overriding eligible measured data check. Takes precedence over paper-only **Rejected**.

**Needs rerun**:
An input file, script, parameter, or target check changed since the check last ran, a live value binding broke, or a check file is missing/unreadable and needs a rerun or recovery.

**Needs confirmation**:
Claim wording changed substantively after linked evidence ran and withholds **Supported** / **Replicated** until the scientist explicitly confirms that the exact current wording matches the current evidence shown (distinct from pinning text).

**Fragile**:
Supported by a `primary` or `replication` check, but weakened or reversed under a robustness or non-refuting control check (or a linked check returned raw verdict `"fragile"`).

**Replicated**:
Supported by at least two pairwise-disjoint eligible measured data checks backed by scientist-confirmed source sampling records matching exact input SHA-256 hashes, distinct cohorts/populations, comparable non-overlapping sample IDs, and healthy passing stress-tests. Never awarded from paper passages, simulations, published-value calculations, or unconfirmed splits.

**Supported**:
Supported by at least one eligible measured data check (`primary` or `replication`) in the current data (including when two or more data files lack scientist-confirmed independent sampling records, with an explanation of why **Replicated** was not awarded).

**Reported**:
Supported only by verified excerpts from linked papers, not yet tested against raw data. Never counted under **Supported**.

**Inconclusive**:
Completed `primary` or `replication` data checks did not establish a clear direction.

**Needs data**:
Cannot be decided with the current project files; states the missing measurement or dataset required.

**Untested**:
A proposed hypothesis with no decisive completed `primary`/`replication` checks yet (including failed primary checks or auxiliary-only `control`/`break-it`/`context` checks, which never confer **Supported**).

**Pinned**:
A finding or hypothesis locked by the scientist so automatic synthesis passes do not reword or drop it.

## Migration note (v1.4)

When opening projects created in earlier versions of Deep Dive, some finding statuses may become stricter without altering your files or results:
- Findings previously labeled **Replicated** from paper passages, mixed data + paper checks, or unconfirmed multi-file datasets now display as **Reported** or **Supported** until two independent measured datasets have scientist-confirmed sampling records and comparable non-overlapping sample IDs.
- Findings previously backed only by auxiliary `control`, `break-it`, or `context` data checks (without a `primary` or `replication` link) now display as **Untested** until a primary check is linked.
- Existing projects lacking per-file content classification (`inputFileKinds`) continue to load cleanly using a conservative extension fallback for tabular and binary scientific data files.
