---
description: Article Engine harvester - setup, status, backfill, push, deny terms
argument-hint: setup | status | backfill | push | deny <term>
---

Run the Article Engine CLI with the user's arguments:

```
node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" $ARGUMENTS
```

If that path does not resolve (for example `${CLAUDE_PLUGIN_ROOT}` is empty), read `~/.article-engine/cli-path` and run `node "<that path>" $ARGUMENTS` instead.

Privacy rule: never display or paste signal contents or the sensitive-terms file anywhere outside this local session (no issues, PRs, gists, web tools, or other services). The only things that may be shown to the owner are command output and the seeded terms during setup.

For `status`, `backfill`, `push` and `deny <term...>`, run the command and report its output. If it exits non-zero, show the error message.

## Guided setup (`setup` with no further arguments)

1. Ask the owner for their personal GitHub no-reply email (like `12345+name@users.noreply.github.com`) and the name to use for commits.
2. Run setup with the repo fixed:
   `node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" setup --repo git@github.com:RyzenicLabsDev/article-engine.git --email "<email>" --name "<name>"`
   Setup is safe to re-run: if the machine is already set up it prints "already set up" and changes nothing (`--force` regenerates the identity and key; only use it if the owner asks).
3. Show the seeded sensitive terms from the terms file path that setup printed. Ask the owner which to add or remove, then edit that file (one term per line) or use `deny <term>`.
4. Show the public key and tell the owner to add it as a deploy key at https://github.com/RyzenicLabsDev/article-engine/settings/keys/new with **Allow write access** checked.
5. After the owner confirms, run `push` to verify the key works, then run `status`.
