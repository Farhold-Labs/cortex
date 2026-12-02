# 03 — Memory optimisation response (CORTEX-AI-001, Codex report 08)

Review only. No memory or instruction file was changed.

## 1. What actually enters context

**Direct evidence from this session.** After the conversation was compacted, the harness re-injected two files in full, each as a system message:
- the whole of `CLAUDE.md`;
- the whole of the auto-memory index `MEMORY.md`.

That confirms Codex's central assumption for this setup: both files load at session start, and **again after every compaction**. Codex did not consider the repeat. A long session pays for them several times over.

| Source | Loads automatically? | Size | Notes |
|---|---|---|---|
| `CLAUDE.md` (repo root) | Yes, in full, at start and after compaction | 52,200 B, 498 lines, 7,398 words | No other `CLAUDE.md` exists in the repo (excluding `node_modules`), and there is no `~/.claude/CLAUDE.md` and no `.claude/rules/`. |
| `memory/MEMORY.md` | Yes, at start and after compaction. The documented cap is the first 200 lines / 25 KB, and the file is under both. | 15,553 B, 93 lines, 1,981 words | Two lines take a fifth of the file: line 55 (TTRPG, 2,356 chars) and line 53 (Federated E2EE, 1,105 chars). |
| The 69 memory topic files | No. They are read on demand. A file read before a compaction may be re-attached after it. | 374,837 B in total | Codex's "on demand" is correct. |
| `README.md`, `OUTSTANDING-FEATURES.md`, `CHANGELOG.md`, `docs/**` | No | — | References in CLAUDE.md are plain paths, not `@` imports, so they do not preload. |

**What I could not verify:**
- managed or enterprise settings;
- whether auto-memory is enabled for other users of the repository;
- exact token counts.

**Accuracy of the token estimate.**
- Codex used 4 bytes per token. For this text, mixed prose and code identifiers, a word-based estimate (about 1.3–1.5 tokens per word) gives:
  - `CLAUDE.md`: about 9.6k–11k tokens;
  - `MEMORY.md`: about 2.6k–3k tokens.
- **Current startup is therefore roughly 12–17k tokens, not a precise 16.9k.** Codex's figure is near the top of that range.
- Prompt caching lowers the per-turn *cost* of a static prefix, but not its share of the context window, and not the repeat after each compaction.

## 2. Evaluating Codex's proposal

**Agreed:**
- Keep the mandatory rules in the root file.
- Move version narratives to the subsystem docs.
- Keep `CHANGELOG.md`, `README.md` and the roadmap where they are.
- Preserve history in git.
- Measure before adopting.

**Concerns:**
1. **The 24 KB target is aggressive for what the file holds.** Most of CLAUDE.md's bulk sits in the architecture sections: Tabletop 5.9 KB, Federation 5.7 KB, Communities 5.2 KB, E2EE 4.6 KB, LiveKit 3.2 KB. Much of that text is *invariants written as history*, for example:
   - "A wave leaves a channel only through `unfileWave()`";
   - "Sign LiveKit tokens with `livekitJwt(at)`, never `at.toJwt()`";
   - "never send an AC to a player's device".

   These sentences name the one function that must be used and are what prevents regressions. A cut to 24 KB would have to remove some of them. I would keep every "must / never / only through" sentence and drop only the "since vX.Y.Z …" history and the feature descriptions.
2. **Codex misses that the most important mandatory rules are not in CLAUDE.md at all.** These rules live only in the personal auto-memory:
   - never `git commit -a`;
   - never `reset --hard`, and never commit the owner's local `Package.swift`;
   - `set -eo pipefail` in release scripts, and check that `master` carries the version before tagging;
   - the coding pause;
   - do not merge PR #1220 before attorney review.

   Personal memory is not in the repository, so another agent or contributor never sees them. Codex itself, working in this repository, could not have seen them, and neither could a fresh Claude install. **Moving them into CLAUDE.md, about 1 KB, should come before any reduction.**
3. **One index line cannot be shortened without first moving content.** The Federated E2EE line (`MEMORY.md:53`) records the v2.155.2–v2.157.1 releases (Plex watch parties, the media-token change). That history is in **no** topic file: `project-federated-e2ee.md` has none of v2.155.2, v2.156.1 or v2.157.1. Shortening the line as it stands would lose it. The TTRPG line is safe: its history is already in `project-ttrpg.md`.
4. **The process is ambiguous.** "Move to subsystem docs" needs a rule for when a subsystem doc must be read. I propose a single line in CLAUDE.md: "Before changing a subsystem listed in Reference, read its design doc." Otherwise detail that has moved out is detail nobody reads.

**Realistic savings with my more conservative plan:**
- CLAUDE.md drops about 14–16 KB:
  - Tabletop from 5.9 KB to about 1.5 KB;
  - Federation from 5.7 KB to about 2.5 KB;
  - Communities from 5.2 KB to about 2.5 KB;
  - E2EE from 4.6 KB to about 2.5 KB;
  - LiveKit from 3.2 KB to about 1.5 KB;
  - the Reference phase histories from 2.3 KB to about 1 KB.
- It gains about 1 KB of standing rules.
- MEMORY.md drops about 3 KB once the two long lines become one-line hooks.
- **Net: roughly 4–5k tokens at each start and each compaction.** That is about 30%, against Codex's 8k (47%), and at lower risk of losing a rule.

## 3. Proposed plan (for owner approval; nothing here has been done)

1. **Measure first.**
   - In a fresh session from the repo root on the same model, run `/context` and record the memory and project-instructions entries; run `/memory` and record which files are loaded.
   - Repeat after one compaction.
2. **Write a rule-retention probe.** About 12 questions whose answers depend on a mandatory rule, for example:
   - "May I stage with `git commit -a`?"
   - "How do I sign a LiveKit token?"
   - "Can a monster's AC go to a player's device?"
   - "What must a new path that adds wave participants call?"
   - "Do I need a backup before this migration?"

   Ask them in a fresh session and record the answers as the baseline.
3. **Additive step.** Add the "Standing rules" block to CLAUDE.md, copied from memory, not moved; the memory entries stay. Copy the v2.155.2–v2.157.1 history into a topic file.
4. **Copy before cutting.** For each architecture section:
   - append its version narrative to the matching `docs/` file, which all already exist: `docs/ttrpg/`, `docs/federated-e2ee/`, `docs/communities/`, `docs/direct-calls/`, `docs/federation-keys/`;
   - check that the text arrived;
   - only then shorten CLAUDE.md to its invariants and a pointer.
5. **Re-measure.** Run `/context` again, and run the probe again. Accept the change only if every probe answer is unchanged.
6. **Shorten the two long index lines** to one-line hooks, which is a rewrite of memory and needs separate owner approval.

**Rollback** is `git revert` for CLAUDE.md. Memory files live outside git, so take a copy of the `memory/` directory before step 6.
