from uuid import UUID

from fastapi import Request
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.operations.audit_log import record_audit
from ..identity.auth import Access
from ..models import Document, DocumentStatus, KnowledgeBase, KnowledgeBaseStatus, QueryTrace
from .schemas import KnowledgeBaseCreate, KnowledgeBaseRead, KnowledgeBaseUpdate


def create_knowledge_base(payload: KnowledgeBaseCreate, request: Request,
                          db: Session, access: Access):
    knowledge_base = KnowledgeBase(
        name=payload.name,
        description=payload.description,
        tags=payload.tags,
        account_id=access.user_id,
        owner_id=access.user_id,
    )
    db.add(knowledge_base)
    db.flush()
    record_audit(
        db, owner_user_id=access.user_id, actor_user_id=access.user_id,
        action="knowledge_base.created", resource_type="knowledge_base",
        resource_id=knowledge_base.id,
        metadata={"name": payload.name[:100], "tags": payload.tags},
        request=request,
    )
    db.commit()
    db.refresh(knowledge_base)
    return KnowledgeBaseRead.model_validate(knowledge_base)


def update_knowledge_base(
    knowledge_base_id: UUID,
    payload: KnowledgeBaseUpdate,
    request: Request,
    db: Session,
    access: Access,
):
    knowledge_base = access.library(
        db, knowledge_base_id, write=True, allow_archived=True,
    )
    knowledge_base.name = payload.name
    knowledge_base.description = payload.description
    if payload.tags is not None:
        knowledge_base.tags = payload.tags
    record_audit(
        db, owner_user_id=access.user_id, actor_user_id=access.user_id,
        action="knowledge_base.updated", resource_type="knowledge_base",
        resource_id=knowledge_base.id,
        metadata={
            "name": payload.name[:100],
            "has_description": bool(payload.description),
            "tags": payload.tags if payload.tags is not None else knowledge_base.tags,
        },
        request=request,
    )
    db.commit()
    db.refresh(knowledge_base)
    return KnowledgeBaseRead.model_validate(knowledge_base)


def archive_knowledge_base(
    knowledge_base_id: UUID,
    request: Request,
    db: Session,
    access: Access,
):
    knowledge_base = access.library(
        db, knowledge_base_id, write=True, allow_archived=True,
    )
    if knowledge_base.status == KnowledgeBaseStatus.ARCHIVED:
        return KnowledgeBaseRead.model_validate(knowledge_base)
    knowledge_base.status = KnowledgeBaseStatus.ARCHIVED
    record_audit(
        db, owner_user_id=access.user_id, actor_user_id=access.user_id,
        action="knowledge_base.archived", resource_type="knowledge_base",
        resource_id=knowledge_base.id, request=request,
    )
    db.commit()
    db.refresh(knowledge_base)
    return KnowledgeBaseRead.model_validate(knowledge_base)


def restore_knowledge_base(
    knowledge_base_id: UUID,
    request: Request,
    db: Session,
    access: Access,
):
    knowledge_base = access.library(db, knowledge_base_id, write=True, allow_archived=True)
    if knowledge_base.status != KnowledgeBaseStatus.ARCHIVED:
        return KnowledgeBaseRead.model_validate(knowledge_base)
    active_documents = db.scalars(select(Document).where(
        Document.knowledge_base_id == knowledge_base.id,
        Document.is_active.is_(True), Document.status != DocumentStatus.DELETED,
    )).all()
    knowledge_base.status = (
        KnowledgeBaseStatus.READY
        if any(document.status == DocumentStatus.READY for document in active_documents)
        else KnowledgeBaseStatus.DRAFT
    )
    record_audit(
        db, owner_user_id=access.user_id, actor_user_id=access.user_id,
        action="knowledge_base.restored", resource_type="knowledge_base",
        resource_id=knowledge_base.id, request=request,
    )
    db.commit()
    db.refresh(knowledge_base)
    return KnowledgeBaseRead.model_validate(knowledge_base)


def list_knowledge_bases(db: Session, access: Access):
    """列出可见知识库，附带有效文档数与最近检索时间。

    最近检索时间取 ``query_traces`` 中该知识库最新一条记录的 ``created_at``；
    检索测试与知识检索都会写入该表，因此它反映真实发生过的检索，从未检索时为 None。

    Args:
        db: 数据库会话。
        access: 当前请求的访问上下文，用于限定可见知识库。

    Returns:
        KnowledgeBaseRead 列表，按创建时间倒序。
    """
    rows = db.execute(
        select(
            KnowledgeBase,
            func.count(Document.id),
            select(func.max(QueryTrace.created_at))
            .where(QueryTrace.knowledge_base_id == KnowledgeBase.id)
            .correlate(KnowledgeBase)
            .scalar_subquery(),
        )
        .outerjoin(
            Document,
            (Document.knowledge_base_id == KnowledgeBase.id)
            & (Document.status != DocumentStatus.DELETED)
            & Document.is_active.is_(True),
        )
        .where(access.visible_libraries())
        .group_by(KnowledgeBase.id)
        .order_by(KnowledgeBase.created_at.desc())
    ).all()
    return [
        KnowledgeBaseRead.model_validate(kb).model_copy(
            update={"document_count": count, "last_retrieval_at": last_retrieval}
        )
        for kb, count, last_retrieval in rows
    ]
