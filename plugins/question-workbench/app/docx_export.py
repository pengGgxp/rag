"""使用 Python 标准库生成可被 Microsoft Word/WPS 打开的 DOCX。

这里不依赖 ``python-docx``：直接按 Office Open XML（OOXML）最小结构写入
``word/document.xml``、``word/styles.xml`` 等部件，再用 ``zipfile`` 打包。
好处是云电脑或模板缺少第三方包时导出仍然可用；代价是只覆盖题库工作台
需要的标题、段落、换行和基础样式，不支持表格、图片、页眉页脚等复杂排版。

生成的 ZIP 使用固定时间戳与固定条目顺序，因此同一份试卷快照多次导出会
得到相同字节内容，便于测试与核对。
"""

from __future__ import annotations

import io
import hashlib
import re
import zipfile
from typing import Any, Dict, List, Optional, Sequence, Tuple

from app.core import QWError

# 固定为 2026-01-01 00:00:00，保证导出结果可复现。
_FIXED_DATE_TIME = (2026, 1, 1, 0, 0, 0)

_XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
_W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"


def _escape(text: str) -> str:
    """转义 XML 文本节点中的特殊字符。"""
    return (
        str(text)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&apos;")
    )


def _run(text: str, *, bold: bool = False, size: Optional[int] = None,
         color: Optional[str] = None) -> str:
    """生成一个 ``w:r`` 运行块；换行转换为 ``w:br``。

    Args:
        text: 运行文本，可包含换行。
        bold: 是否加粗。
        size: 字号，单位为半磅（21 = 10.5 磅）。
        color: 十六进制颜色，例如 ``666666``。

    Returns:
        OOXML 片段。
    """
    props: List[str] = []
    if bold:
        props.append("<w:b/>")
    if color:
        props.append(f'<w:color w:val="{color}"/>')
    if size:
        props.append(f'<w:sz w:val="{int(size)}"/><w:szCs w:val="{int(size)}"/>')
    properties = f"<w:rPr>{''.join(props)}</w:rPr>" if props else ""
    pieces: List[str] = []
    for index, line in enumerate(str(text).split("\n")):
        if index:
            pieces.append("<w:br/>")
        pieces.append(f'<w:t xml:space="preserve">{_escape(line)}</w:t>')
    return f"<w:r>{properties}{''.join(pieces)}</w:r>"


def _paragraph(segments: Sequence[Tuple[str, bool, Optional[int], Optional[str]]],
               *, style: Optional[str] = None, align: Optional[str] = None,
               spacing_after: Optional[int] = None,
               keep_next: bool = False) -> str:
    """生成一个 ``w:p`` 段落。

    Args:
        segments: ``(文本, 是否加粗, 字号, 颜色)`` 序列。
        style: 段落样式 ID。
        align: 对齐方式（``center`` / ``left`` / ``right`` / ``both``）。
        spacing_after: 段后间距（twips）。
        keep_next: 是否与下段同页。

    Returns:
        OOXML 片段。
    """
    properties: List[str] = []
    if style:
        properties.append(f'<w:pStyle w:val="{style}"/>')
    if align:
        properties.append(f'<w:jc w:val="{align}"/>')
    if keep_next:
        properties.append("<w:keepNext/>")
    spacing: List[str] = []
    if spacing_after is not None:
        spacing.append(f'w:after="{int(spacing_after)}"')
    if spacing:
        properties.append("<w:spacing " + " ".join(spacing) + "/>")
    paragraph_properties = f"<w:pPr>{''.join(properties)}</w:pPr>" if properties else ""
    runs = "".join(
        _run(text, bold=bold, size=size, color=color)
        for text, bold, size, color in segments
    )
    return f"<w:p>{paragraph_properties}{runs}</w:p>"


def _styles_xml() -> str:
    """生成最小但完整的样式表。"""
    return (
        _XML_DECLARATION
        + f'<w:styles xmlns:w="{_W_NS}">'
        "<w:docDefaults><w:rPrDefault><w:rPr>"
        '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="宋体"/>'
        '<w:sz w:val="21"/><w:szCs w:val="21"/>'
        '<w:lang w:val="en-US" w:eastAsia="zh-CN"/>'
        "</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr>"
        '<w:spacing w:after="120" w:line="360" w:lineRule="auto"/>'
        "</w:pPr></w:pPrDefault></w:docDefaults>"
        '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">'
        '<w:name w:val="Normal"/><w:qFormat/></w:style>'
        '<w:style w:type="paragraph" w:styleId="Title">'
        '<w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>'
        '<w:qFormat/><w:pPr><w:jc w:val="center"/><w:spacing w:after="120"/></w:pPr>'
        '<w:rPr><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr></w:style>'
        '<w:style w:type="paragraph" w:styleId="Heading1">'
        '<w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>'
        '<w:next w:val="Normal"/><w:qFormat/>'
        '<w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr>'
        '<w:rPr><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr></w:style>'
        "</w:styles>"
    )


