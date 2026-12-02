import { Skeleton, SkeletonCard, SkeletonRow, SkeletonText } from "../../components/ui/skeleton";

/**
 * 资源库的加载骨架。
 *
 * 网格骨架和列表骨架都直接复用真实卡片/行的容器类与列变量：
 * - 网格卡片沿用 `.resource-card`、`.workspace-file-icon`、`.resource-item-*`，
 *   96px 封面、两行名称、meta 和底栏与加载后的卡片同构；
 * - 列表行沿用 `.resource-row`（列模板来自 `--workspace-file-columns`）和
 *   `.resource-list-*`，因此在各容器宽度下与实际行保持同一列线。
 */

/** 资源网格骨架：默认展示一行的 8 张卡片，封面、两行名称、meta 与底栏同真实卡片。 */
export function ResourceGridSkeleton({ count = 8 }: { count?: number }) {
  return (
    <>
      {Array.from({ length: Math.max(0, Math.round(count)) }, (_, index) => (
        <SkeletonCard
          key={index}
          className="resource-item resource-card resource-card-skeleton"
        >
          <div className="resource-item-open">
            <Skeleton className="workspace-file-icon" />
            <div className="resource-item-copy">
              <span className="resource-item-name resource-skeleton-name">
                <SkeletonText lines={2} widths={["96%", "64%"]} height={10} />
              </span>
              <span className="resource-item-meta resource-skeleton-meta">
                <Skeleton className="resource-skeleton-meta-line" />
              </span>
            </div>
          </div>
          <div className="resource-item-bottom">
            <Skeleton className="resource-skeleton-date" />
            <div className="resource-item-actions">
              <Skeleton className="resource-skeleton-action" />
            </div>
          </div>
        </SkeletonCard>
      ))}
    </>
  );
}

/** 资源列表骨架：默认展示 4 行，列宽沿用真实列表的 `--workspace-file-columns`。 */
export function ResourceListSkeleton({ count = 4 }: { count?: number }) {
  return (
    <>
      {Array.from({ length: Math.max(0, Math.round(count)) }, (_, index) => (
        <SkeletonRow
          key={index}
          className="resource-item resource-row resource-skeleton-row"
        >
          <div className="resource-item-open">
            <span className="workspace-file-icon">
              <Skeleton className="skeleton-fill" />
            </span>
            <div className="resource-item-copy">
              <span className="resource-item-name resource-skeleton-name">
                <Skeleton className="resource-skeleton-name-line" />
              </span>
            </div>
          </div>
          <Skeleton className="resource-list-type resource-skeleton-cell resource-skeleton-type" />
          <Skeleton className="resource-list-path resource-skeleton-cell resource-skeleton-path" />
          <Skeleton className="resource-list-size resource-skeleton-cell resource-skeleton-size" />
          <Skeleton className="resource-list-date resource-skeleton-cell resource-skeleton-date-cell" />
          <div className="resource-item-bottom">
            <div className="resource-item-actions">
              <Skeleton className="resource-skeleton-action" />
            </div>
          </div>
        </SkeletonRow>
      ))}
    </>
  );
}
