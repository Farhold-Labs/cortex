# Claude Code memory and context

## Phase 3 · Preservation proposal

Retain root CLAUDE.md safety principles, development and test gates, branch rules, release restrictions, mandatory cross-surface checks, migration rules and short architecture pointers. Keep owner decisions active if they constrain every task. Preserve snapshots in Git and leave the full changelog searchable.

| Existing file or section | Proposed destination or treatment | Load |
| --- | --- | --- |
| CLAUDE.md:33–130,131–154,197–213 | Keep workflow, test/release requirements and security essentials in root | Always |
| CLAUDE.md:155–195 | Cite docs/MEDIA-SECURITY.md, docs/federated-e2ee/ and attachment policy. Keep one mandatory constraint per protected boundary in root. | Topic detail on demand |
| CLAUDE.md:261–328 | Keep server/client map and mandatory generated-schema rule. Link detailed Community and audience design to docs/communities/ and docs/wave-access/. | Root summary always, details conditional |
| CLAUDE.md:335–372,406–415 | Index voice/calls, federation/key and auth detail using docs/direct-calls/, docs/federation-keys/ and session reference. Preserve release sequence in CHANGELOG.md. | Conditional |
| CLAUDE.md:215–260,416–474 | Put build, deployment and environment detail behind docs/BUILD-NATIVE.md and docs/DEPLOYMENT.md. Keep critical security configuration requirements visible. | Conditional |
| Cortex MEMORY.md and linked topic files | Keep concise indexed preferences, constraints and pointers. Retain all topic files. Compare session, upload, federation and schema notes with canonical policy before shortening duplicates. | Index if enabled, links on demand |
| README.md, OUTSTANDING-FEATURES.md, CHANGELOG.md | Keep user guide, roadmap and searchable release history in place. | On demand |

Phase 2 estimates remain about 16.9k to 8.9k startup tokens if both root and memory index load, with the same roughly 8k saving across modeled tasks. Actual settings precedence, effective permission scopes and context usage remain unverified. Resolve overlapping old and current E2EE phase descriptions and schema verification claims with the owner before editing any instructions. Moving mandatory requirements out of root can reduce adherence, so compare effective rule coverage before and after any approved change. No memory assets were changed.

## Phase 2 configuration and context estimates

The Cortex-specific memory tree contains 70 Markdown files. The 93-line index contains 69 Markdown topic links and no lines beginning with an import marker. Links support selective reads. Root `CLAUDE.md` contains the same subject areas as indexed topics such as cross-port authentication, federation signing, E2EE, media and wave access. This establishes overlap by topic. Paragraph-level duplication and contradictory instructions were not fully adjudicated.

The discovered client-local settings exposes a permissions key with 53 Bash allow entries. No bare Bash or universal Bash allow was found in the redacted metadata check. The file has no hooks or MCP configuration key. The scheduled task lock does not establish active task execution. Rule patterns, parent and managed layers, effective startup files and nested working-directory applicability remain unverified. Classify the client-local settings **OWNER REVIEW REQUIRED** pending rule-by-rule review. No finding of unsafe hooks or excessive effective permissions was established.

The table estimates repository-specific context only, using four bytes per token. The current base is about 16.9k tokens if the root file and index both load in full. The proposed base is 8.9k using a 24 KB root file and an approximately 11.6 KB index. Topic reads are modeled allowances for one task, not telemetry. Identical topic allowances in both columns make the base savings explicit.

| Session or task | Current estimate | Proposed estimate | Additional topic budget |
| --- | ---: | ---: | --- |
| Initial session | 16.9k | 8.9k | 0 |
| Server | 19.9k | 11.9k | 3k for API and persistence |
| Client | 19.4k | 11.4k | 2.5k for client and navigation |
| Federation | 21.9k | 13.9k | 5k for trust and key handling |
| Security review | 22.9k | 14.9k | 6k for policy and threat models |
| Deployment | 20.9k | 12.9k | 4k for build and operations |

Keep mandatory rules and owner decisions in the concise root file. Move historical version sequences to existing subsystem references, preserve original records through Git and links, and retain an indexed decision trail in topic files. Verify effective sources with Claude's memory and context views in representative sessions before adopting any change. Estimated recurring reduction is about 8k tokens under these assumptions. No Claude configuration or memory was changed.

## CORTEX-AI-001 — Large startup instruction file includes extensive version history

**Informational · Confirmed · Context management.** `CLAUDE.md:164–176,483–498` illustrates rolling version narratives alongside active security rules and a useful reference index. The 52,200-byte file costs roughly 13,050 tokens if loaded in full, using four bytes per token as a rough sizing heuristic. This is neither a tokenizer measurement nor a recorded session usage. Origin commit unverified.

| File | Bytes | Estimated tokens | Likely loading | Classification and preservation |
| --- | ---: | ---: | --- | --- |
| `CLAUDE.md` | 52,200 | 13,050 | Startup for project sessions | REORGANIZE. Retain active security and workflow constraints. Move extended version history into existing subject documentation with links and preserve original text in Git. A 24 KB primary file would save about 7,000 estimated startup tokens. Review extracted rules to avoid losing mandatory security details. |
| Cortex `MEMORY.md` | 15,553 | 3,890 | At startup if auto memory is enabled. Its 93 lines fit documented limits. | OWNER REVIEW REQUIRED. Keep indexed topics and essential preferences. Review overlaps with project instructions before moving any narrative to topic files. Savings unestimated. |
| `README.md` | 29,181 | 7,295 | Reference on demand in the sampled guidance | KEEP. Read relevant sections. No established startup savings. |
| `OUTSTANDING-FEATURES.md` | 18,379 | 4,595 | Roadmap reference on demand | KEEP. Preserve the completed/deferred distinction. No established startup savings. |
| `CHANGELOG.md` | 948,639 | 237,160 | Historical reference on demand | KEEP. Use version and feature searches. No established startup savings. |
| Cortex topic memory files | Individually inventoried | Varies | On demand under documented auto-memory defaults | KEEP pending content review. Preserve project decisions and links. |

No line beginning with an import marker was found in the root instructions search. The trailing reference list consists of descriptive paths. Anthropic documents that the first 200 lines or 25 KB of `MEMORY.md` load when automatic memory is enabled. Effective configuration and session context were not measured. [Anthropic Claude Code documentation](https://code.claude.com/docs/en/how-claude-code-works)

The repository root's ignored Claude directory contained a scheduled-task lock. An ignored client-local settings file declares an allow list. Rule contents, hooks, MCP, nested settings and sessions were not fully reviewed. No instruction manipulation finding is substantiated by the sampled source. Verify effective startup sources and compare context usage in a representative clean session before any owner-approved restructuring.
