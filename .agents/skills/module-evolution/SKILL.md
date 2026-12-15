---
name: module-evolution
description: Preserve project decisions, meaningful discussion milestones, progress, and exact continuation points across sessions. Use for development or non-development project topics that need durable continuity when planning, changing scope, verifying, pausing, or resuming. Ordinary questions without a lasting conclusion do not need a record.
---

# Module Evolution

Maintain **决策记录**: meaningful decisions, confirmation sources, actual progress and exact continuation. Recording a candidate does not confirm it.

## Locate

Follow `AGENTS.md` and `docs/DOCUMENTATION_GOVERNANCE.md`. Start at `docs/project-memory/INDEX.md`, then the relevant decision, proposals and evidence. Read relevant lessons by summary or decision link; check their applicability and validation limits.

Keep one active decision per continuing topic across repositories, directly in `docs/project-memory/items/`; history goes in `archive/`, proposals in `docs/development/items/`. Reuse actual paths and filenames. Existing child-repository pointers may link to these shared records. Project modules mean actual directories (`.` for governance); project navigation stays in `docs/PROJECTS.md`. If `project-memory` is selected, use these same records.

## Record meaningful changes

Update an existing candidate for wording or detail refinements. Add a node for a meaningful confirmation, scope change, progress/evidence change, correction or pause/resume that matters to continuation. Ordinary answers, repeated explanations and transient investigations do not automatically create files. Preserve useful unresolved questions with their actual status.

Use evidence labels:
- `[用户确认]`: explicitly accepted by the user.
- `[代码证据]`: proved by code, tests, commits or trusted artifacts; state coverage.
- `[现状重建]`: reconstructed facts; historical intent is unknown.
- `[候选建议]`: not accepted.
- `[待确认]`: unresolved or ambiguous.

Only explicit user confirmation or an authoritative decision establishes adoption. Keep the source and exact supersession. Plans, prototypes, old tests and version numbers do not prove completion.

At a useful retrospective, reuse or add a lesson under `docs/LESSONS_LEARNED.md` following the governance fields, stable `LL-xxx` anchors and evidence/status rules. Preserve unknown causes, original failures, applicability and validation limits; one retry supports only its conditions. Link the lesson and source decision; adopted requirements stay at their authoritative rule, progress stays in decisions/proposals. A lesson alone does not authorize changing confirmed scope.

## Record shape

```markdown
- 开发事项：<item-id and topic>
- 所属项目模块：<actual directory, or .>
- 涉及项目模块：<actual directories, or 无>
- 关联方案：<real links or explained absence/gap>
```

Link applicable lessons with `关联经验教训`; omit unused fields. Near the start, maintain one full `当前进展`, `停止点` and `下一步`. Identify the priority when several proposals exist; distinguish a proposal not needed from a missing required specification. Avoid empty proposals or invented paths.

Keep each logical section once:
1. `事项目标`: outcome, boundaries and completion criteria.
2. `规划基线`: stable IDs and actual states: 未开始、进行中、完成、延期、取消.
3. `决策记录`: node/date when known, source, conclusion, reason, impact and supersession.
4. `推进状态`: actual completed, current, deferred and verified results; link evidence.
5. `继续入口`: reference the summary, adding exact next action, prerequisites, blockers and evidence entry.

Keep old aliases: `开发状态` / `推进状态`, `对应开发文档` / `关联方案`, `对应项目记忆` / `关联决策`; use one equivalent section/field. Link each proposal and its owning decision both ways. Detailed design stays in the proposal. Compute progress only from known baseline items; leave unknown percentages unknown.

## Synchronize and finish

Verify facts, then update affected proposal detail and the decision's topic summary in the same turn with the same node/date when known. Synchronize meaning and boundaries rather than copying full text; update the index only when short status or links change. Keep document readiness, development, required acceptance and saved versions distinct. Respect existing authorization; recording a node grants no new action.

At development completion, follow the governance version order and record the actual confirmed document baseline, source commits by repository, proposal ID/path and validation coverage. When a commit is required and authorized, a missing commit leaves the run pending submission; record its exact blocker and saved work. Otherwise preserve the actual uncommitted state without inventing authorization. Keep push status separate. Let Git identify a document's own commit to avoid circular backfilling. Archive superseded detail when it obscures continuation, with links both ways; preserve unresolved scope, current requirements and frozen evidence. Cite prototype adoption/review and experiment coverage.

Before finishing a state-changing turn (commit and push only when authorized by the user or this project):
1. Preserve unrelated work and actual confirmation scope. Review semantic repetition, status consistency, applicable lesson links and supersession separately from mechanical checks.
2. Run `python .agents/skills/module-evolution/scripts/check_memory.py` from the workspace or use `--root <workspace>`; if the checker changed, also run `test_check_memory.py` beside it. These check structure/links, not product acceptance.
3. End with `项目记忆：已更新 — <record and changes>` or `项目记忆：无需更新 — <reason>`.
