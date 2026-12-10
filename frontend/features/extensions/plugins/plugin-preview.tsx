import type { PluginManifest, PluginPreview } from "./plugin-state";

export function PluginFileList({ files }: { files: string[] }) {
  return files.length > 0 ? <ul className="plugin-file-list">{files.map(file => <li key={file}>{file}</li>)}</ul>
    : <p className="plugin-detail-empty">没有文件。</p>;
}

export function PluginContents({ manifest }: { manifest: PluginManifest }) {
  return <div className="plugin-review-contents">
    {manifest.description && <p>{manifest.description}</p>}
    <details><summary>{manifest.skills.length} 个 Skill</summary>
      {manifest.skills.length ? <PluginFileList files={manifest.skills.map(skill => skill.path)} /> : <p className="plugin-detail-empty">未包含 Skill。</p>}
    </details>
    <details><summary>{manifest.mcp.length} 个 MCP 模板</summary>
      {manifest.mcp.length ? <ul className="plugin-file-list">{manifest.mcp.map(template => <li key={template.id}>
        <strong>{template.name}</strong><span>{template.url} · {template.transport === "sse" ? "SSE" : "Streamable HTTP"}</span>
        {template.header_names.length > 0 && <span>认证请求头：{template.header_names.join("、")}</span>}
      </li>)}</ul> : <p className="plugin-detail-empty">未包含 MCP 模板。</p>}
    </details>
  </div>;
}

export function PluginPreviewContents({ preview }: { preview: PluginPreview }) {
  return <div className="plugin-review-contents">
    <PluginContents manifest={preview.manifest} />
    <details><summary>{preview.files.length} 个文件</summary><PluginFileList files={preview.files} /></details>
    <p className="plugin-dialog-note">安装后，对话可按需使用插件中的 Skill。MCP 模板不会自动保存连接或启用工具。</p>
  </div>;
}