def _document_xml(paper: Dict[str, Any], include_answers: bool) -> str:
    """拼装 ``word/document.xml``。"""
    questions = paper.get("questions") or []
    if not isinstance(questions, list):
        raise QWError("export_error", "试卷快照中的题目列表无效", 500)

    paragraphs: List[str] = []
    title = str(paper.get("title") or "试卷").strip() or "试卷"
    paragraphs.append(_paragraph([(title, True, 36, None)], style="Title",
                                 align="center", spacing_after=120))

    meta_parts = [f"共 {len(questions)} 道题"]
    created = _display_time(paper.get("created_at"))
    if created:
        meta_parts.append(f"生成时间：{created}")
    paragraphs.append(_paragraph(
        [("　·　".join(meta_parts), False, 18, "666666")],
        align="center", spacing_after=240,
    ))

    instructions = str(paper.get("instructions") or "").strip()
    if instructions:
        paragraphs.append(_paragraph([("试卷说明", True, 22, None)], keep_next=True))
        paragraphs.append(_paragraph([(instructions, False, 21, None)], spacing_after=240))

    for index, question in enumerate(questions, start=1):
        if not isinstance(question, dict):
            raise QWError("export_error", "试卷快照包含无效题目", 500)
        tags = [str(item) for item in question.get("tags") or [] if str(item).strip()]
        heading = f"第 {index} 题"
        if tags:
            heading += "（" + "、".join(tags) + "）"
        paragraphs.append(_paragraph([(heading, True, 26, None)], style="Heading1",
                                     keep_next=True))

        detail_parts: List[str] = []
        difficulty = question.get("difficulty")
        if isinstance(difficulty, int) and 1 <= difficulty <= 5:
            detail_parts.append("难度 " + "★" * difficulty)
        source = str(question.get("source") or "").strip()
        if source:
            detail_parts.append("来源：" + source)
        if detail_parts:
            paragraphs.append(_paragraph(
                [("　".join(detail_parts), False, 18, "666666")], keep_next=True,
            ))

        stem = str(question.get("stem") or "").strip()
        paragraphs.append(_paragraph([(stem, False, 21, None)]))

        if include_answers:
            answer = str(question.get("answer") or "").strip()
            analysis = str(question.get("analysis") or "").strip()
            if answer:
                paragraphs.append(_paragraph([
                    ("答案：", True, 21, None),
                    (answer, False, 21, None),
                ], spacing_after=80))
            if analysis:
                paragraphs.append(_paragraph([
                    ("解析：", True, 21, None),
                    (analysis, False, 21, None),
                ], spacing_after=160))

    section = (
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" '
        'w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
    )
    return (
        _XML_DECLARATION
        + f'<w:document xmlns:w="{_W_NS}" xmlns:r="{_R_NS}"><w:body>'
        + "".join(paragraphs)
        + section
        + "</w:body></w:document>"
    )


def _content_types_xml() -> str:
    return (
        _XML_DECLARATION
        + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        '<Override PartName="/word/styles.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
        '<Override PartName="/docProps/core.xml" '
        'ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
        '<Override PartName="/docProps/app.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
        "</Types>"
    )


def _root_relationships_xml() -> str:
    return (
        _XML_DECLARATION
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        'Target="word/document.xml"/>'
        '<Relationship Id="rId2" '
        'Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" '
        'Target="docProps/core.xml"/>'
        '<Relationship Id="rId3" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" '
        'Target="docProps/app.xml"/>'
        "</Relationships>"
    )


def _document_relationships_xml() -> str:
    return (
        _XML_DECLARATION
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" '
        'Target="styles.xml"/>'
        "</Relationships>"
    )


