"""按 Alembic 迁移标记判定发布回滚是否需要恢复数据库备份。

迁移文件可以用模块级常量 ``RESTORE_BACKUP_REQUIRED = True`` 声明自己不可
自动降级：这类迁移删除旧结构或数据，回滚应用镜像无法恢复数据库。发布器
只解析 release 包内的 ``alembic/versions``，不维护外部 revision 白名单，
因此跨版本发布和后续新增迁移都按同一份历史判断。

部署器再结合数据库实际 ``current -> head`` 已应用路径决定本次部署的回滚
策略：只有本次会实际应用带标记的迁移，或回滚目标仍不包含该迁移时，才要求
先恢复备份；标记迁移早已应用、且回滚目标也兼容时仍允许自动回滚应用镜像。
"""
from __future__ import annotations

import ast
from dataclasses import dataclass
from pathlib import Path

RESTORE_BACKUP_REQUIRED = "restore-backup-required"
AUTOMATIC_APP_ROLLBACK = "automatic-app-rollback"
ROLLBACK_POLICIES = frozenset({AUTOMATIC_APP_ROLLBACK, RESTORE_BACKUP_REQUIRED})
MARKER_NAME = "RESTORE_BACKUP_REQUIRED"


@dataclass(frozen=True)
class Revision:
    """一个 Alembic revision 及其部署保护属性。"""

    name: str
    parents: tuple[str, ...]
    restore_backup_required: bool = False


def _module_constants(source: str) -> dict[str, object]:
    """读取模块顶层的字面量赋值，忽略函数内的赋值和非字面量。"""
    values: dict[str, object] = {}
    for node in ast.parse(source).body:
        if isinstance(node, ast.Assign):
            targets = node.targets
            value_node = node.value
        elif isinstance(node, ast.AnnAssign) and node.value is not None:
            targets = [node.target]
            value_node = node.value
        else:
            continue
        try:
            value = ast.literal_eval(value_node)
        except (TypeError, ValueError):
            continue
        for target in targets:
            if isinstance(target, ast.Name):
                values[target.id] = value
    return values


def _parents(value: object) -> tuple[str, ...]:
    """把 ``down_revision`` 的字符串、元组或空值统一成父 revision 元组。"""
    if value is None:
        return ()
    if isinstance(value, str):
        return (value,)
    if isinstance(value, (tuple, list)):
        return tuple(item for item in value if isinstance(item, str))
    raise ValueError("invalid down_revision")


def load_revisions(versions_dir: Path) -> dict[str, Revision]:
    """解析迁移目录，返回 revision 到部署保护属性的映射。

    没有 ``revision`` 常量的文件会被忽略；同一 revision 出现多次时抛错，
    避免包内迁移图不唯一导致回滚保护误判。

    Args:
        versions_dir: release 包内的 ``alembic/versions`` 目录。

    Returns:
        revision 名称到 :class:`Revision` 的映射；目录不存在时返回空映射。

    Raises:
        ValueError: 迁移文件存在非法 ``down_revision`` 或重复 revision。
    """
    revisions: dict[str, Revision] = {}
    if not versions_dir.is_dir():
        return revisions
    for source in sorted(versions_dir.glob("*.py")):
        constants = _module_constants(source.read_text(encoding="utf-8"))
        name = constants.get("revision")
        if not isinstance(name, str) or not name:
            continue
        if name in revisions:
            raise ValueError(f"duplicate alembic revision: {name}")
        revisions[name] = Revision(
            name=name,
            parents=_parents(constants.get("down_revision")),
            restore_backup_required=constants.get(MARKER_NAME) is True,
        )
    return revisions


def ancestors(
    revisions: dict[str, Revision], revision: str
) -> set[str] | None:
    """返回 revision 自身及其全部祖先；迁移图不完整时返回 ``None``。"""
    if revision not in revisions:
        return None
    seen: set[str] = set()
    pending = [revision]
    while pending:
        name = pending.pop()
        if name in seen:
            continue
        item = revisions.get(name)
        if item is None:
            return None
        seen.add(name)
        pending.extend(item.parents)
    return seen


def applied_path(
    revisions: dict[str, Revision],
    current: str | None,
    head: str,
) -> set[str] | None:
    """计算从数据库 current 迁移到 head 会应用的 revision 集合。

    返回 ``None`` 表示无法安全判断，例如 head 不在包内、current 不在包内、
    或 current 不是 head 的祖先（数据库分叉或版本回退）。调用方应把
    ``None`` 当作需要保守保护。
    """
    head_ancestors = ancestors(revisions, head)
    if head_ancestors is None:
        return None
    if current is None:
        return set(head_ancestors)
    if current not in revisions:
        return None
    current_ancestors = ancestors(revisions, current)
    if current_ancestors is None or current not in head_ancestors:
        return None
    return set(head_ancestors - current_ancestors)


def resolve_rollback_policy(
    revisions: dict[str, Revision],
    *,
    manifest_policy: str,
    current: str | None,
    head: str,
    previous_head: str | None,
) -> str:
    """决定本次部署实际使用的数据库回滚策略。

    迁移文件里的 ``RESTORE_BACKUP_REQUIRED`` 标记只能升级保护，不能把显式
    声明的 ``restore-backup-required`` 放宽。标记迁移已经在当前数据库应用后，
    只有当回滚目标 release 也包含同一批标记迁移时才允许自动应用回滚，避免
    未来普通迁移永久要求恢复数据库备份。

    Args:
        revisions: release 包内的迁移图。
        manifest_policy: 发布清单声明的回滚策略（可来自显式环境变量）。
        current: 部署前数据库的 Alembic revision，未知时为 ``None``。
        head: 本 release 的 Alembic head。
        previous_head: 回滚目标 release 的 Alembic head，未知时为 ``None``。

    Returns:
        ``automatic-app-rollback`` 或 ``restore-backup-required``。

    Raises:
        ValueError: 发布清单声明的策略不在允许集合内。
    """
    if manifest_policy not in ROLLBACK_POLICIES:
        raise ValueError("invalid database rollback policy")
    if manifest_policy == RESTORE_BACKUP_REQUIRED:
        return RESTORE_BACKUP_REQUIRED

    # 空迁移目录或断图无法证明 head 不含破坏性迁移。调用方在执行本判定前
    # 已校验 release 包 checksum；这里仍保守要求恢复备份，避免把打包缺陷
    # 误判成可自动回滚。
    if not revisions:
        return RESTORE_BACKUP_REQUIRED

    marked = {
        item.name for item in revisions.values() if item.restore_backup_required
    }
    if not marked:
        return AUTOMATIC_APP_ROLLBACK

    relevant = ancestors(revisions, head)
    if relevant is None:
        return RESTORE_BACKUP_REQUIRED
    relevant &= marked
    if not relevant:
        return AUTOMATIC_APP_ROLLBACK

    applied = applied_path(revisions, current, head)
    if applied is None or applied & marked:
        return RESTORE_BACKUP_REQUIRED

    if previous_head is None:
        return RESTORE_BACKUP_REQUIRED
    previous_ancestors = ancestors(revisions, previous_head)
    if previous_ancestors is None or not relevant.issubset(previous_ancestors):
        return RESTORE_BACKUP_REQUIRED
    return AUTOMATIC_APP_ROLLBACK
