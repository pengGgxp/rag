"use client";

import { createContext, useCallback, useContext, useId, useState, type ReactNode } from "react";
import { Download, FileText, Loader2 } from "lucide-react";
import { downloadFile } from "./api";
import { useAuth } from "./auth";
import { InlineFileImage } from "./resource-preview";
import { Tooltip } from "../components/ui/tooltip";
import { activityFiles, activityItem, type ToolEvent } from "./conversation-display";
import { latestImageTask } from "./image-task-state";
import type { ImageTaskResult } from "./image-task-result";
import { plainLinkClick, useResourceFilePreview } from "./resource-file-link";
import "./conversation-files.css";

type FileContextValue = ReturnType<typeof useResourceFilePreview> & {
  images: Record<string, ImageTaskResult>; updateImage: (value: ImageTaskResult) => void;
};
const FileContext = createContext<FileContextValue | null>(null);
export const useMessageFiles = () => useContext(FileContext);

const imagePattern = /\.(png|jpe?g|webp|gif|avif|bmp)$/i;
const fileName = (path: string) => path.split("/").at(-1) || path;

export function MessageFileProvider({ scope, children }: { scope: string; children: ReactNode }) {
  const preview = useResourceFilePreview(scope);
  const [images, setImages] = useState<Record<string, ImageTaskResult>>({});
  const updateImage = useCallback((value: ImageTaskResult) => setImages(old => ({
    ...old, [value.task_id]: old[value.task_id] ? latestImageTask(old[value.task_id], value) : value,
  })), []);
  return <FileContext.Provider value={{ ...preview, images, updateImage }}>
    {children}{preview.preview}
  </FileContext.Provider>;
}

export function MessageFiles({ events }: { events: ToolEvent[] }) {
  const context = useMessageFiles()!;
  const { session } = useAuth();
  const [downloadError, setDownloadError] = useState("");
  const listId = useId();
  const files = activityFiles(events.map(event => activityItem({
    ...event, image_task: event.image_task
      ? latestImageTask(event.image_task, context.images[event.image_task.task_id]) : undefined,
  })));
  const available = files.filter(file => file.availability !== "missing");
  // 图片在消息里直接显示缩略内容，下载放在查看器；下方文件区只列其他文件，避免同一资源出现两个入口。
  const images = available.filter(file => imagePattern.test(fileName(file.path)));
  const documents = available.filter(file => !imagePattern.test(fileName(file.path)));
  return <>
    {images.length > 0 && <div className="message-image-results">
      {images.map(file => <InlineFileImage key={file.id} file={{ type: "resource", id: file.id, name: fileName(file.path) }}
        scope={session.user.id} onOpen={element => void context.open(file.id, element)} />)}
    </div>}
    {documents.length > 0 && <div className="message-files" role="group" aria-label="本轮文件">
      {documents.map(file => {
        const name = fileName(file.path);
        return <div key={file.id} className="message-file-item">
          <div className="message-file-actions"><a className="message-file" href={file.url || `/resources?file=${encodeURIComponent(file.id)}`}
            data-file-preview-trigger={`${listId}-${file.id}`}
            title={file.path} aria-label={`查看文件：${file.path}`} aria-busy={context.busyId === file.id}
            onClick={event => { if (plainLinkClick(event)) { event.preventDefault(); void context.open(file.id, event.currentTarget); } }}>
            {context.busyId === file.id ? <Loader2 size={17} className="spin" aria-hidden="true" /> : <FileText size={17} aria-hidden="true" />}
            <span className="message-file-name">{name}</span>
          </a><Tooltip content={`下载 ${name}`}><button type="button" className="icon-button" aria-label={`下载 ${name}`} onClick={() => void downloadFile(`/resources/${file.id}/download`, name).catch(() => setDownloadError("下载失败，请重试"))}><Download size={17} aria-hidden="true" /></button></Tooltip></div></div>;
      })}
    </div>}
    {context.error && <p className="message-file-error" role="alert">{context.error}</p>}
    {downloadError && <p className="message-file-error" role="alert">{downloadError}</p>}
  </>;
}
