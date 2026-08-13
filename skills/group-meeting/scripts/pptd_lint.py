#!/usr/bin/env python3
"""Structural linter for PPTD decks (the open-kimi-ppt YAML DSL).

Catches the deck bugs that structured review keeps finding the hard way:
elements outside the canvas, unbalanced table row heights, full-grid table
borders (academic decks want three-line tables), text that cannot fit its
box, and broken page references. Warn-only by default so it never blocks an
export; --strict exits 1 when anything is found.

Usage:
    python3 pptd_lint.py <deck.pptd | project-dir> [--strict]

Needs PyYAML (the open-kimi-ppt toolchain already depends on it):
    python3 -m pip install pyyaml
"""

from __future__ import annotations

import math
import re
import sys
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover - environment guard
    sys.stderr.write("pptd_lint: PyYAML missing — run: python3 -m pip install pyyaml\n")
    sys.exit(2)

KNOWN_ELEMENT_TYPES = {
    "text", "image", "shape", "table", "chart", "icon", "line", "video", "smartart",
}
CJK_RE = re.compile(r"[\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]")
TAG_RE = re.compile(r"<[^>]+>")

findings: list[tuple[str, str, str]] = []


def report(page: str, level: str, message: str) -> None:
    findings.append((page, level, message))


def load_yaml(path: Path, page: str):
    try:
        return yaml.safe_load(path.read_text(encoding="utf-8"))
    except Exception as error:  # yaml errors carry useful marks in str()
        report(page, "ERROR", f"YAML parse failed: {error}")
        return None


def text_of(content) -> str:
    if not isinstance(content, dict):
        return ""
    raw = str(content.get("text", ""))
    # </p> and <br> are paragraph breaks; block scalars leave a trailing \n
    # and source newlines BETWEEN <p> blocks that are not rendered lines.
    raw = re.sub(r"</p\s*>|<br\s*/?>", "\n", raw, flags=re.IGNORECASE)
    stripped = TAG_RE.sub("", raw)
    return re.sub(r"\n{2,}", "\n", stripped).rstrip("\n")


def est_text_width(text: str, font_size: float) -> float:
    """Rendered width estimate: CJK ~1.0em, latin/digits ~0.55em."""
    cjk = len(CJK_RE.findall(text))
    return (cjk * 1.0 + (len(text) - cjk) * 0.55) * font_size


def check_text_fit(page: str, element: dict, text_styles: dict) -> None:
    bounds = element.get("bounds")
    content = element.get("content")
    if not (isinstance(bounds, list) and len(bounds) == 4 and isinstance(content, dict)):
        return
    _, _, width, height = (float(v) for v in bounds)
    if width <= 0 or height <= 0:
        return
    # Style resolution: inline fields override the referenced theme text style.
    style = text_styles.get(content.get("style"), {}) if isinstance(content.get("style"), str) else {}
    font_size = float(content.get("fontSize", style.get("fontSize", 18)))
    line_height_px = float(content.get("lineHeightPx", style.get("lineHeightPx", 0)))
    line_height = line_height_px or font_size * float(content.get("lineHeight", style.get("lineHeight", 1.0)))
    letter_spacing = float(content.get("letterSpacing", style.get("letterSpacing", 0)))
    wrap = content.get("wrap", True)
    element_id = element.get("elementId", "?")
    # Inline font-size spans make a single-size estimate meaningless (mixed
    # stat/label lines are a designed idiom) — skip rather than guess.
    if "font-size:" in str(content.get("text", "")):
        return
    lines = 0
    for paragraph in text_of(content).split("\n"):
        if paragraph.strip() == "":
            lines += 1
            continue
        paragraph_width = est_text_width(paragraph, font_size) + letter_spacing * max(len(paragraph) - 1, 0)
        if wrap is False:
            lines += 1
            if paragraph_width > width * 1.1:
                report(page, "WARN", f"text '{element_id}': wrap=false line ~{paragraph_width:.0f}px exceeds box width {width:.0f}px")
        else:
            lines += max(1, math.ceil(paragraph_width / max(width, 1.0)))
    est_height = lines * line_height
    # Single-line boxes are routinely drawn tighter than the glyph height and
    # PowerPoint renders the vertical spill — only stacked wrapped lines are a
    # real defect signal.
    if lines >= 2 and est_height > height * 1.2:
        report(page, "WARN",
               f"text '{element_id}': ~{lines} line(s) \u2248 {est_height:.0f}px likely overflows box height {height:.0f}px "
               f"(fontSize {font_size:g}, box {width:.0f}\u00d7{height:.0f})")


