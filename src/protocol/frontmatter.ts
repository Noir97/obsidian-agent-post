import { AgentDocFrontmatter } from "../types";

export interface SplitFrontmatter {
  hasFrontmatter: boolean;
  rawYaml: string;
  data: AgentDocFrontmatter;
  body: string;
}

const FM_REGEX = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/**
 * Lightweight, dependency-free YAML frontmatter parser tailored to
 * Obsidian note properties (scalars, inline arrays, block arrays).
 */
export function splitFrontmatter(markdown: string): SplitFrontmatter {
  const match = FM_REGEX.exec(markdown);
  if (!match) {
    return {
      hasFrontmatter: false,
      rawYaml: "",
      data: {},
      body: markdown,
    };
  }

  const rawYaml = match[1];
  const body = markdown.slice(match[0].length);
  const data = parseSimpleYaml(rawYaml);

  return {
    hasFrontmatter: true,
    rawYaml,
    data,
    body,
  };
}

export function parseSimpleYaml(yaml: string): AgentDocFrontmatter {
  const result: AgentDocFrontmatter = {};
  const lines = yaml.split(/\r?\n/);
  let currentListKey: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    // Block list item: "  - item"
    const listMatch = /^\s+-\s+(.*)$/.exec(line);
    if (listMatch && currentListKey) {
      const existing = result[currentListKey];
      const arr = Array.isArray(existing) ? existing : [];
      arr.push(parseScalar(listMatch[1].trim()));
      result[currentListKey] = arr;
      continue;
    }

    currentListKey = null;
    const kvMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kvMatch) {
      continue;
    }

    const key = kvMatch[1];
    const rawVal = stripInlineComment(kvMatch[2].trim());

    if (rawVal === "") {
      // Possibly followed by a block list
      currentListKey = key;
      result[key] = "";
      continue;
    }

    if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      const inner = rawVal.slice(1, -1).trim();
      if (!inner) {
        result[key] = [];
      } else {
        result[key] = splitInlineArray(inner).map((s) =>
          String(parseScalar(s.trim()))
        );
      }
      continue;
    }

    result[key] = parseScalar(rawVal);
  }

  return result;
}

function stripInlineComment(val: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < val.length; i++) {
    const ch = val[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (
      ch === "#" &&
      !inSingle &&
      !inDouble &&
      (i === 0 || /\s/.test(val[i - 1]))
    ) {
      return val.slice(0, i).trim();
    }
  }
  return val;
}

function splitInlineArray(inner: string): string[] {
  const items: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
    } else if (ch === "," && !inSingle && !inDouble) {
      items.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim() !== "") items.push(cur);
  return items;
}

function parseScalar(raw: string): string | number | boolean {
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    const quote = raw[0];
    const inner = raw.slice(1, -1);
    return quote === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner.replace(/''/g, "'");
  }
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

function formatScalar(val: unknown): string {
  if (typeof val === "boolean" || typeof val === "number") {
    return String(val);
  }
  const s = String(val ?? "");
  if (s === "") return '""';
  // Quote if contains YAML-special characters, leading/trailing spaces, or looks like bool/num
  if (
    /^[\s]|[\s]$/.test(s) ||
    /[:#\[\]{},&*!?|>'"%@`]|^\s*-/.test(s) ||
    s === "true" ||
    s === "false" ||
    s === "null" ||
    /^-?\d+(\.\d+)?$/.test(s)
  ) {
    return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return s;
}

function formatFrontmatterEntry(key: string, val: unknown): string {
  if (Array.isArray(val)) {
    if (val.length === 0) {
      return `${key}: []`;
    }
    const rendered = val.map((item) => formatScalar(item)).join(", ");
    return `${key}: [${rendered}]`;
  }
  return `${key}: ${formatScalar(val)}`;
}

export function serializeFrontmatter(data: AgentDocFrontmatter): string {
  const lines: string[] = ["---"];
  for (const [key, val] of Object.entries(data)) {
    if (val === undefined) continue;
    lines.push(formatFrontmatterEntry(key, val));
  }
  lines.push("---");
  return lines.join("\n");
}

/**
 * Surgically patches ONLY the top-level YAML keys specified in `patch`,
 * preserving all untouched user properties (including Unicode/Chinese keys,
 * nested YAML objects, block lists, comments, and original key order) verbatim.
 */
function patchRawYamlPreservingCustomEntries(
  rawYaml: string,
  patch: Partial<AgentDocFrontmatter>
): string {
  const patchEntries = Object.entries(patch);
  if (patchEntries.length === 0) return rawYaml;

  const patchMap = new Map<string, unknown>(patchEntries);
  const handledKeys = new Set<string>();
  const lines = rawYaml.split(/\r?\n/);
  const out: string[] = [];

  // Identify top-level YAML key headers (column 0, non-comment, non-list-item)
  const isTopLevelKey = (line: string): string | null => {
    if (!line || /^\s/.test(line) || line.startsWith("#") || line.startsWith("-")) {
      return null;
    }
    const m = /^([^:\s][^:]*?)\s*:/.exec(line);
    return m ? m[1].trim() : null;
  };

  let i = 0;
  while (i < lines.length) {
    const key = isTopLevelKey(lines[i]);
    if (key && patchMap.has(key)) {
      // Advance past any indented continuation lines (block lists / nested maps / multiline scalars)
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j];
        if (nextLine.trim() === "") {
          // Only consume blank lines if followed by an indented continuation of this same key
          let k = j + 1;
          while (k < lines.length && lines[k].trim() === "") k++;
          if (k < lines.length && /^\s+/.test(lines[k])) {
            j = k;
            continue;
          }
          break;
        }
        if (/^\s+/.test(nextLine)) {
          j++;
        } else {
          break;
        }
      }

      if (!handledKeys.has(key)) {
        const val = patchMap.get(key);
        if (val !== undefined) {
          out.push(formatFrontmatterEntry(key, val));
        }
        handledKeys.add(key);
      }
      i = j;
      continue;
    }

    out.push(lines[i]);
    i++;
  }

  for (const [k, v] of patchMap.entries()) {
    if (handledKeys.has(k) || v === undefined) continue;
    out.push(formatFrontmatterEntry(k, v));
  }

  return out.join("\n");
}

/**
 * Updates or inserts YAML frontmatter fields while preserving existing custom YAML
 * (Unicode keys, nested maps, comments, formatting) and document body verbatim.
 */
export function updateFrontmatter(
  markdown: string,
  patch: Partial<AgentDocFrontmatter>
): string {
  const split = splitFrontmatter(markdown);
  const cleanBody = split.body.replace(/^\r?\n/, "");
  if (split.hasFrontmatter) {
    const nextYaml = patchRawYamlPreservingCustomEntries(split.rawYaml, patch);
    return `---\n${nextYaml}\n---\n\n${cleanBody}`;
  }
  const merged: AgentDocFrontmatter = {};
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) merged[k] = v;
  }
  const yamlBlock = serializeFrontmatter(merged);
  return `${yamlBlock}\n\n${cleanBody}`;
}
