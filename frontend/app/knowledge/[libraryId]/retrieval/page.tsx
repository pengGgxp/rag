"use client";

import { useParams } from "next/navigation";
import KnowledgeWorkspace from "../../../knowledge-workspace";

export default function KnowledgeRetrievalPage() {
  const { libraryId } = useParams<{ libraryId: string }>();
  return <KnowledgeWorkspace screen="knowledge" libraryId={libraryId} view="retrieval" />;
}
