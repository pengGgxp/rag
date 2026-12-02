import { redirect } from "next/navigation";

export default async function KnowledgeLibraryPage({ params }: { params: Promise<{ libraryId: string }> }) {
  const { libraryId } = await params;
  redirect(`/knowledge/${encodeURIComponent(libraryId)}/documents`);
}
