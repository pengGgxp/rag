"""校验插件包，归档路径从不解压到本机文件系统。"""
import io
import json
import stat
import zipfile
import zlib
from hashlib import sha256
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.files.shared import DIRECTORY_MARKER, EXCLUDED
from app.integrations.mcp_connection_tool import ProposalInput
from app.skills.discovery import parse
from app.skills.files import safe_path, text_content

MAX_BYTES = 16 * 1024 * 1024
MAX_FILES = 200
MANIFEST = "plugins.json"
Slug = Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9-]{0,63}$")]


class SkillEntry(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    path: str = Field(min_length=1, max_length=200)


class McpEntry(ProposalInput):
    id: Slug


class Manifest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    schema_version: Literal[1]
    id: Slug
    name: str = Field(min_length=1, max_length=120, pattern=r"^[^\x00-\x1f\x7f]+$")
    description: str = Field(default="", max_length=1000)
    skills: list[SkillEntry] = Field(min_length=1, max_length=20)
    mcp: list[McpEntry] = Field(default_factory=list, max_length=10)


def path_check(path):
    safe_path(path)
    parts = path.split("/")
    reserved = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)),
                *(f"lpt{i}" for i in range(1, 10))}
    if (len(path) > 400 or len(parts) > 20 or any(char in path for char in '<>"|?*')
            or any(part.endswith((".", " ")) or part.split(".")[0].casefold() in reserved
                   or part.casefold() in EXCLUDED or part.casefold() == DIRECTORY_MARKER for part in parts)):
        raise HTTPException(422, "插件文件路径无效，请检查目录名和文件名")
    return path


def _paths(entries):
    nodes = {}
    for path, kind in entries:
        path_check(path)
        parts = path.split("/")
        for count in range(1, len(parts) + 1):
            prefix = "/".join(parts[:count])
            entry = (prefix, kind if count == len(parts) else "directory")
            previous = nodes.setdefault(prefix.casefold(), entry)
            if previous != entry:
                raise HTTPException(422, "插件包存在大小写或文件与目录冲突")


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def validate(files, *, wrapped=False):
    if len(files) > MAX_FILES or sum(map(len, files.values())) > MAX_BYTES:
        raise HTTPException(413, "插件最多包含 200 个文件，总大小不能超过 16 MiB")
    _paths((path, "file") for path in files)
    if wrapped and MANIFEST not in files:
        roots = {path.split("/", 1)[0] for path in files}
        if len(roots) == 1:
            prefix = next(iter(roots)) + "/"
            if prefix + MANIFEST in files and all(path.startswith(prefix) for path in files):
                files = {path[len(prefix):]: data for path, data in files.items()}
    raw = files.get(MANIFEST)
    if raw is None:
        raise HTTPException(422, "插件目录第一层必须有 plugins.json")
    if len(raw) > 64 * 1024:
        raise HTTPException(413, "plugins.json 不能超过 64 KiB")
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)
        if not isinstance(value, dict) or type(value.get("schema_version")) is not int:
            raise ValueError("invalid schema version")
        manifest = Manifest.model_validate(value)
        if not manifest.name.strip() or len({item.id for item in manifest.mcp}) != len(manifest.mcp):
            raise ValueError("empty name or duplicate mcp")
    except (ValueError, ValidationError, RecursionError):
        raise HTTPException(422, "plugins.json 格式错误，请检查版本、必填字段及 MCP 模板；不要填入凭据") from None
    declared = set()
    for skill in manifest.skills:
        root = path_check(skill.path)
        if any(root == other or root.startswith(other + "/") or other.startswith(root + "/") for other in declared):
            raise HTTPException(422, "Skill 目录不能重复或嵌套")
        declared.add(root)
        path = root + "/SKILL.md"
        data = files.get(path, b"")
        if len(data) > 128 * 1024:
            raise HTTPException(413, f"{path} 不能超过 128 KiB")
        text = text_content(data)
        if not text or parse(text, path).get("manifest_error"):
            raise HTTPException(422, f"请检查 {path} 是否存在且包含有效的名称和简介")
    actual = {path for path in files if path.split("/")[-1].casefold() == "skill.md"}
    if actual != {root + "/SKILL.md" for root in declared}:
        raise HTTPException(422, "插件中存在未在 plugins.json 声明的 SKILL.md")
    return manifest.model_dump(mode="json"), files


def unpack(data):
    if len(data) > MAX_BYTES + 1024 * 1024:
        raise HTTPException(413, "插件 ZIP 太大，请缩减文件后再试")
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            infos = archive.infolist()
            if len(infos) > MAX_FILES * 2 or sum(info.file_size for info in infos) > MAX_BYTES:
                raise HTTPException(413, "插件 ZIP 超出文件数或解压大小限制")
            entries, seen = [], set()
            for info in infos:
                raw = info.orig_filename
                path = raw.removesuffix("/") if info.is_dir() else raw
                kind = stat.S_IFMT(info.external_attr >> 16)
                if (kind not in (0, stat.S_IFDIR if info.is_dir() else stat.S_IFREG)
                        or info.flag_bits & 1 or info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                    raise HTTPException(422, "插件 ZIP 不支持链接、特殊文件、加密或该压缩格式")
                if path.casefold() in seen:
                    raise HTTPException(422, "插件 ZIP 中存在重复路径")
                seen.add(path.casefold())
                entries.append((path, "directory" if info.is_dir() else "file"))
            _paths(entries)
            if MANIFEST not in seen:
                roots = {path.split("/", 1)[0] for path, _ in entries}
                if len(roots) != 1:
                    raise HTTPException(422, "插件 ZIP 只能包含一个包根目录")
            files = {}
            for info, (path, kind) in zip(infos, entries):
                if kind == "file":
                    with archive.open(info) as stream:
                        content = stream.read(info.file_size + 1)
                    if len(content) != info.file_size:
                        raise ValueError("invalid size")
                    files[path] = content
    except (zipfile.BadZipFile, RuntimeError, ValueError, EOFError, zlib.error, NotImplementedError, UnicodeError):
        raise HTTPException(422, "插件 ZIP 损坏，请重新打包后再试") from None
    return validate(files, wrapped=True)


def pack(files):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for path, data in sorted(files.items()):
            archive.writestr(path, data)
    return output.getvalue()


def digest(files):
    index = [(path, sha256(data).hexdigest()) for path, data in sorted(files.items())]
    return sha256(json.dumps(index, ensure_ascii=False).encode()).hexdigest()
