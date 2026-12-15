from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[4]
REQUIRED_HEADINGS = ("## 事项目标", "## 规划基线", "## 决策记录", "## 开发状态", "## 继续入口")
PROPOSAL_STRUCTURE_FIELD = "- 方案结构："
PROPOSAL_HEADINGS = ("## 当前摘要", "## 问题与目标", "## 方案正文", "## 实施与完成标准")
ITEM_FIELDS = ("- 开发事项：", "- 所属项目模块：", "- 涉及项目模块：", "- 对应开发文档：")
DEV_FIELDS = ("- 开发事项：", "- 所属项目模块：", "- 涉及项目模块：", "- 对应项目记忆：")
FIELD_ALIASES = {
    "- 对应开发文档：": ("- 对应开发文档：", "- 关联方案："),
    "- 对应项目记忆：": ("- 对应项目记忆：", "- 关联决策："),
}


def _field_matches(text: str, field: str):
    aliases = FIELD_ALIASES.get(field, (field,))
    return list(re.finditer(rf"^(?:{'|'.join(re.escape(a) for a in aliases)})([^\n]*)$", text, re.MULTILINE))


def _check_fields(root: Path, path: Path, text: str, fields: tuple[str, ...], errors: list[str], kind: str = "item"):
    for field in fields:
        matches = _field_matches(text, field)
        if not matches:
            errors.append(f"{path.relative_to(root)}: missing {kind} field {field}")
        elif len(matches) > 1:
            errors.append(f"{path.relative_to(root)}: duplicate counterpart or ownership field {field}")


def _local_links(text: str):
    for target in re.findall(r"\]\(([^)]+)\)", text):
        value = target.strip()
        value = value[1:value.index(">")].strip() if value.startswith("<") else value.split(maxsplit=1)[0]
        url = urlsplit(value)
        if not url.scheme and not url.netloc and url.path:
            yield target, re.sub(r":\d+(?::\d+)?$", "", unquote(url.path))


def _check_document_links(root: Path, path: Path, errors: list[str]):
    text = path.read_text(encoding="utf-8-sig")
    for target, link in _local_links(text):
        destination = (path.parent / link).resolve()
        if not destination.is_relative_to(root):
            errors.append(f"{path.relative_to(root)}: link escapes workspace: {target}")
        elif not destination.exists():
            errors.append(f"{path.relative_to(root)}: missing link target: {target}")


def _counterpart_links(text: str, field: str):
    matches = _field_matches(text, field)
    value = matches[0].group(1).strip() if matches else ""
    links = list(_local_links(value))
    for target in re.findall(r"`([^`\n]+\.md(?:#[^`\n]*)?)`", value):
        links.append((target, unquote(target.split("#", 1)[0])))
    return value, links


def _check_counterpart(root: Path, path: Path, field: str, errors: list[str]):
    value, links = _counterpart_links(path.read_text(encoding="utf-8-sig"), field)
    if not links:
        if not re.match(r"^(?:缺口|当前无需方案|无需独立方案|无需独立决策|无需独立开发文档|无需独立项目记忆)：\s*\S", value):
            errors.append(f"{path.relative_to(root)}: counterpart requires links or an explained exception: {field}")
        return
    for target, link in links:
        destination = (path.parent / link).resolve()
        if not destination.is_relative_to(root):
            errors.append(f"{path.relative_to(root)}: counterpart escapes workspace: {target}")
        elif not destination.is_file():
            errors.append(f"{path.relative_to(root)}: missing counterpart target: {target}")
        elif field == "- 对应项目记忆：" and destination.parent != root / "docs/project-memory/items":
            errors.append(f"{path.relative_to(root)}: counterpart is not an active memory item: {target}")
        elif field == "- 对应开发文档：" and destination.parent == root / "docs/development/items":
            _, reverse_links = _counterpart_links(destination.read_text(encoding="utf-8-sig"), "- 对应项目记忆：")
            reverse = {(destination.parent / link).resolve() for _, link in reverse_links}
            if path not in reverse:
                errors.append(f"{path.relative_to(root)}: counterpart does not link back: {target}")


def _proposal_lines(text: str):
    """Ignore fenced examples, not real headings outside their fences."""
    fence = None
    for line in text.splitlines():
        match = re.match(r"^ {0,3}(`{3,}|~{3,})(.*)$", line)
        if fence:
            if match and match[1][0] == fence[0] and len(match[1]) >= len(fence) and not match[2].strip():
                fence = None
        elif match:
            fence = match[1]
        else:
            yield line


def _check_proposal_shape(root: Path, path: Path, text: str, errors: list[str], required: bool = False):
    lines = list(_proposal_lines(text))
    markers = [i for i, line in enumerate(lines) if line.startswith(PROPOSAL_STRUCTURE_FIELD)]
    if not required and not markers:
        return
    label = path.relative_to(root)
    if len(markers) != 1 or lines[markers[0]].strip() != PROPOSAL_STRUCTURE_FIELD + "固定四模块":
        errors.append(f"{label}: fixed proposal requires exactly one {PROPOSAL_STRUCTURE_FIELD}固定四模块 marker")
    headings = []
    first_heading = len(lines)
    titles = 0
    for i, line in enumerate(lines):
        match = re.match(r"^ {0,3}(#{1,2})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$", line)
        if not match:
            continue
        if match[1] == "#":
            titles += 1
            if i > first_heading:
                errors.append(f"{label}: fixed proposal has a title inside the body")
        else:
            first_heading = min(first_heading, i)
            headings.append("## " + match[2])
    if titles != 1:
        errors.append(f"{label}: fixed proposal requires exactly one document title")
    if markers and markers[0] >= first_heading:
        errors.append(f"{label}: fixed proposal marker must precede the body")
    for heading in PROPOSAL_HEADINGS:
        count = headings.count(heading)
        if count == 0:
            errors.append(f"{label}: fixed proposal missing heading {heading}")
        elif count > 1:
            errors.append(f"{label}: fixed proposal duplicate heading {heading}")
    unexpected = [heading for heading in headings if heading not in PROPOSAL_HEADINGS]
    if unexpected:
        errors.append(f"{label}: fixed proposal has unexpected top-level heading(s): {', '.join(unexpected)}")
    elif len(headings) == len(PROPOSAL_HEADINGS) and tuple(headings) != PROPOSAL_HEADINGS:
        errors.append(f"{label}: fixed proposal headings are out of order")


