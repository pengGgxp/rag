"use client";

import {
  ArrowLeft,
  BookOpen,
  Briefcase,
  FolderClosed,
  FolderKanban,
  GraduationCap,
  Plus,
  Search,
  Settings2,
} from "lucide-react";
import { useMemo } from "react";
import type {
  KnowledgeBase,
  KnowledgeView,
  WorkspaceScreen,
} from "./workspace-types";

// 分类字段尚未进入后端模型：目录面板先给出固定分类作为入口占位，点击只提示待开放。
const CATEGORY_PLACEHOLDERS = [
  { name: "工作", icon: Briefcase },
  { name: "学习", icon: GraduationCap },
  { name: "项目", icon: FolderKanban },
] as const;

export function KnowledgeNavigation({
  screen,
  view,
  selected,
  libraries,
  filteredLibraries,
  activeDocumentCount,
  documentsLoading = false,
  librarySearch,
  libraryLoading,
  canEdit,
  onCatalog,
  onViewChange,
  onLibrarySearchChange,
  onOpenLibrary,
  onCreateLibrary,
}: {
  screen: WorkspaceScreen;
  view: KnowledgeView;
  selected?: KnowledgeBase;
  libraries: KnowledgeBase[];
  filteredLibraries: KnowledgeBase[];
  activeDocumentCount: number;
  documentsLoading?: boolean;
  librarySearch: string;
  libraryLoading: boolean;
  canEdit: boolean;
  onCatalog: () => void;
  onViewChange: (view: KnowledgeView) => void;
  onLibrarySearchChange: (value: string) => void;
  onOpenLibrary: (id: string) => void;
  onCreateLibrary: () => void;
}) {
  return (
    <>
      {screen === "knowledge" && selected && (
        <nav className="knowledge-navigation" aria-label="知识库管理">
          <button className="back-link" onClick={onCatalog}>
            <ArrowLeft size={15} />
            全部知识库
          </button>
          <div className="knowledge-navigation-title">
            <BookOpen size={18} />
            <strong>{selected.name}</strong>
          </div>
          <button
            className={view === "documents" ? "selected" : ""}
            onClick={() => onViewChange("documents")}
            aria-current={view === "documents" ? "page" : undefined}
          >
            <FolderClosed size={16} />
            文档<span>{documentsLoading ? <span className="count-placeholder" aria-hidden="true" /> : activeDocumentCount}</span>
          </button>
          <button
            className={view === "retrieval" ? "selected" : ""}
            disabled={selected.status === "archived"}
            onClick={() => onViewChange("retrieval")}
            aria-current={view === "retrieval" ? "page" : undefined}
          >
            <Search size={16} />
            检索测试
          </button>
          <button
            className={view === "settings" ? "selected" : ""}
            onClick={() => onViewChange("settings")}
            aria-current={view === "settings" ? "page" : undefined}
          >
            <Settings2 size={16} />
            配置
          </button>
        </nav>
      )}
      {screen !== "catalog" && (
        <>
          <div className="sidebar-section-heading">
            <span>切换知识库</span>
            <span className="sidebar-heading-actions">
              <span>{libraries.length}</span>
              <button
                className="icon-button"
                title="新建知识库"
                aria-label="新建知识库"
                disabled={!canEdit}
                onClick={onCreateLibrary}
              >
                <Plus size={16} />
              </button>
            </span>
          </div>
          <label className="search-field sidebar-search">
            <Search size={15} />
            <input
              aria-label="搜索知识库"
              placeholder="搜索知识库"
              value={librarySearch}
              onChange={(event) => onLibrarySearchChange(event.target.value)}
            />
          </label>
          <nav className="library-list" aria-label="知识库">
            {filteredLibraries.map((library) => (
              <button
                key={library.id}
                className={`library-item ${selected?.id === library.id ? "selected" : ""}`}
                aria-current={selected?.id === library.id ? "page" : undefined}
                onClick={() => onOpenLibrary(library.id)}
              >
                <BookOpen size={17} />
                <span>{library.name}</span>
                <small>{library.document_count}</small>
              </button>
            ))}
            {libraryLoading && <p className="sidebar-empty">正在加载…</p>}
            {!libraryLoading && !filteredLibraries.length && (
              <p className="sidebar-empty">
                {librarySearch ? "没有匹配的知识库" : "暂无知识库"}
              </p>
            )}
          </nav>
          <button
            className="create-library"
            disabled={!canEdit}
            onClick={onCreateLibrary}
          >
            <Plus size={16} />
            新建知识库
          </button>
        </>
      )}
    </>
  );
}

/**
 * 知识库目录页的上下文面板：分类入口 + 标签多选筛选。
 *
 * 分类字段尚未进入后端，本轮用固定入口占位；标签从已加载的知识库聚合去重并计数，
 * 点击只更新筛选条件，不触发导航。条目使用原生 button，键盘 Enter/Space 与触控
 * 目标由按钮本身提供，选中态通过 aria-current / aria-pressed 暴露。
 */
export function KnowledgeCatalogPanel({
  libraries,
  selectedTags,
  loading,
  onToggleTag,
  onClearTags,
  onPlaceholderCategory,
}: {
  libraries: KnowledgeBase[];
  selectedTags: string[];
  loading: boolean;
  onToggleTag: (tag: string) => void;
  onClearTags: () => void;
  onPlaceholderCategory: (name: string) => void;
}) {
  // 同一标签只在面板出现一次，计数表示拥有该标签的知识库数量；按使用次数降序排列。
  const tags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const library of libraries) {
      for (const rawTag of library.tags) {
        const tag = rawTag.trim();
        if (tag) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return Array.from(counts, ([name, count]) => ({ name, count })).sort(
      (left, right) => right.count - left.count || left.name.localeCompare(right.name, "zh-Hans-CN"),
    );
  }, [libraries]);

  return (
    <div className="catalog-filter-panel">
      <div className="catalog-filter-group" role="group" aria-label="分类">
        <div className="sidebar-section-heading">
          <span>分类</span>
        </div>
        <button
          type="button"
          className="catalog-filter-item selected"
          aria-current="true"
          title="显示全部知识库"
          onClick={onClearTags}
        >
          <BookOpen size={16} />
          <span>全部知识库</span>
          {!loading && <small>{libraries.length}</small>}
        </button>
        {CATEGORY_PLACEHOLDERS.map(({ name, icon: Icon }) => (
          <button
            key={name}
            type="button"
            className="catalog-filter-item"
            onClick={() => onPlaceholderCategory(name)}
          >
            <Icon size={16} />
            <span>{name}</span>
          </button>
        ))}
      </div>
      <div className="catalog-filter-group" role="group" aria-label="标签">
        <div className="sidebar-section-heading">
          <span>标签</span>
          {!loading && tags.length > 0 && (
            <span className="sidebar-heading-actions">
              <span>{selectedTags.length ? `已选 ${selectedTags.length}` : tags.length}</span>
            </span>
          )}
        </div>
        {loading ? (
          <p className="sidebar-empty">正在加载…</p>
        ) : tags.length ? (
          <div className="catalog-tag-options">
            {tags.map(({ name, count }) => {
              const active = selectedTags.includes(name);
              return (
                <button
                  key={name}
                  type="button"
                  className={`catalog-tag-filter${active ? " selected" : ""}`}
                  aria-pressed={active}
                  title={`${name}（${count}）`}
                  onClick={() => onToggleTag(name)}
                >
                  <span className="catalog-tag-name">{name}</span>
                  <span className="catalog-tag-count">{count}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <p className="sidebar-empty">暂无标签</p>
        )}
      </div>
    </div>
  );
}