def check_table(page: str, element: dict) -> None:
    element_id = element.get("elementId", "?")
    rows = element.get("rows")
    row_count = len(rows) if isinstance(rows, list) else 0
    for field, count_hint in (("rowHeights", row_count), ("columnWidths", None)):
        ratios = element.get(field)
        if ratios is None:
            continue
        if not isinstance(ratios, list) or not all(isinstance(v, (int, float)) for v in ratios):
            report(page, "WARN", f"table '{element_id}': {field} is not a numeric list")
            continue
        total = sum(ratios)
        if ratios and abs(total - 1.0) > 0.02:
            report(page, "WARN", f"table '{element_id}': {field} sums to {total:.3f} (expected \u22481.0)")
        if count_hint and len(ratios) != count_hint:
            report(page, "WARN", f"table '{element_id}': {field} has {len(ratios)} entries for {count_hint} rows")
        if len(ratios) >= 4 and ratios and max(ratios) > 0.4:
            report(page, "WARN",
                   f"table '{element_id}': {field} max ratio {max(ratios):.2f} dwarfs the rest "
                   f"(header row eating the table?)")
    style = element.get("style") if isinstance(element.get("style"), dict) else {}
    for holder_name, holder in (("style", style), ("cellStyle", element.get("cellStyle") or {})):
        border = holder.get("border") if isinstance(holder, dict) else None
        if isinstance(border, dict):
            report(page, "ADVICE",
                   f"table '{element_id}': {holder_name}.border is a single spec = full grid lines; "
                   f"academic tables prefer three-line ([null,null,bottom,null] per edge)")


def check_page(page_label: str, document, size, text_styles: dict) -> None:
    if not isinstance(document, dict):
        report(page_label, "ERROR", "page is not a YAML mapping")
        return
    width, height = size
    elements = document.get("elements")
    if not isinstance(elements, list):
        report(page_label, "WARN", "page has no elements list")
        return
    for element in elements:
        if not isinstance(element, dict):
            report(page_label, "WARN", "non-mapping entry in elements")
            continue
        element_id = element.get("elementId")
        element_type = element.get("elementType")
        if element_id is None:
            report(page_label, "WARN", "element missing elementId")
        if element_type is None:
            report(page_label, "WARN", f"element '{element_id}' missing elementType")
        elif element_type not in KNOWN_ELEMENT_TYPES:
            report(page_label, "WARN", f"element '{element_id}': unknown elementType '{element_type}' (typo? check reference/pptd.md)")
        bounds = element.get("bounds")
        if not (isinstance(bounds, list) and len(bounds) == 4 and all(isinstance(v, (int, float)) for v in bounds)):
            report(page_label, "WARN", f"element '{element_id}': bounds missing or not [x, y, w, h]")
        else:
            x, y, w, h = bounds
            if w <= 0 or h <= 0:
                report(page_label, "WARN", f"element '{element_id}': non-positive size {w}\u00d7{h}")
            if x < -2 or y < -2 or x + w > width + 2 or y + h > height + 2:
                report(page_label, "WARN",
                       f"element '{element_id}': bounds [{x}, {y}, {w}, {h}] exceed the {width:g}\u00d7{height:g} canvas")
        if element_type == "text":
            check_text_fit(page_label, element, text_styles)
        elif element_type == "table":
            check_table(page_label, element)


def main() -> int:
    arguments = [a for a in sys.argv[1:] if not a.startswith("--")]
    strict = "--strict" in sys.argv
    if len(arguments) != 1:
        sys.stderr.write(__doc__ or "")
        return 2
    target = Path(arguments[0]).expanduser()
    if target.is_dir():
        manifests = sorted(target.glob("*.pptd"))
        if not manifests:
            sys.stderr.write(f"pptd_lint: no .pptd manifest under {target}\n")
            return 2
        target = manifests[0]
    if not target.exists():
        sys.stderr.write(f"pptd_lint: {target} does not exist\n")
        return 2

    manifest = load_yaml(target, target.name)
    if manifest is None:
        pass
    elif not isinstance(manifest, dict):
        report(target.name, "ERROR", "manifest is not a YAML mapping")
    else:
        size = manifest.get("size")
        if not (isinstance(size, list) and len(size) == 2):
            report(target.name, "WARN", "manifest size missing; assuming [960, 540]")
            size = [960, 540]
        theme = manifest.get("theme") if isinstance(manifest.get("theme"), dict) else {}
        text_styles = theme.get("textStyles") if isinstance(theme.get("textStyles"), dict) else {}
        pages = manifest.get("pages")
        if not isinstance(pages, list) or not pages:
            report(target.name, "ERROR", "manifest has no pages list")
            pages = []
        for page_ref in pages:
            page_path = (target.parent / str(page_ref)).resolve()
            page_label = str(page_ref)
            if not page_path.exists():
                report(page_label, "ERROR", "referenced page file does not exist")
                continue
            page_doc = load_yaml(page_path, page_label)
            if page_doc is not None:
                check_page(page_label, page_doc, (float(size[0]), float(size[1])), text_styles)

    for page, level, message in findings:
        print(f"[{level}] {page}: {message}")
    errors = sum(1 for _, level, _ in findings if level == "ERROR")
    warnings = sum(1 for _, level, _ in findings if level == "WARN")
    advice = sum(1 for _, level, _ in findings if level == "ADVICE")
    print(f"pptd_lint: {errors} error(s), {warnings} warning(s), {advice} advice — {target}")
    if errors > 0:
        return 1
    if strict and (warnings > 0):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