def validate(root: Path, proposal_paths: tuple[Path, ...] = ()) -> tuple[list[str], int]:
    root = root.resolve()
    memory = root / "docs" / "project-memory"
    index = memory / "INDEX.md"
    items = memory / "items"
    errors: list[str] = []
    if not index.is_file(): return [f"missing index: {index}"], 0
    if not items.is_dir(): return [f"missing items directory: {items}"], 0
    indexed: set[Path] = set()
    for target, link in _local_links(index.read_text(encoding="utf-8-sig")):
        destination = (index.parent / link).resolve()
        if not destination.is_relative_to(root): errors.append(f"index link escapes workspace: {target}")
        elif not destination.exists(): errors.append(f"missing index target: {target}")
        elif destination.is_relative_to(items):
            if destination in indexed: errors.append(f"duplicate indexed item: {destination.relative_to(root)}")
            indexed.add(destination)
    records = {p.resolve() for p in items.glob("*.md")}
    for path in sorted(records):
        text = path.read_text(encoding="utf-8-sig")
        _check_fields(root, path, text, ITEM_FIELDS, errors)
        for heading in REQUIRED_HEADINGS:
            aliases = (heading, "## 推进状态") if heading == "## 开发状态" else (heading,)
            count = sum(text.splitlines().count(alias) for alias in aliases)
            if count == 0: errors.append(f"{path.relative_to(root)}: missing heading {heading}")
            elif count > 1: errors.append(f"{path.relative_to(root)}: duplicate heading {heading}")
        _check_document_links(root, path, errors)
        _check_counterpart(root, path, "- 对应开发文档：", errors)
    for path in sorted(records - indexed): errors.append(f"unindexed active item: {path.relative_to(root)}")
    for path in sorted(indexed - records): errors.append(f"indexed item is not a direct item record: {path.relative_to(root)}")
    development = root / "docs" / "development" / "items"
    proposals = {p.resolve() for p in development.glob("*.md")} if development.is_dir() else set()
    scoped = {(root / path).resolve() for path in proposal_paths}
    for path in sorted(scoped - proposals):
        errors.append(f"--proposal target is not a direct proposal file: {path}")
    documents = records | proposals | {index}
    reachable: set[Path] = set()
    pending = [index]
    while pending:
        path = pending.pop()
        if path in reachable:
            continue
        reachable.add(path)
        text = path.read_text(encoding="utf-8-sig")
        links = list(_local_links(text))
        for field in FIELD_ALIASES:
            links.extend(_counterpart_links(text, field)[1])
        for _, link in links:
            destination = (path.parent / link).resolve()
            if destination in documents and destination not in reachable:
                pending.append(destination)
    if development.is_dir():
        for path in sorted(development.glob("*.md")):
            text = path.read_text(encoding="utf-8-sig")
            _check_fields(root, path, text, DEV_FIELDS, errors, "development")
            _check_proposal_shape(root, path, text, errors, path.resolve() in scoped)
            _check_document_links(root, path, errors)
            _check_counterpart(root, path.resolve(), "- 对应项目记忆：", errors)
            if path.resolve() not in reachable:
                errors.append(f"unreachable proposal: {path.relative_to(root)}")
    for directory in (items, development):
        for path in directory.rglob("*") if directory.is_dir() else []:
            if path.is_dir(): errors.append(f"nested item directory: {path.relative_to(root)}")
    for path in [root / "README.md", root / "AGENTS.md", index, *sorted((root / "docs").glob("*.md"))]:
        if path.is_file(): _check_document_links(root, path, errors)
    for child in (memory, root / "docs" / "development"):
        for path in child.iterdir() if child.is_dir() else []:
            if path.is_dir() and path.name not in {"items", "archive"}:
                errors.append(f"legacy module directory: {path.relative_to(root)}")
            elif path.is_file() and path.suffix == ".md" and path != index:
                errors.append(f"unexpected root document: {path.relative_to(root)}")
    for relative in ("docs/module-memory",):
        legacy = root / relative
        for path in legacy.rglob("*.md") if legacy.exists() else []:
            if "## 规划基线" in path.read_text(encoding="utf-8-sig"):
                errors.append(f"duplicate legacy record: {path.relative_to(root)}")
    return errors, len(records)


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="Validate decision records, linked proposals, and legacy field compatibility.")
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--proposal", type=Path, action="append", default=[], help="Require the fixed template for this new or maintained proposal; relative to --root; repeatable.")
    args = parser.parse_args()
    errors, count = validate(args.root, tuple(args.proposal))
    if errors:
        print("project item validation failed:")
        for error in errors: print(f"- {error}")
        return 1
    print(f"project item validation passed: {count} items")
    return 0


if __name__ == "__main__": raise SystemExit(main())
