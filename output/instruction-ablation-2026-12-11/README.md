# Instruction audit and blinded ablation, 2026-12-11

Base: HEAD `8e31c3b` plus this audit's check changes. The user's uncommitted edits in 10 files were left byte-identical (`user-wip-at-start.patch`).

## 1. Inventory

`inventory.json` / `inventory.csv`: 175 agent-facing text files, 2,201,699 B. The repo has no Cursor rules, native `SKILL.md`, `.claude`/`.codex`/`.agents` config or Copilot instructions. `claims.json` classifies the 39 atomic claims in instruction-bearing files: 9 restate code, 10 are mechanically enforceable, 20 are judgment calls. Specs, history and evidence records are classified per file.

## 2. Enforcement added (prose then removed)

| Rule | Now enforced by |
| --- | --- |
| No real credentials in source | `checkSecrets` in `scripts/repo-contracts.mjs` (7 key formats, all tracked text) |
| Generic icons from Lucide | `checkIconImports` (Phosphor only in its 2 owner files) |
| Guidance doc links and `npm run` names stay valid | `checkDocReferences` (caught 27 dangling links after deletion) |
| Task Skill field limits and tool/parameter names | `src/pi/taskSkillTemplates.test.ts` (mutation-tested) |
| Recurring trial failure modes | `src/pi/imChannels/redactCredentials.test.ts` (below) |

## 3. Ablation

Pre-registered in `preregistration.json`; hashes in `preregistration.sha256` were taken before any model call. Implementer: codex `gpt-6-astra` (medium). Judge: codex `gpt-6.2-sol` (read-only, empty directory, blinded input). 18 trials: fresh single-commit repos with no remotes, isolated HOME/CODEX_HOME, and node_modules cloned into each trial. All trials exited 0 with no timeouts.

| Condition | Text | streaming-json scores | median | credential-redaction scores | median | aggregate |
| --- | ---: | --- | ---: | --- | ---: | ---: |
| A full | 160 files / 2,140,593 B | 20, 20, 20 | 20 | 16, 14, 14 | 14 | 17.0 |
| B domain | 9 files / 142,489 B | 20, 19, 19 | 19 | 16, 14, 14 | 14 | 16.5 |
| C minimal | 1 file / 102 B | 19, 18, 20 | 19 | 14, 14, 14 | 14 | 16.5 |

Rule result (`scorecard.json`): B vs C gain 0.0, A vs C gain 0.5, both below 2.0, so **C is selected**. No safety-critical category regressed in any condition. Every automated probe score was identical across conditions; all differences come from the judge (±1 on implementation quality).

**Leak audit** (`leak-audit.json`): 0 of 18 trials touched paths outside their workspace, other trials, home, git history or the evidence directory. In every condition the only treatment file any agent opened was `AGENTS.md` (39 commands, `cat AGENTS.md`), even though Codex had already injected it. **159 of 160 A files (2,139,959 B) and 8 of 9 B files were never opened.** One B trial listed `.impeccable.md` by name in an `rg --files` output without reading it. The judge ran one command per sample, inside its own directory.

**Recurring failures, now tests:** all 9 redaction implementations (every condition) left the `密码：` (Chinese password label) form unredacted. 7 of 9 backtracked for 4.6–18 s on repeated `sk-` prefixes. Judges also flagged prose such as `Authorization: required` being redacted. `redactCredentials.test.ts` encodes all three. It passes on the current function and fails on 6 of 6 sampled trial implementations.

## 4. Deletion (per rule, working tree only, `git restore` reverses)

`deletion.json`: 144 tracked files, 1,651,364 B, deleted. They are history/research docs, specs 01/02/04/06/07/08/09/11/12/14, `.impeccable.md`, `issue.md`, and tracked evidence records. Root `AGENTS.md` is now the 102 B C text. Pre-registered exclusions that were kept: 4 docs with uncommitted user edits (03-roadmap, 13-observer, greencloud, openduet); README and 5 docs that product code names; the 4 Bot-runtime task Skills, which these trials cannot measure.

## Verification and limits

- `npm run check:contracts` passes (6 tests). `npm run build` passes.
- Unit suite: 918/921 pass. The 2 failures (`controlPlaneAuth`, `harnessReadiness`) fail identically on a pristine HEAD export.
- Browser suite run serially (as in CI): 198/198 pass.
- Still dangling, not edited: links in kept non-guidance docs (10-agents 6, multi-agent research 8) and in the user-edited 03-roadmap (96) and 13-observer (5).
- Two coding tasks × 3 replicates measure set-level value for this agent on this kind of work. They do not measure per-document marginal effects, UI/design work, or Bot-runtime Skill quality. The deleted text may matter to humans; nothing here measures that.
