import { Skeleton, SkeletonTable, type SkeletonTableColumn } from "../../components/ui/skeleton";

/**
 * 文档表格的加载骨架行。
 *
 * 在真实表格的 `<tbody>` 内替换数据行：表头、固定列宽、64px 行高以及移动端
 * 的卡片式重排都沿用真实表格的类，避免骨架与内容之间出现列线或高度跳动。
 * 占位块对辅助技术隐藏，加载状态由表格容器的 `aria-busy` 与页脚 live region 表达。
 */
const DOCUMENT_SKELETON_COLUMNS: SkeletonTableColumn[] = [
  {
    content: (
      <div className="document-name">
        <span className="file-symbol">
          <Skeleton className="skeleton-fill" />
        </span>
        <span className="filename document-skeleton-filename">
          <span className="skeleton-text-line">
            <Skeleton className="document-skeleton-title" />
          </span>
          <span className="skeleton-text-line document-skeleton-meta-line">
            <Skeleton className="document-skeleton-meta" />
          </span>
        </span>
      </div>
    ),
  },
  { content: <Skeleton className="document-skeleton-badge" /> },
  {
    className: "size-column metadata",
    content: <Skeleton className="document-skeleton-readout" />,
  },
  {
    className: "date-column metadata",
    content: <Skeleton className="document-skeleton-readout" />,
  },
  {
    content: (
      <div className="row-actions">
        <Skeleton className="document-skeleton-action" />
        <Skeleton className="document-skeleton-action" />
      </div>
    ),
  },
];

export function DocumentTableSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <SkeletonTable
      rows={rows}
      columns={DOCUMENT_SKELETON_COLUMNS}
      className="document-skeleton-row"
    />
  );
}
