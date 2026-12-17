---
name: collaborative-development-brief
description: Maintain development or substantial non-development proposals when drafting, revising, implementing, verifying or closing work. Apply a short workflow and fixed structure to new and existing proposals; add technical, interaction and security design only when relevant.
---

# Collaborative Development Brief

Maintain **方案** with one current specification, not a transcript of successive drafts. Ordinary questions need no proposal. Apply this workflow whenever maintaining a proposal, including one written before this skill.

## Workflow

1. **Locate.** Read `AGENTS.md`, `module-evolution`, `docs/project-memory/INDEX.md`, the owning decision, proposal and `docs/DOCUMENTATION_GOVERNANCE.md`. Inspect relevant source, tests, lessons and materials; check their applicability and evidence limits. Reuse actual paths and one owning decision across repositories. Project modules mean actual directories (`.` for workspace governance).
2. **Classify.** Compare the confirmed requirement, actual result and requested outcome using DOC-01—03: repair implementation that violates an unchanged requirement; revise this proposal when its goal remains but requirements/design change; create another for an independent goal, scope and completion criteria or an explicit user request. Missing intent stays pending; code proves behavior, not historical confirmation.
3. **Organize the responsible subsection.** Use the fixed template below for new or currently maintained proposals, not every untouched historical file. Name subsections by concrete objects and behaviors, using consistent terms. Keep each behavior's complete rule, conditions, outcomes, exceptions and confirmation status together. Other sections link to that subsection and add their own scope, implementation or verification detail rather than independently redefining the behavior. Define shared data/interfaces once and reference them. Split where independent understanding or revision needs it, not for every button or step. Add only relevant design/tradeoff, technical/compatibility, UI/interaction, security, test or rollback detail. Use a diagram/example only when it resolves ambiguity. Adopt only confirmed prototype portions; cite experiment coverage and frozen evidence. For security, identify protected data, trust boundaries, permitted operations and necessary existing controls; permission/data-access changes need explicit confirmation. Do not invent future services, abstractions or dependencies.
4. **Revise, then synchronize.** Before editing, locate the responsible original clauses, related references, interfaces and acceptance checks. Revise the complete rule first, then synchronize actually affected flow, interfaces, scope and acceptance; only then update the single current summary. Link to specific subsections; use stable IDs or anchors when frequently referenced, and maintain references after renaming or moving a subsection. Keep valid conditions, exceptions and confirmation sources. Put `已确认`, `候选建议`, `待确认` and exclusions beside the affected behavior. Move superseded detail to a clearly historical subsection or linked archive with a current entry; preserve needed saved versions and unresolved scope. Do not append another plan, acceptance section or current status at the bottom. Change reasons belong in the owning decision, not a second current specification.
5. **Confirm and execute.** Confirmation and execution authorization are distinct; reuse existing session authorization. Resolve uncovered changes to accepted behavior/scope before dependent work; continue independent authorized work. During implementation findings, return to step 2 and revise the original clauses, not a new appendix. Verify the confirmed scope and preserve actual failures and coverage. Planning reports document/review progress. Development completion, required acceptance, whole-proposal completion and saved versions follow the governance definitions; pending acceptance, confirmed deferrals and defects keep their real state and continuation.
6. **Check and save.** Check whether a behavior reads completely with its necessary references, has conflicting or duplicate independent definitions, and clearly distinguishes confirmed requirements from candidates and open questions. Verify that affected interfaces and acceptance checks match the revision, unaffected valid requirements remain, and rules/links are current. Summaries point to detail, design explains implementation, and acceptance cites the behavior and gives observable checks with concrete expected results; useful repetition for these roles is not another behavior definition. Run `python .agents/skills/module-evolution/scripts/check_memory.py --proposal <repository-relative-proposal-path>` for each new/maintained proposal; repeat `--proposal` for several. Structure checks do not prove semantic consistency or Agent behavior. Synchronize proposal detail and the decision's topic summary with the same facts/node. Follow the governance version order and existing authorization: save/reuse the confirmed baseline before dependent implementation; when commits are authorized, save scoped code/tests/docs after required checks, then record actual source versions in the owning records. Use the project's commit language and fields, preserve unrelated work and separate push authorization. Let Git identify a document's own commit; `module-evolution` records meaningful decisions and continuation.

## Fixed proposal template

Metadata belongs below the title, outside the four body modules. Preserve counterpart aliases (`对应项目记忆` / `关联决策`) and actual stage labels. Keep all four headings once, in this order; add only relevant subsections within them. A short non-applicable explanation is preferable to empty filler or removing a required module.

```markdown
# <方案标题>

- 开发事项：<item-id 与主题>
- 所属项目模块：<实际目录，中央治理用 .>
- 涉及项目模块：<实际目录，或无>
- 方案类型：开发方案 / 非开发方案
- 确认状态：<确认范围与来源，或草稿>
- 关联决策：<真实链接，或有理由的例外>
- 文档角色与复用/新建依据：<维护范围与理由>
- 方案结构：固定四模块

## 当前摘要
- 当前进展：
- 停止点：
- 下一步：

## 问题与目标
<问题、目标、必要背景与范围边界>

## 方案正文
<按对象和行为组织当前有效约定；条件、结果、例外和确认状态紧邻对应条款；具体小节引用承接共用规则与实现细节>

## 实施与完成标准
<实施顺序；引用对应行为条款的检查方法和具体通过条件；实际验证、未完成项及版本证据>
```

Paths and archive duties follow the governance rules. Detailed history stays linked from its responsible module; it does not become another current requirement. Each proposal keeps its own scope and progress when one decision owns several proposals.
