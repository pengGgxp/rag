"""Skill 市场：上架包的公开目录、按工作区真实清单判断的安装，以及建号辅助函数。

市场状态以 ``SiteSkill.market_name_key`` 是否为空的发布标记为准：只有上架行
才会出现在市场列表、注册自动安装名单与建号复制计划中。安装不覆盖任何已有
文件，也不维护“已安装”台账：是否已安装由工作区真实清单发现结果判断。
"""
import mimetypes
import re
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.orm import selectinload

from app.identity.auth import get_access
from app.infra.db import get_db
from app.models import SiteSkill, SiteSkillFile, WorkspaceFileOperation
from app.skills.discovery import ROOT, parse
from app.skills.files import validate_files

router = APIRouter(prefix="/agent/skills/market", tags=["skill-market"])

INSTALL_JOURNAL_PREFIX = "market-install:"
# 通用文件接口可接收任意请求 ID，但它们计算的指纹是十六进制串。
# 用非十六进制标签区分市场日志，不能只靠用户可控的请求 ID 选取待恢复项。
INSTALL_FINGERPRINT_PREFIX = "sm:"
MARKET_UNAVAILABLE = {"code": "market_skill_unavailable",
                      "message": "该 Skill 已从市场下架或不存在，请刷新市场后重试。"}
MARKET_VERSION_CONFLICT = {"code": "market_version_conflict",
                           "message": "市场版本已更新，请刷新市场后重新安装。"}

# 与前端保持一致的显式剪裁字符集：普通空白、NBSP 与全角空格，不包含其它
# Unicode 空白（例如 U+2007 或零宽字符）。仅转换 ASCII A-Z，保留全角字母。
_NAME_TRIM = " \t\n\r\v\f\u00a0\u3000"
_ASCII_UPPER = re.compile(r"[A-Z]")


def normalize_skill_name(value):
    """归一化 Skill 清单名称，用于市场与工作区同名校验。

    只裁剪显式列出的首尾字符（空格、``\\t\\n\\r\\v\\f``、NBSP、U+3000），
    且只把 ASCII ``A-Z`` 转成小写；全角字母和其它 Unicode 字符原样保留，与
    前端 ``normalizeSkillName`` 的规则一致。

    Args:
        value: 待归一化的名称；不是字符串时按空名称处理。

    Returns:
        str: 归一化后的名称；无法使用时为空字符串。
    """
    if not isinstance(value, str):
        return ""
    return _ASCII_UPPER.sub(lambda match: match.group().lower(), value.strip(_NAME_TRIM))


def _package_files(row):
    """把一个上架 SiteSkill 行还原为可安装的包文件映射。

    清单正文使用数据库中的 ``markdown``（导入路径保存的是完整 SKILL.md），
    资源保持原始字节；与文件名相同（不区分大小写）的资源被清单正文覆盖，
    避免包内出现两份 SKILL.md。

    Args:
        row: 已加载 ``files`` 关系的 SiteSkill 行。

    Returns:
        dict[str, bytes]: 资源按路径排序，清单最后写入以缩小中断时的发现窗口。
    """
    files = {}
    for item in sorted(row.files, key=lambda value: value.path):
        if item.path.casefold() != "skill.md":
            files[item.path] = item.content
    files["SKILL.md"] = row.markdown.encode("utf-8")
    return files


def signup_market_ids(db) -> list[str]:
    """读取新账号自动安装名单：当前上架且勾选自动安装的市场包 ID。

    只在建号事务内做元数据查询：不读包正文、不接触对象存储。顺序按发布键
    排序后以主键收敛，保证同一市场状态下每次建号得到稳定名单。

    Args:
        db: 建号事务内的数据库会话。

    Returns:
        list[str]: 去重后的包 ID 字符串列表；没有勾选项时为空列表。
    """
    rows = db.scalars(
        select(SiteSkill.id).where(
            SiteSkill.market_name_key.is_not(None),
            SiteSkill.auto_install_on_signup.is_(True),
        ).order_by(SiteSkill.market_name_key, SiteSkill.id)
    ).all()
    return [str(identifier) for identifier in rows]