def _core_properties_xml(paper: Dict[str, Any]) -> str:
    """生成文档核心属性；标题与创建时间来自试卷快照。"""
    title = _escape(str(paper.get("title") or "试卷"))
    created = _w3cdtf(paper.get("created_at"))
    return (
        _XML_DECLARATION
        + '<cp:coreProperties '
        'xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
        'xmlns:dc="http://purl.org/dc/elements/1.1/" '
        'xmlns:dcterms="http://purl.org/dc/terms/" '
        'xmlns:dcmitype="http://purl.org/dc/dcmitype/" '
        'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
        f"<dc:title>{title}</dc:title>"
        "<dc:creator>题库工作台</dc:creator>"
        "<cp:lastModifiedBy>题库工作台</cp:lastModifiedBy>"
        f'<dcterms:created xsi:type="dcterms:W3CDTF">{created}</dcterms:created>'
        f'<dcterms:modified xsi:type="dcterms:W3CDTF">{created}</dcterms:modified>'
        "</cp:coreProperties>"
    )


def _app_properties_xml() -> str:
    return (
        _XML_DECLARATION
        + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" '
        'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
        "<Application>题库工作台</Application>"
        "<AppVersion>1.0</AppVersion>"
        "</Properties>"
    )


def _display_time(value: Any) -> str:
    """把 ISO UTC 时间显示为 ``YYYY-MM-DD HH:MM:SS UTC``，避免误导为本地时间。"""
    text = str(value or "").strip()
    match = re.match(r"^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})Z?$", text)
    if not match:
        return text
    return f"{match.group(1)} {match.group(2)} UTC"


def _w3cdtf(value: Any) -> str:
    """返回 W3CDTF 时间；无法解析时使用固定值保证文档仍可打开。"""
    text = str(value or "").strip()
    if re.match(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$", text):
        return text
    return "2026-01-01T00:00:00Z"


def build_paper_docx(paper: Dict[str, Any], include_answers: bool = True) -> bytes:
    """把试卷快照渲染为 DOCX 字节。

    Args:
        paper: ``QuestionWorkbench.get_paper`` 返回的完整快照。
        include_answers: 是否附带答案与解析。

    Returns:
        字节串，可直接写入 ``.docx`` 文件或作为 HTTP 附件返回。

    Raises:
        QWError: 快照结构不足以生成文档时。
    """
    if not isinstance(paper, dict) or not isinstance(paper.get("questions"), list):
        raise QWError("export_error", "试卷快照结构无效，无法导出 DOCX", 500)

    parts: List[Tuple[str, bytes]] = [
        ("[Content_Types].xml", _content_types_xml().encode("utf-8")),
        ("_rels/.rels", _root_relationships_xml().encode("utf-8")),
        ("docProps/core.xml", _core_properties_xml(paper).encode("utf-8")),
        ("docProps/app.xml", _app_properties_xml().encode("utf-8")),
        ("word/document.xml", _document_xml(paper, include_answers).encode("utf-8")),
        ("word/styles.xml", _styles_xml().encode("utf-8")),
        ("word/_rels/document.xml.rels", _document_relationships_xml().encode("utf-8")),
    ]

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, content in parts:
            info = zipfile.ZipInfo(filename=name, date_time=_FIXED_DATE_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o600 << 16
            archive.writestr(info, content)
    return buffer.getvalue()


def docx_filename(paper: Dict[str, Any]) -> str:
    """生成安全、可读的下载文件名（不含路径）。"""
    title = str(paper.get("title") or "试卷")
    safe = re.sub(r"[\\/:*?\"<>|\x00-\x1f]+", "-", title)
    safe = re.sub(r"\s+", " ", safe).strip(" .-")
    if not safe:
        safe = "试卷"
    if len(safe) > 60:
        safe = safe[:60].rstrip(" .-")
    paper_id = str(paper.get("id") or "")
    suffix = paper_id[-8:] if re.match(r"^p_[0-9a-f]{16}$", paper_id) else ""
    return f"试卷-{safe}{('-' + suffix) if suffix else ''}.docx"


def describe_docx(paper: Dict[str, Any]) -> Dict[str, Any]:
    """返回试卷快照的导出摘要，供接口或调试使用。"""
    content = build_paper_docx(paper, include_answers=True)
    return {
        "filename": docx_filename(paper),
        "size_bytes": len(content),
        "question_count": int(paper.get("question_count") or len(paper.get("questions") or [])),
        "sha256": hashlib.sha256(content).hexdigest(),
    }


__all__ = ["build_paper_docx", "docx_filename", "describe_docx"]
