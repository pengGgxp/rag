"use client";

import {
  ArrowLeft,
  BookOpen,
  Plus,
} from "lucide-react";
import { SearchInput } from "../components/ui/search-input";
import { useMemo } from "react";
import type {
  KnowledgeBase,
  WorkspaceScreen,
} from "./workspace-types";

export function KnowledgeNavigation({
  screen,
  selected,
  filteredLibraries,
  librarySearch,
  libraryLoading,
  canEdit,
  onCatalog,
  onLibrarySearchChange,
  onOpenLibrary,
  onCreateLibrary,
}: {
  screen: WorkspaceScreen;
  selected?: KnowledgeBase;
  filteredLibraries: KnowledgeBase[];
  librarySearch: string;
  libraryLoading: boolean;
  canEdit: boolean;
  onCatalog: () => void;
  onLibrarySearchChange: (value: string) => void;
  onOpenLibrary: (id: string) => void;
  onCreateLibrary: () => void;
}) {
  // 切换列表包含当前知识库并标记为选中，让面板始终能回答「我在哪」；
  // 其它库按最近 5 个展示，其余通过「全部知识库」进入目录页。
  const visibleLibraries = useMemo(() => {
    const current = filteredLibraries.find((library) => library.id === selected?.id);
    const others = filteredLibraries.filter((library) => library.id !== selected?.id).slice(0, 5);
    return current ? [current, ...others] : others;
  }, [filteredLibraries, selected?.id]);
  return (
    <div className="panel-stack">
      {/* 上段：层级返回。返回上级表达的是层级而非同级选项，因此与下方的
          集合列表用 hairline 分开，不再和分区导航混排。 */}
      {screen === "knowledge" && selected && (
        <button className="panel-item panel-back" onClick={onCatalog}>
          <ArrowLeft size={16} />
          <span>全部知识库</span>
        </button>
      )}
      {screen !== "catalog" && (
        <section className="knowledge-switcher" aria-label="切换知识库">
          <div className="panel-group-heading">
            <span>切换知识库</span>
            <button
              type="button"
              className="panel-heading-action"
              title="新建知识库"
              aria-label="新建知识库"
              disabled={!canEdit}
              onClick={onCreateLibrary}
            >
              <Plus size={14} />
            </button>
          </div>
          <SearchInput
            label="搜索知识库"
            placeholder="搜索知识库"
            value={librarySearch}
            onChange={(event) => onLibrarySearchChange(event.target.value)}
            onClear={() => onLibrarySearchChange("")}
            className="panel-search"
          />
          <nav className="panel-list" aria-label="最近知识库">
            {visibleLibraries.map((library) => (
              <button
                key={library.id}
                className={`panel-item ${library.id === selected?.id ? "selected" : ""}`}
                aria-current={library.id === selected?.id ? "page" : undefined}
                onClick={() => onOpenLibrary(library.id)}
              >
                <BookOpen size={16} />
                <span>{library.name}</span>
              </button>
            ))}
            {libraryLoading && <p className="panel-empty">正在加载…</p>}
            {!libraryLoading && !visibleLibraries.length && (
              <p className="panel-empty">
                {librarySearch ? "没有匹配的知识库" : "没有其他知识库"}
              </p>
            )}
          </nav>
        </section>
      )}
    </div>
  );
}

/**
 * 知识库目录页的上下文面板：分类入口 + 标签多选筛选。
 *
 * 分类字段尚未进入后端，本轮用固定入口占位；标签从已加载的知识库聚合去重并计数，
 * 点击只更新筛选条件，不触发导航。条目使用原生 button，键盘 Enter/Space 与触控
 * 目标由按钮本身提供，选中态通过 aria-current / aria-pressed 暴露。
 */
