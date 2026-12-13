# article-engine-plugin

Claude Code plugin that harvests general concept signals from your sessions for the Article Engine.

At the end of each session a `SessionEnd` hook starts a detached harvest. It digests the transcript locally, asks `claude -p` (Haiku) to extract up to 5 concept signals, drops anything that looks sensitive, and pushes only the clean signals to a private engine repo. Raw transcript text never leaves the machine.

- Runtime: Node >= 20, git, ssh. No runtime npm dependencies.
- `dist/cli.mjs` is committed, so installing needs no build step.
- Development: `npm install && npm run build && npm test`.

Marketplace: `ryzeniclabs`. Plugin: `article-engine`.
