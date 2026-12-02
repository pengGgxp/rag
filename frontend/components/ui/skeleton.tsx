import type { CSSProperties, ReactNode } from "react";

/**
 * 加载骨架的基础标记组件。
 *
 * 这些组件只输出静态标记：不读取浏览器状态、不设置随机宽度、不做错峰或位移，
 * 可以在服务端渲染，也可以在真实列表和表格中替换数据节点。占位块自身
 * `aria-hidden`，加载状态由外层容器的 `aria-busy` 和 live region 表达；
 * 动效只保留低幅呼吸，具体样式见 `app/styles.css` 中的 `.skeleton-block`。
 */

/** 骨架尺寸：数字按 px 处理，字符串可直接传百分比或 CSS 变量。 */
export type SkeletonSize = number | string;

function cssSize(value: SkeletonSize | undefined): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "number" ? `${value}px` : value;
}

export function Skeleton({
  width,
  height,
  radius,
  className,
  style,
}: {
  /** 占位宽度；不传时由所在容器类决定。 */
  width?: SkeletonSize;
  /** 占位高度；不传时由所在容器类决定。 */
  height?: SkeletonSize;
  /** 圆角；不传时沿用基础圆角。 */
  radius?: SkeletonSize;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <span
      aria-hidden="true"
      className={className ? `skeleton-block ${className}` : "skeleton-block"}
      style={{
        ...(width !== undefined ? { width: cssSize(width) } : {}),
        ...(height !== undefined ? { height: cssSize(height) } : {}),
        ...(radius !== undefined ? { borderRadius: cssSize(radius) } : {}),
        ...style,
      }}
    />
  );
}

const DEFAULT_TEXT_WIDTHS: SkeletonSize[] = ["100%", "68%"];

/**
 * 多行文本骨架。默认宽度是固定的递减比例，避免每次渲染宽度随机变化；
 * 每行的高度由 `.skeleton-text-line` 承接真实文本行高，外层的字体大小和行高
 * 与真实节点共用容器类时即可保持整体高度一致。
 */
export function SkeletonText({
  lines = 2,
  widths = DEFAULT_TEXT_WIDTHS,
  height = 10,
  gap,
  className,
}: {
  lines?: number;
  /** 每行宽度，按顺序取用，超出后复用最后一项。 */
  widths?: SkeletonSize[];
  height?: SkeletonSize;
  gap?: SkeletonSize;
  className?: string;
}) {
  const count = Math.max(1, Math.round(lines));
  return (
    <span
      aria-hidden="true"
      className={className ? `skeleton-text ${className}` : "skeleton-text"}
      style={gap !== undefined ? { gap: cssSize(gap) } : undefined}
    >
      {Array.from({ length: count }, (_, index) => (
        <span className="skeleton-text-line" key={index}>
          <Skeleton
            width={widths[Math.min(index, widths.length - 1)] ?? "100%"}
            height={height}
          />
        </span>
      ))}
    </span>
  );
}

/** 列表骨架行容器；列布局由业务侧复用真实行的网格类或 CSS 变量决定。 */
export function SkeletonRow({
  children,
  className,
}: {
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div aria-hidden="true" className={className ? `skeleton-row ${className}` : "skeleton-row"}>
      {children}
    </div>
  );
}

/** 卡片骨架容器；卡片外壳与内部结构由业务侧复用真实卡片的类组合。 */
export function SkeletonCard({
  children,
  className,
}: {
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div aria-hidden="true" className={className ? `skeleton-card ${className}` : "skeleton-card"}>
      {children}
    </div>
  );
}

/** 表格骨架的列描述；`content` 应与真实单元格同构，缺省时输出一根文本占位。 */
export type SkeletonTableColumn = {
  className?: string;
  content?: ReactNode;
};

/**
 * 表格骨架行。
 *
 * 该组件在真实 `<table>` 的 `<tbody>` 内使用：复用真实表头、固定列宽和单元格类，
 * 只替换数据行，因此桌面列线与移动端卡片式重排都与加载后的内容一致。
 * 行和占位块均对辅助技术隐藏，状态交给表格容器的 `aria-busy`。
 */
export function SkeletonTable({
  rows = 4,
  columns,
  className,
}: {
  rows?: number;
  columns: number | SkeletonTableColumn[];
  className?: string;
}) {
  const cells: SkeletonTableColumn[] = typeof columns === "number"
    ? Array.from({ length: Math.max(0, columns) }, () => ({}))
    : columns;
  return (
    <>
      {Array.from({ length: Math.max(0, Math.round(rows)) }, (_, row) => (
        <tr key={row} aria-hidden="true" className={className}>
          {cells.map((cell, column) => (
            <td key={column} className={cell.className}>
              {cell.content ?? <Skeleton />}
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}
