"use client";

import "@svar-ui/react-filemanager/all.css";
// 复用正式资源页的表单、命令按钮与弹窗规则（.workspace-command / .workspace-dialog-form /
// .modal-footer 都只定义在这里）。这些类名在本页同样在用，缺了它按钮会退化成无边框
// 文字、输入框会退回浏览器原生外观。
import "../resource-library.css";
import "../../features/resources/willow/willow.css";
import "../../features/resources/willow/willow-menu.css";
import { WillowExplorer } from "../../features/resources/willow/willow-explorer";
import { WorkspaceHeader } from "../workspace-header";
import { WorkspaceShell } from "../workspace-shell";
import { AdminChangesBoundary } from "../admin/admin-changes";
import "../admin/platform-content.css";

/**
 * 「我的资源」：用 SVAR Willow 原生文件管理器承载既有资源库接口。
 *
 * 这里替换掉了原来的自绘资源列表，接口、权限与写入语义保持不变；旧实现
 * （`app/resource-library.tsx`）保留在仓库里但不再挂到任何路由，供回退比对。
 *
 * 深链接 `?path=`、`?q=`、`?file=` 由 `WillowExplorer` 自己消费：地址参数属于这个
 * 页面的状态，放在组件里比在页面壳里再透传一次更少一层耦合。
 */
export default function ResourcesPage() {
  return (
    <AdminChangesBoundary guardHistory>
      <WorkspaceShell screen="files">
        <WorkspaceHeader title="我的资源" />
        <div className="workspace-body workspace-files-page willow-page">
          <WillowExplorer />
        </div>
      </WorkspaceShell>
    </AdminChangesBoundary>
  );
}