export type SkillMarkdownParts = {
  metadata: string;
  body: string;
  opening: string;
  separator: string;
  hasFrontmatter: boolean;
};

const FRONTMATTER = /^(\uFEFF?---[^\S\r\n]*\r?\n)([\s\S]*?)(\r?\n---[^\S\r\n]*(?:\r?\n|$))/;

export function splitSkillMarkdown(markdown: string): SkillMarkdownParts {
  const match = FRONTMATTER.exec(markdown);
  if (!match) return { metadata: "", body: markdown, opening: "", separator: "", hasFrontmatter: false };
  return {
    metadata: match[2],
    body: markdown.slice(match[0].length),
    opening: match[1],
    separator: match[3],
    hasFrontmatter: true,
  };
}

export function updateSkillMarkdown(
  original: string,
  field: "metadata" | "body",
  value: string,
): string {
  const parts = splitSkillMarkdown(original);
  const metadata = field === "metadata" ? value : parts.metadata;
  const body = field === "body" ? value : parts.body;
  if (parts.hasFrontmatter) return `${parts.opening}${metadata}${parts.separator}${body}`;
  return `---\n${metadata}\n---\n\n${body}`;
}
