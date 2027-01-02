import { HydratedNote, ImageAttachment, VaultBridge } from "../types";
import { splitFrontmatter } from "../protocol/frontmatter";
import { extractHeadingSection, extractWikilinks } from "../protocol/markdown";

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".heic": "image/heic",
};

/**
 * Pure VaultBridge-based context hydrator (zero Node imports — Mobile-safe).
 * Resolves `[[wikilinks]]`, `![[image.png]]`, standard Markdown images, and fork history excerpts.
 */
export function stripExecutionTrace(text: string): string {
  return text.replace(/^> *\[!note\]- *(?:执行轨迹|Execution trace)[^\n]*(?:\n>[^\n]*)*\n?/gim, "").trim();
}

export async function hydrateWikilinks(
  vault: VaultBridge,
  text: string,
  sourcePath: string,
  maxPerNote: number,
  maxTotal: number
): Promise<HydratedNote[]> {
  const refs = extractWikilinks(text);
  const hydrated: HydratedNote[] = [];
  let totalChars = 0;

  for (const ref of refs) {
    const turnHeading = /^T\d{3,}\b/i.test(ref.heading ?? "");
    if (!turnHeading && totalChars >= maxTotal) continue;
    const targetPath = await vault.resolveLinkPath(ref.path, sourcePath);
    if (!targetPath || targetPath === sourcePath) continue;
    if (!targetPath.endsWith(".md")) continue;
    if (!(await vault.exists(targetPath))) continue;

    let raw = await vault.read(targetPath);
    const type = turnHeading ? splitFrontmatter(raw).data.type : undefined;
    const turn = type === "agent-thread" || type === "agent-room";
    if (!turn && totalChars >= maxTotal) continue;
    if (ref.heading) {
      const sec = extractHeadingSection(raw, ref.heading);
      if (turnHeading && !sec) continue;
      if (sec) raw = sec;
      if (turn) {
        raw = stripExecutionTrace(raw)
          .replace(/^### [^\n]+\r?\n(?:%% *ap:turn=[^\n]+%%\r?\n)?/, "")
          .replace(/\n---\s*$/, "").trim();
      }
    }

    const budget = turn ? raw.length : Math.min(maxPerNote, maxTotal - totalChars);
    const truncated = raw.length > budget;
    const content = truncated ? raw.slice(0, budget) + "\n...(truncated)" : raw;
    if (!turn) totalChars += content.length;

    hydrated.push({
      link: ref.raw,
      filePath: targetPath,
      heading: ref.heading,
      content,
      truncated,
    });
  }
  return hydrated;
}

export async function extractImageAttachments(
  vault: VaultBridge,
  text: string,
  sourcePath: string
): Promise<ImageAttachment[]> {
  const candidatePaths: Array<{ link: string; rawPath: string }> = [];
  // 1. Obsidian wikilink embeds: ![[Pasted image ....png]] or [[img.jpg]]
  for (const ref of extractWikilinks(text)) {
    candidatePaths.push({ link: ref.raw, rawPath: ref.path });
  }
  // 2. Standard Markdown images: ![alt](path/to/image.png)
  const mdImgRe = /!\[[^\]]*\]\(([^)\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdImgRe.exec(text)) !== null) {
    let decoded = m[1];
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // keep original
    }
    candidatePaths.push({ link: m[0], rawPath: decoded });
  }

  const attachments: ImageAttachment[] = [];
  const seen = new Set<string>();
  const vaultRoot = vault.getVaultRootPath();

  for (const item of candidatePaths) {
    if (attachments.length >= 6) break;
    const ext = getLowerExtname(item.rawPath);
    const mimeType = MIME_BY_EXT[ext];
    if (!mimeType) continue;

    const resolved =
      (await vault.resolveLinkPath(item.rawPath, sourcePath)) ??
      ((await vault.exists(item.rawPath)) ? item.rawPath : null);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);

    attachments.push({
      link: item.link,
      filePath: resolved,
      absPath: joinVaultFsPath(vaultRoot, resolved),
      mimeType,
    });
  }
  return attachments;
}

export function buildForkSeedExcerpt(
  threadMarkdown: string,
  maxChars: number
): string {
  const { body } = splitFrontmatter(threadMarkdown);
  const trimmed = body.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return "...(earlier turns omitted)...\n\n" + trimmed.slice(-maxChars);
}

function getLowerExtname(rawPath: string): string {
  const clean = rawPath.split(/[?#]/)[0];
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

function joinVaultFsPath(vaultRoot: string, relPath: string): string {
  if (!vaultRoot) return relPath;
  const sep = vaultRoot.includes("\\") && !vaultRoot.includes("/") ? "\\" : "/";
  const cleanRoot = vaultRoot.replace(/[\\/]+$/, "");
  const cleanRel = relPath.replace(/^[\\/]+/, "").replace(/\//g, sep);
  return `${cleanRoot}${sep}${cleanRel}`;
}