def published_skill_packages(db, identifiers) -> list[tuple[str, str, dict[str, bytes]]]:
    """按锁定名单读取当前仍上架版本的完整包内容。

    只返回当前发布标记仍在的包：建号后下架或删除的包直接缺席，调用方据此
    跳过而不是回退历史正文。自动安装开关此后被关闭不影响已锁定名单（本函数
    只看发布标记）。``SKILL.md`` 由清单正文重新编码，其余资源使用原始字节。

    Args:
        db: 当前数据库会话。
        identifiers: 建号时锁定的包 ID 字符串名单，顺序用于稳定输出。

    Returns:
        list[tuple[str, str, dict[str, bytes]]]: 每项为 ``(包 ID, 展示名,
        文件映射)``，文件映射至少包含 ``SKILL.md``。缺失、已下架或 ID 格式
        无效的项被忽略。
    """
    wanted = {}
    for value in identifiers or ():
        try:
            wanted[UUID(str(value))] = None
        except ValueError:
            continue
    if not wanted:
        return []
    rows = db.scalars(
        select(SiteSkill).options(selectinload(SiteSkill.files)).where(
            SiteSkill.market_name_key.is_not(None),
            SiteSkill.id.in_(wanted),
        ).order_by(SiteSkill.id).with_for_update(read=True)
    ).all()
    by_id = {row.id: row for row in rows}
    packages = []
    for identifier in wanted:
        row = by_id.get(identifier)
        if row is None:
            continue
        packages.append((str(row.id), row.name, _package_files(row)))
    return packages


def _summary(row):
    return {"id": str(row.id), "name": row.name, "description": row.description,
            "version": row.version}


def _not_found():
    return HTTPException(404, detail=dict(MARKET_UNAVAILABLE))


def _directory(value):
    return value.rsplit("/", 1)[0] if value and "/" in value else ""


class MarketInstall(BaseModel):
    """安装一个上架 Skill 的请求体。"""

    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=1, strict=True)
    request_id: UUID


@router.get("")
def listing(db=Depends(get_db), access=Depends(get_access)):
    """列出当前上架 Skill 的公开字段，按发布键稳定排序。"""
    rows = db.execute(
        select(SiteSkill.id, SiteSkill.name, SiteSkill.description, SiteSkill.version)
        .where(SiteSkill.market_name_key.is_not(None))
        .order_by(SiteSkill.market_name_key, SiteSkill.id)
    ).all()
    return [_summary(row) for row in rows]


@router.get("/{identifier}")
def detail(identifier: UUID, db=Depends(get_db), access=Depends(get_access)):
    """读取一个上架 Skill 的说明与附属文件大小，不读取资源正文。"""
    row = db.execute(
        select(SiteSkill.id, SiteSkill.name, SiteSkill.description,
               SiteSkill.version, SiteSkill.markdown)
        .where(SiteSkill.id == identifier, SiteSkill.market_name_key.is_not(None))
        .with_for_update(read=True)
    ).first()
    if row is None:
        raise _not_found()
    resources = db.execute(
        select(SiteSkillFile.path, func.length(SiteSkillFile.content))
        .where(SiteSkillFile.skill_id == identifier)
        .order_by(SiteSkillFile.path)
    ).all()
    files = [{"path": "SKILL.md", "size": len(row.markdown.encode("utf-8"))}]
    files += [{"path": path, "size": int(size or 0)}
              for path, size in resources if path.casefold() != "skill.md"]
    return {**_summary(row), "markdown": row.markdown, "files": files}


def _existing_manifest(db, access, name):
    """按有效清单发现同名 Skill，返回其路径信息；损坏清单不参与判断。"""
    from app.skills.discovery import list_workspace_skills
    key = normalize_skill_name(name)
    return [item["manifest_path"] for item in list_workspace_skills(db, access)
            if not item.get("manifest_error") and item.get("manifest_path")
            and key and normalize_skill_name(item.get("name")) == key]


def _recover_market_writes(db, access):
    """先补偿该账号未完成的市场安装，不处理用户的其它文件操作。"""
    from app.files.operations import replay

    pending = db.execute(select(WorkspaceFileOperation.request_id, WorkspaceFileOperation.fingerprint)
        .where(WorkspaceFileOperation.account_id == access.user_id,
                WorkspaceFileOperation.request_id.startswith(INSTALL_JOURNAL_PREFIX),
                WorkspaceFileOperation.fingerprint.startswith(INSTALL_FINGERPRINT_PREFIX),
                WorkspaceFileOperation.state.in_(("pending", "recovery_required")))).all()
    for request_id, signature in pending:
        replay(db, access, request_id, signature)


