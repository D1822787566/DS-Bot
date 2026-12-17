"""Run with python .agents/skills/module-evolution/scripts/test_check_memory.py."""
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess
import sys
import unittest
from check_memory import REQUIRED_HEADINGS, validate

class MemoryLayoutTests(unittest.TestCase):
    def setUp(self):
        self.directory=TemporaryDirectory(); self.addCleanup(self.directory.cleanup)
        self.root=Path(self.directory.name); self.memory=self.root/'docs/project-memory'; self.items=self.memory/'items'; self.items.mkdir(parents=True)
        self.body='\n'.join(['- 开发事项：topic','- 所属项目模块：project','- 涉及项目模块：无','- 对应开发文档：缺口：现有规格待核对。','']+list(REQUIRED_HEADINGS))+'\n'
        self.item=self.items/'topic.md'; self.item.write_text(self.body,encoding='utf-8')
        self.index=self.memory/'INDEX.md'; self.index.write_text('[topic](items/topic.md)\n',encoding='utf-8')
    def assert_error(self,msg):
        errors,_=validate(self.root); self.assertTrue(any(msg in e for e in errors),errors)
    def test_valid_items(self): self.assertEqual(validate(self.root),( [],1))
    def test_missing_index(self): self.index.unlink(); self.assert_error('missing index:')
    def test_missing_items(self): self.item.unlink(); self.items.rmdir(); self.assert_error('missing items directory:')
    def test_missing_index_target(self): self.item.unlink(); self.assert_error('missing index target:')
    def test_required_sections(self): self.item.write_text('- 所属项目模块：project\n- 涉及项目模块：无\n## 事项目标\n',encoding='utf-8'); self.assert_error('missing heading')
    def test_unindexed_item(self): (self.items/'orphan.md').write_text(self.body,encoding='utf-8'); self.assert_error('unindexed active item:')
    def test_legacy_module_directory(self): d=self.memory/'project'; d.mkdir(); self.assert_error('legacy module directory:')
    def test_missing_project_field(self): self.item.write_text('\n'.join(REQUIRED_HEADINGS),encoding='utf-8'); self.assert_error('missing item field')
    def test_broken_record_link(self): self.item.write_text(self.body+'[missing](missing.md)\n',encoding='utf-8'); self.assert_error('missing link target:')
    def test_archive_is_ignored(self): archive=self.memory/'archive'; archive.mkdir(); (archive/'old.md').write_text('history',encoding='utf-8'); self.assertEqual(validate(self.root),( [],1))
    def test_development_items_require_project_fields(self):
        dev=self.root/'docs/development/items'; dev.mkdir(parents=True); (dev/'x.md').write_text('# x\n',encoding='utf-8'); self.assert_error('missing development field')

    def development(self, body=None, indexed=True):
        path = self.root / 'docs/development/items/topic-development.md'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body or '- 开发事项：topic\n- 所属项目模块：project\n- 涉及项目模块：无\n- 对应项目记忆：[topic](../../project-memory/items/topic.md)\n', encoding='utf-8')
        if indexed:
            self.index.write_text(self.index.read_text(encoding='utf-8') + '[方案](../development/items/topic-development.md)\n', encoding='utf-8')
        return path

    def test_missing_counterpart_in_backticks(self):
        self.item.write_text(self.body.replace('缺口：现有规格待核对。', '`../../development/items/missing.md`'), encoding='utf-8')
        self.assert_error('missing counterpart target:')

    def test_missing_development_counterpart_in_backticks(self):
        self.development('- 开发事项：topic\n- 所属项目模块：project\n- 涉及项目模块：无\n- 对应项目记忆：`../../project-memory/items/missing.md`\n')
        self.assert_error('missing counterpart target:')

    def test_real_counterpart_in_backticks(self):
        self.development()
        self.item.write_text(self.body.replace('缺口：现有规格待核对。', '`../../development/items/topic-development.md`'), encoding='utf-8')
        self.assertEqual(validate(self.root), ([], 1))

    def test_legacy_filename_can_link_real_document(self):
        self.development()
        self.item.write_text(self.body.replace('缺口：现有规格待核对。', '[existing](../../development/items/topic-development.md)'), encoding='utf-8')
        self.assertEqual(validate(self.root), ([], 1))

    def test_counterpart_must_link_back(self):
        self.development('- 开发事项：topic\n- 所属项目模块：project\n- 涉及项目模块：无\n- 对应项目记忆：无需独立项目记忆：仅作一次性证据。\n')
        self.item.write_text(self.body.replace('缺口：现有规格待核对。', '[dev](../../development/items/topic-development.md)'), encoding='utf-8')
        self.assert_error('counterpart does not link back:')

    def test_governance_needs_no_placeholder_specification(self):
        self.item.write_text(self.body.replace('缺口：现有规格待核对。', '无需独立开发文档：规则维护于既有工作区治理。'), encoding='utf-8')
        self.assertEqual(validate(self.root), ([], 1))

    def test_counterpart_gap_requires_reason(self):
        self.item.write_text(self.body.replace('缺口：现有规格待核对。', '缺口：'), encoding='utf-8')
        self.assert_error('counterpart requires links or an explained exception:')

    def test_empty_counterpart_field_is_rejected(self):
        self.item.write_text(self.body.replace('缺口：现有规格待核对。', ''), encoding='utf-8')
        self.assert_error('counterpart requires links or an explained exception:')

    def test_missing_counterpart_field(self):
        self.item.write_text(self.body.replace('- 对应开发文档：缺口：现有规格待核对。\n', ''), encoding='utf-8')
        self.assert_error('missing item field - 对应开发文档：')

    def test_counterpart_escape_is_rejected(self):
        self.item.write_text(self.body.replace('缺口：现有规格待核对。', '`../../../../outside.md`'), encoding='utf-8')
        self.assert_error('counterpart escapes workspace:')

    def test_development_counterpart_must_be_active_memory(self):
        outside = self.memory / 'archive/old.md'
        outside.parent.mkdir()
        outside.write_text('history', encoding='utf-8')
        self.development('- 开发事项：topic\n- 所属项目模块：project\n- 涉及项目模块：无\n- 对应项目记忆：[old](../../project-memory/archive/old.md)\n')
        self.assert_error('counterpart is not an active memory item:')

    def test_nested_memory_items_are_rejected(self):
        (self.items / 'nested').mkdir()
        self.assert_error('nested item directory:')

    def test_nested_development_items_are_rejected(self):
        self.development()
        (self.root / 'docs/development/items/nested').mkdir()
        self.assert_error('nested item directory:')

    def test_duplicate_required_heading_is_rejected(self):
        self.item.write_text(self.body + '## 决策记录\n', encoding='utf-8')
        self.assert_error('duplicate heading ## 决策记录')

    def test_duplicate_indexed_memory_is_rejected(self):
        self.index.write_text('[one](items/topic.md)\n[two](items/topic.md)\n', encoding='utf-8')
        self.assert_error('duplicate indexed item:')

    def test_root_entry_links_are_checked(self):
        (self.root / 'docs/README.md').write_text('[missing](missing.md)\n', encoding='utf-8')
        self.assert_error('missing link target:')

    def test_orphan_proposal_without_old_registry_is_rejected(self):
        self.development(indexed=False)
        self.assert_error('unreachable proposal:')

    def test_proposal_is_reachable_through_its_decision(self):
        self.development(indexed=False)
        self.item.write_text(self.body.replace('缺口：现有规格待核对。', '[方案](../../development/items/topic-development.md)'), encoding='utf-8')
        self.assertEqual(validate(self.root), ([], 1))

    def test_archive_directory_can_be_linked_from_index(self):
        (self.memory / 'archive').mkdir()
        self.index.write_text('[topic](items/topic.md)\n[history](archive/)\n', encoding='utf-8')
        self.assertEqual(validate(self.root), ([], 1))

    def test_shared_record_for_supporting_document(self):
        main = self.development()
        support = self.root / 'docs/development/items/contract.md'
        support.write_text('- 开发事项：topic\n- 所属项目模块：project\n- 涉及项目模块：无\n- 对应项目记忆：[topic](../../project-memory/items/topic.md)\n', encoding='utf-8')
        main.write_text(main.read_text(encoding='utf-8') + '[独立细节](contract.md)\n', encoding='utf-8')
        self.assertEqual(validate(self.root), ([], 1))

    def test_non_development_decision_without_proposal(self):
        self.item.write_text(self.body.replace('- 对应开发文档：缺口：现有规格待核对。', '- 关联方案：当前无需方案：本主题已有明确结论，暂不需要系统展开。').replace('## 开发状态', '## 推进状态'), encoding='utf-8')
        self.assertEqual(validate(self.root), ([], 1))

    def test_no_proposal_exception_requires_reason(self):
        self.item.write_text(self.body.replace('缺口：现有规格待核对。', '当前无需方案： '), encoding='utf-8')
        self.assert_error('counterpart requires links or an explained exception:')

    def test_both_progress_heading_aliases_are_rejected(self):
        self.item.write_text(self.body + '## 推进状态\n', encoding='utf-8')
        self.assert_error('duplicate heading')

    def test_new_counterpart_fields_work_both_ways(self):
        plan = self.development(indexed=False)
        plan.write_text(plan.read_text(encoding='utf-8').replace('- 对应项目记忆：', '- 关联决策：'), encoding='utf-8')
        self.item.write_text(self.body.replace('- 对应开发文档：缺口：现有规格待核对。', '- 关联方案：[方案](../../development/items/topic-development.md)'), encoding='utf-8')
        self.assertEqual(validate(self.root), ([], 1))

    def test_mixed_legacy_and_new_counterpart_fields_work(self):
        self.development(indexed=False)
        self.item.write_text(self.body.replace('- 对应开发文档：缺口：现有规格待核对。', '- 关联方案：`../../development/items/topic-development.md`'), encoding='utf-8')
        self.assertEqual(validate(self.root), ([], 1))

    def test_duplicate_counterpart_aliases_are_rejected(self):
        self.item.write_text(self.body + '- 关联方案：当前无需方案：当前只记录结论。\n', encoding='utf-8')
        self.assert_error('duplicate counterpart or ownership field')

    def test_empty_new_decision_field_is_rejected(self):
        self.development('- 开发事项：topic\n- 所属项目模块：project\n- 涉及项目模块：无\n- 关联决策：\n')
        self.assert_error('counterpart requires links or an explained exception:')

    def test_new_counterpart_requires_real_reverse_link(self):
        self.development('- 开发事项：topic\n- 所属项目模块：project\n- 涉及项目模块：无\n- 关联决策：无需独立决策：只保存单次验证材料。\n')
        self.item.write_text(self.body.replace('- 对应开发文档：缺口：现有规格待核对。', '- 关联方案：[方案](../../development/items/topic-development.md)'), encoding='utf-8')
        self.assert_error('counterpart does not link back:')

    def test_multiple_proposals_for_one_decision_are_reachable(self):
        main = self.development(indexed=False)
        second = main.with_name('another-plan.md')
        second.write_text(main.read_text(encoding='utf-8'), encoding='utf-8')
        self.item.write_text(self.body.replace('缺口：现有规格待核对。', '[方案一](../../development/items/topic-development.md)、[方案二](../../development/items/another-plan.md)'), encoding='utf-8')
        self.assertEqual(validate(self.root), ([], 1))

    def test_orphan_cycle_does_not_satisfy_reachability(self):
        first = self.development(indexed=False)
        second = first.with_name('orphan-two.md')
        second.write_text(first.read_text(encoding='utf-8') + '[一](topic-development.md)\n', encoding='utf-8')
        first.write_text(first.read_text(encoding='utf-8') + '[二](orphan-two.md)\n', encoding='utf-8')
        self.assert_error('unreachable proposal:')

    def test_old_registry_does_not_hide_orphan_proposal(self):
        self.development(indexed=False)
        (self.root / 'docs/BUSINESS_MODULES.md').write_text('[old](development/items/topic-development.md)\n', encoding='utf-8')
        self.assert_error('unreachable proposal:')

    def test_archive_link_does_not_make_active_proposal_reachable(self):
        self.development(indexed=False)
        archive = self.memory / 'archive'
        archive.mkdir()
        (archive / 'old.md').write_text('[旧方案](../../development/items/topic-development.md)\n', encoding='utf-8')
        self.index.write_text(self.index.read_text(encoding='utf-8') + '[旧材料](archive/old.md)\n', encoding='utf-8')
        self.assert_error('unreachable proposal:')

    def test_external_repository_specification_is_preserved(self):
        specification = self.root / 'project/docs/specification.md'
        specification.parent.mkdir(parents=True)
        specification.write_text('# existing specification\n', encoding='utf-8')
        self.item.write_text(self.body.replace('缺口：现有规格待核对。', '[existing](../../../project/docs/specification.md)'), encoding='utf-8')
        self.assertEqual(validate(self.root), ([], 1))

    def fixed_proposal(self, body=None):
        path = self.root / 'docs/development/items/fixed-development.md'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body or '\n'.join([
            '# 固定方案', '',
            '- 开发事项：topic', '- 所属项目模块：project', '- 涉及项目模块：无',
            '- 对应项目记忆：`../../project-memory/items/topic.md`', '- 方案结构：固定四模块',
            '', '## 当前摘要', '## 问题与目标', '## 方案正文', '## 实施与完成标准',
        ]) + '\n', encoding='utf-8')
        self.item.write_text(self.body.replace('缺口：现有规格待核对。', '`../../development/items/fixed-development.md`'), encoding='utf-8')
        self.index.write_text(self.index.read_text(encoding='utf-8') + '[固定方案](../development/items/fixed-development.md)\n', encoding='utf-8')
        return path

    def test_fixed_proposal_shape_passes(self):
        self.fixed_proposal()
        self.assertEqual(validate(self.root), ([], 1))

    def test_fixed_proposal_rejects_missing_module(self):
        path = self.fixed_proposal()
        path.write_text(path.read_text(encoding='utf-8').replace('## 方案正文\n', ''), encoding='utf-8')
        self.assert_error('fixed proposal missing heading ## 方案正文')

    def test_fixed_proposal_rejects_extra_top_level_module(self):
        path = self.fixed_proposal()
        path.write_text(path.read_text(encoding='utf-8') + '## 补充实施方案\n', encoding='utf-8')
        self.assert_error('fixed proposal has unexpected top-level heading(s)')

    def test_legacy_unmarked_proposal_remains_compatible(self):
        path = self.development()
        path.write_text(path.read_text(encoding='utf-8') + '## 历史自定义章节\n', encoding='utf-8')
        self.assertEqual(validate(self.root), ([], 1))

    def test_fixed_proposal_rejects_duplicate_module(self):
        path = self.fixed_proposal()
        path.write_text(path.read_text(encoding='utf-8') + '## 方案正文\n', encoding='utf-8')
        self.assert_error('fixed proposal duplicate heading ## 方案正文')

    def test_fixed_proposal_rejects_reordered_modules(self):
        path = self.fixed_proposal()
        text = path.read_text(encoding='utf-8').replace('## 问题与目标\n## 方案正文', '## 方案正文\n## 问题与目标')
        path.write_text(text, encoding='utf-8')
        self.assert_error('fixed proposal headings are out of order')

    def test_fixed_proposal_ignores_fenced_examples(self):
        path = self.fixed_proposal()
        for fence in ('```', '~~~', '````'):
            with self.subTest(fence=fence):
                text = path.read_text(encoding='utf-8')
                path.write_text(text + f'{fence}markdown\n## 示例模块\n# 示例标题\n- 方案结构：非元数据\n```\n{fence}\n', encoding='utf-8')
                self.assertEqual(validate(self.root), ([], 1))
                path.write_text(text, encoding='utf-8')

    def test_fixed_proposal_checks_after_closing_fence(self):
        path = self.fixed_proposal()
        path.write_text(path.read_text(encoding='utf-8') + '```markdown\n## 示例\n````\n## 补充设计\n', encoding='utf-8')
        self.assert_error('unexpected top-level heading(s): ## 补充设计')

    def test_fixed_proposal_accepts_subsections_and_markdown_heading_spacing(self):
        path = self.fixed_proposal()
        text = path.read_text(encoding='utf-8').replace('## 方案正文', '  ##\t方案正文 ##')
        path.write_text(text + '### 技术细节\n#### 例外\n', encoding='utf-8')
        self.assertEqual(validate(self.root), ([], 1))

    def test_explicit_proposal_cannot_bypass_template_by_omitting_marker(self):
        path = self.fixed_proposal()
        path.write_text(path.read_text(encoding='utf-8').replace('- 方案结构：固定四模块\n', ''), encoding='utf-8')
        errors, _ = validate(self.root, (path,))
        self.assertTrue(any('requires exactly one - 方案结构：固定四模块 marker' in e for e in errors), errors)

    def test_explicit_proposal_path_is_relative_to_root(self):
        path = self.fixed_proposal()
        self.assertEqual(validate(self.root, (path.relative_to(self.root),)), ([], 1))

    def test_explicit_proposal_paths_can_repeat_without_modification(self):
        path = self.fixed_proposal()
        before = path.read_bytes()
        self.assertEqual(validate(self.root, (path, path)), ([], 1))
        self.assertEqual(before, path.read_bytes())

    def test_explicit_proposal_rejects_missing_or_outside_or_non_proposal_path(self):
        for path in (Path('docs/development/items/missing.md'), Path('../outside.md'), self.item):
            with self.subTest(path=path):
                errors, _ = validate(self.root, (path,))
                self.assertTrue(any('--proposal target is not a direct proposal file:' in e for e in errors), errors)

    def test_template_marker_rejects_unknown_value(self):
        path = self.fixed_proposal()
        path.write_text(path.read_text(encoding='utf-8').replace('固定四模块', '未知模板'), encoding='utf-8')
        self.assert_error('requires exactly one - 方案结构：固定四模块 marker')

    def test_template_marker_rejects_duplicates(self):
        path = self.fixed_proposal()
        path.write_text(path.read_text(encoding='utf-8').replace('- 方案结构：固定四模块', '- 方案结构：固定四模块\n- 方案结构：固定四模块'), encoding='utf-8')
        self.assert_error('requires exactly one - 方案结构：固定四模块 marker')

    def test_template_marker_must_precede_body(self):
        path = self.fixed_proposal()
        text = path.read_text(encoding='utf-8').replace('- 方案结构：固定四模块\n', '')
        path.write_text(text + '- 方案结构：固定四模块\n', encoding='utf-8')
        self.assert_error('marker must precede the body')

    def test_fixed_proposal_rejects_second_document_title(self):
        path = self.fixed_proposal()
        path.write_text(path.read_text(encoding='utf-8') + '# 追加方案\n', encoding='utf-8')
        self.assert_error('fixed proposal has a title inside the body')

    def test_failed_validation_is_read_only(self):
        path = self.fixed_proposal()
        path.write_text(path.read_text(encoding='utf-8') + '## 追加验收\n', encoding='utf-8')
        before = {p: p.read_bytes() for p in self.root.rglob('*.md')}
        errors, _ = validate(self.root, (path,))
        self.assertTrue(errors)
        self.assertEqual(before, {p: p.read_bytes() for p in self.root.rglob('*.md')})

    def test_scoped_validation_leaves_untouched_legacy_proposal_compatible(self):
        old = self.development()
        current = self.fixed_proposal()
        self.assertEqual(validate(self.root, (current,)), ([], 1))
        self.assertNotIn('- 方案结构：', old.read_text(encoding='utf-8'))

    def test_cli_accepts_repeated_proposal_and_returns_failure_for_missing_marker(self):
        path = self.fixed_proposal()
        command = [sys.executable, str(Path(__file__).with_name('check_memory.py')), '--root', str(self.root), '--proposal', str(path.relative_to(self.root)), '--proposal', str(path)]
        result = subprocess.run(command, capture_output=True, text=True, encoding='utf-8', errors='replace')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('project item validation passed: 1 items', result.stdout)
        path.write_text(path.read_text(encoding='utf-8').replace('- 方案结构：固定四模块\n', ''), encoding='utf-8')
        result = subprocess.run(command, capture_output=True, text=True, encoding='utf-8', errors='replace')
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('fixed proposal requires exactly one', result.stdout)

if __name__=='__main__': unittest.main()
