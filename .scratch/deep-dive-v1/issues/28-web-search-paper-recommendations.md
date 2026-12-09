# 28: Web-search recommendations for external papers and online resources

**What to build:** Give the user a dedicated way to search the web for related external papers, preprints, benchmarks, datasets, and online resources relevant to their board — surfacing them as clean suggestion cards that can be opened in the browser or added directly into the board.

**Blocked by:** 26

**Status:** ready

**Implement with:** `implement`

- [ ] Add a **"Find online"** (web search) button in the board top bar opening a compact popover/modal where the user can either enter a custom search query/topic OR click `"Find related papers & resources"` based on the board's current sources and interest profile.
- [ ] Add `POST /api/boards/:boardId/web-search` (`{ query?: string }`) that records `{ action: "web-search", query }` in `interaction-log.jsonl` and launches a targeted (non-blocking/parallel) agent run focused specifically on searching the web (PubMed, bioRxiv, arXiv, GitHub, benchmark datasets, web tools/protocols) for high-value external papers and online resources not already in `sources/`, creating clean **suggestion cards** (`kind: "suggestion"`, `link: "https://..."`, clear concise `reason`, clean visual preview/badge, never duplicating existing sources or cards).
- [ ] Support adding **both** open-access PDFs AND non-PDF web resources (e.g. GitHub repositories, dataset pages, web articles, documentation) to the board from a paper/web suggestion card:
  - Keep the existing `"Open link"` and `"Add as source"` PDF download flow (with open-access PDF / `citation_pdf_url` discovery + file-chooser fallback).
  - For web pages that are not PDFs (or when `"Save web page"` / `"Add as source"` encounters an HTML resource the user wants to bring in), allow saving a clean text/markdown snapshot of the fetched web resource into `sources/` (strictly `http`/`https`, bounded size, sanitized filename `.md`/`.txt`, triggering a board run) OR falling back cleanly to the file chooser for paywalled papers!
- [ ] Update `src/server/run-instruction.ts` and `src/agent-programs/fake-agent-program.ts` to handle `web-search` actions and proactively recommend relevant web-found papers/resources cleanly.
- [ ] All main tests pass (`npm run typecheck`, `npm run build`, `npm test`, `env -u ANTIGRAVITY_APP_DATA_DIR npm test`), including tests for `POST /api/boards/:id/web-search`, web suggestion creation, PDF + non-PDF web resource handling, and headless Chromium dark/light verification.