@router.post("/{identifier}/install")
def install(identifier: UUID, payload: MarketInstall, db=Depends(get_db),
            access=Depends(get_access)):
    """把一个上架 Skill 复制到当前工作区；不覆盖已有文件或同名 Skill。

    持账号工作区锁后先重放同一 ``request_id`` 的已完成操作，再读取市场行的
    逻辑快照（发布标记、版本和字节一起取），最后才做真实清单发现。目标目录
    沿用 ``.skills/<发布名>``，已被占用时用 ``unique_name`` 避让；写入复用
    通用文件事务，带配额检查、操作日志与“不覆盖已有对象”的创建语义。

    Args:
        identifier: 上架 Skill 的稳定 ID。
        payload: 客户端已读取的市场版本与本次安装的幂等请求标识。
        db: 请求内数据库会话。
        access: 当前登录身份。

    Returns:
        dict: ``already_installed``、真实 ``directory`` 与 ``manifest_paths``。

    Raises:
        HTTPException: 未上架或不存在 404、版本已变化 409、存储/写入失败按
            通用文件操作返回（413/503 等）。
    """
    from app.files import shared
    from app.files.mutations import save_files, snapshot, unique_name
    from app.files.operations import fingerprint, replay, workspace_lock
    from app.skills.discovery import directory_name
    from app.skills.presets import try_ensure_presets

    request_id = INSTALL_JOURNAL_PREFIX + str(payload.request_id)
    digest = fingerprint(["skill-market-install", str(identifier), payload.version])
    signature = INSTALL_FINGERPRINT_PREFIX + digest[:64 - len(INSTALL_FINGERPRINT_PREFIX)]
    with workspace_lock(db, access.user_id):
        access = access.revalidate(db)
        previous = replay(db, access, request_id, signature)
        if previous is not None:
            return {"already_installed": False,
                    "directory": previous["directory"], "manifest_paths": previous["manifest_paths"]}
        _recover_market_writes(db, access)

        # 逻辑快照：同一事务内锁市场行，校验发布/版本后立刻取字节，避免用
        # 校验过的版本信息去安装另一次编辑后的正文。
        row = db.scalar(select(SiteSkill).where(SiteSkill.id == identifier,
                        SiteSkill.market_name_key.is_not(None)).with_for_update(read=True)
                        .options(selectinload(SiteSkill.files)))
        if row is None:
            raise _not_found()
        if row.version != payload.version:
            raise HTTPException(409, detail=dict(MARKET_VERSION_CONFLICT))
        files = _package_files(row)
        metadata = parse(row.markdown, "SKILL.md")
        name = metadata.get("name")
        if metadata.get("manifest_error") or normalize_skill_name(name) != row.market_name_key:
            raise HTTPException(422, "该 Skill 的清单无效，请刷新市场后重试")
        validate_files(files)
        # 字节已在同一个发布版本下读取，之后不持有市场行锁做存储 I/O。
        db.commit()
        if shared.backend(db) is None:
            raise HTTPException(503, "工作区存储暂不可用，请稍后重试")
        try_ensure_presets(db, access)
        existing = _existing_manifest(db, access, name)
        if existing:
            return {"already_installed": True, "directory": _directory(existing[0]),
                    "manifest_paths": existing}

        # 清单发现只用于判同名；文件快照另用于目录避让、配额和写入校验。
        current, directories, explicit = snapshot(db, access)
        directory = f"{ROOT}/{directory_name(name)}"
        occupied = set(current) | directories
        if directory in occupied:
            directory = unique_name(directory, occupied)
        plan = {f"{directory}/{path}": (content, mimetypes.guess_type(path)[0]
                                        or "application/octet-stream")
                for path, content in files.items()}
        manifests = [f"{directory}/SKILL.md"]

        def finalize(result):
            result.update(directory=directory, manifest_paths=manifests)

        save_files(db, access, plan, expected={}, request_id=request_id,
                   source="skill_market", signature=signature,
                   preflight_snapshot=(current, directories, explicit), finalize=finalize)
        return {"already_installed": False, "directory": directory,
                "manifest_paths": manifests}
