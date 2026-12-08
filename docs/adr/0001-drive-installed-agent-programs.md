---
status: accepted
---

# Drive installed agent programs instead of calling model APIs

Deep Dive needs a model that can read sources, write and run analysis code, and write cards. We decided that Deep Dive starts an agent program already installed and signed in on the user's machine (Claude Code, Codex, Antigravity), as T3 Code does, and does not call model APIs with keys. The agent program already reads files, runs code and uses the user's existing subscriptions; with model APIs we would have to build file reading and safe code execution ourselves.

## Considered Options

- **Call model APIs with keys through a multi-provider library.** Rejected: it reaches any model, but the tool loop, file reading and code execution become our work, and subscriptions do not apply.
- **Fork T3 Code.** Rejected: it brings ten agent programs for free, but its code is built around coding threads and a board would fight it.

## Consequences

- "Any provider and any model" means "any supported agent program and the models it offers", not any model behind an API key.
- Each supported agent program needs its own small piece of code in Deep Dive.
