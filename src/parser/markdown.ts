import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type FrontmatterValue = string | string[];
export type Frontmatter = Record<string, FrontmatterValue>;

export interface Heading {
  level: number;
  text: string;
  line: number;
  slug: string;
}

export interface NumberedListItem {
  ordinal: number;
  text: string;
  line: number;
  indent: number;
  raw: string;
}

export interface ScannedDocument {
  path: string;
  sha256: string;
  content: string;
  frontmatter: Frontmatter;
  headings: Heading[];
  numberedItems: NumberedListItem[];
  title: string;
}

export interface UpstreamPrinciple extends ScannedDocument {
  id: string;
}

export interface UpstreamPlaybook extends ScannedDocument {
  id: string;
  procedureCount: number;
}

export interface UpstreamRootDoc extends ScannedDocument {
  id: string;
}

export interface UpstreamInventory {
  root: string;
  upstreamCommit: string;
  scannedAt: string;
  principles: UpstreamPrinciple[];
  playbooks: UpstreamPlaybook[];
  rootDocs: UpstreamRootDoc[];
}

export interface ParsedMarkdownParts {
  frontmatter: Frontmatter;
  body: string;
  bodyStartLine: number;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).replace(/\\(["'])/g, "$1");
    }
  }
  return trimmed;
}

function parseInlineList(value: string): string[] {
  const inner = value.slice(1, -1).trim();
  if (inner === "") {
    return [];
  }
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const char of inner) {
    if (quote !== null) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ",") {
      items.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  items.push(current.trim());
  return items.filter((item) => item.length > 0);
}

export function parseFrontmatter(content: string): ParsedMarkdownParts {
  const lines = content.split(/\r?\n/);
  const firstLine = (lines[0] ?? "").replace(/^\uFEFF/, "").trim();
  if (firstLine !== "---") {
    return {
      frontmatter: {},
      body: content.replace(/^\uFEFF/, ""),
      bodyStartLine: 1,
    };
  }

  let closingIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    const line = (lines[index] ?? "").trim();
    if (line === "---" || line === "...") {
      closingIndex = index;
      break;
    }
  }
  if (closingIndex < 0) {
    return {
      frontmatter: {},
      body: content.replace(/^\uFEFF/, ""),
      bodyStartLine: 1,
    };
  }

  const frontmatter: Frontmatter = {};
  let activeListKey: string | null = null;

  for (const rawLine of lines.slice(1, closingIndex)) {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim() === "") {
      activeListKey = null;
      continue;
    }
    const listItem = /^\s*-\s+(.*)$/.exec(line);
    if (listItem !== null && activeListKey !== null) {
      const item = unquote(listItem[1] ?? "");
      const existing = frontmatter[activeListKey];
      if (Array.isArray(existing)) {
        existing.push(item);
      } else if (typeof existing === "string" && existing !== "") {
        frontmatter[activeListKey] = [existing, item];
      } else {
        frontmatter[activeListKey] = [item];
      }
      continue;
    }
    const keyValue = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (keyValue === null) {
      continue;
    }
    const key = keyValue[1] ?? "";
    const rawValue = (keyValue[2] ?? "").trim();
    if (rawValue === "") {
      frontmatter[key] = "";
      activeListKey = key;
      continue;
    }
    activeListKey = null;
    if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
      frontmatter[key] = parseInlineList(rawValue);
    } else {
      frontmatter[key] = unquote(rawValue);
    }
  }

  return {
    frontmatter,
    body: lines.slice(closingIndex + 1).join("\n"),
    bodyStartLine: closingIndex + 2,
  };
}

interface FenceState {
  char: string;
  length: number;
}

function advanceFence(line: string, fence: FenceState | null): {
  skipped: boolean;
  next: FenceState | null;
} {
  if (fence === null) {
    const opening = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (opening !== null) {
      const marker = opening[1] ?? "";
      return {
        skipped: true,
        next: { char: marker[0] ?? "`", length: marker.length },
      };
    }
    return { skipped: false, next: null };
  }
  const closing = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
  if (closing !== null) {
    const marker = closing[1] ?? "";
    if ((marker[0] ?? "") === fence.char && marker.length >= fence.length) {
      return { skipped: true, next: null };
    }
  }
  return { skipped: true, next: fence };
}

export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

export function extractHeadings(body: string, lineOffset = 1): Heading[] {
  const headings: Heading[] = [];
  let fence: FenceState | null = null;
  const lines = body.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const advanced = advanceFence(line, fence);
    fence = advanced.next;
    if (advanced.skipped) {
      continue;
    }
    const match = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    if (match === null) {
      continue;
    }
    const level = (match[1] ?? "").length;
    const text = (match[2] ?? "").trim();
    headings.push({
      level,
      text,
      line: index + lineOffset,
      slug: slugifyHeading(text),
    });
  }
  return headings;
}

export function extractNumberedItems(body: string, lineOffset = 1): NumberedListItem[] {
  const items: NumberedListItem[] = [];
  let fence: FenceState | null = null;
  const lines = body.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const advanced = advanceFence(line, fence);
    fence = advanced.next;
    if (advanced.skipped) {
      continue;
    }
    const match = /^(\s*)(\d+)[.)][ \t]+(.*)$/.exec(line);
    if (match === null) {
      continue;
    }
    const indentRaw = match[1] ?? "";
    const indent = indentRaw.replace(/\t/g, "    ").length;
    items.push({
      ordinal: Number.parseInt(match[2] ?? "0", 10),
      text: (match[3] ?? "").trim(),
      line: index + lineOffset,
      indent,
      raw: line,
    });
  }
  return items;
}

function frontmatterString(frontmatter: Frontmatter, key: string): string | undefined {
  const value = frontmatter[key];
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  if (Array.isArray(value)) {
    const first = value[0]?.trim();
    return first === undefined || first === "" ? undefined : first;
  }
  return undefined;
}

export function deriveDocumentTitle(
  pathName: string,
  headings: Heading[],
  frontmatter: Frontmatter,
): string {
  const firstHeading = headings[0]?.text.trim();
  if (firstHeading !== undefined && firstHeading !== "") {
    return firstHeading;
  }
  const frontmatterTitle =
    frontmatterString(frontmatter, "title") ??
    frontmatterString(frontmatter, "name");
  if (frontmatterTitle !== undefined) {
    return frontmatterTitle;
  }
  return path.posix.basename(pathName).replace(/\.md$/i, "");
}

export function parseMarkdownDocument(relativePath: string, content: string): ScannedDocument {
  const normalizedPath = relativePath.replace(/\\/g, "/");
  const { frontmatter, body, bodyStartLine } = parseFrontmatter(content);
  const headings = extractHeadings(body, bodyStartLine);
  const numberedItems = extractNumberedItems(body, bodyStartLine);
  return {
    path: normalizedPath,
    sha256: sha256Hex(content),
    content,
    frontmatter,
    headings,
    numberedItems,
    title: deriveDocumentTitle(normalizedPath, headings, frontmatter),
  };
}

function hasSegment(segments: string[], predicate: (segment: string) => boolean): boolean {
  return segments.some(predicate);
}

function classificationIdForPrinciple(
  document: ScannedDocument,
  segments: string[],
  stem: string,
): string {
  const principleSegment = segments.find((segment) => /^principle-[a-z0-9-]+$/i.test(segment));
  if (principleSegment !== undefined) {
    return principleSegment;
  }
  if (/^principle-[a-z0-9-]+$/i.test(stem)) {
    return stem;
  }
  const frontmatterName =
    frontmatterString(document.frontmatter, "name") ??
    frontmatterString(document.frontmatter, "id");
  if (frontmatterName !== undefined && /^principle-/i.test(frontmatterName)) {
    return frontmatterName;
  }
  if (frontmatterName !== undefined) {
    return frontmatterName;
  }
  return stem;
}

function classificationIdForPlaybook(
  document: ScannedDocument,
  segments: string[],
  stem: string,
): string {
  const frontmatterId = frontmatterString(document.frontmatter, "id");
  if (frontmatterId !== undefined) {
    return frontmatterId;
  }
  const lowerStem = stem.toLowerCase();
  if ((lowerStem === "skill" || lowerStem === "readme" || lowerStem === "index") && segments.length >= 2) {
    return segments[segments.length - 2] ?? stem;
  }
  return stem;
}

function classifyDocument(
  document: ScannedDocument,
  relativePath: string,
): { kind: "principle" } | { kind: "playbook" } | { kind: "rootDoc" } {
  const segments = relativePath.split("/").filter((segment) => segment.length > 0);
  const fileName = segments[segments.length - 1] ?? relativePath;
  const stem = fileName.replace(/\.md$/i, "");
  const directorySegments = segments.slice(0, -1);
  const frontmatterKind =
    frontmatterString(document.frontmatter, "kind")?.toLowerCase() ??
    frontmatterString(document.frontmatter, "type")?.toLowerCase();

  const principleById =
    hasSegment(segments, (segment) => /^principle-[a-z0-9-]+$/i.test(segment)) ||
    /^principle-/i.test(stem) ||
    frontmatterKind === "principle" ||
    (frontmatterString(document.frontmatter, "name")?.toLowerCase().startsWith("principle-") ?? false) ||
    hasSegment(directorySegments, (segment) => segment.toLowerCase() === "principles");
  if (principleById) {
    return { kind: "principle" };
  }

  const playbookByPath =
    hasSegment(directorySegments, (segment) => {
      const lower = segment.toLowerCase();
      return lower === "playbooks" || lower === "playbook";
    }) ||
    /^playbook-/i.test(stem) ||
    frontmatterKind === "playbook";
  if (playbookByPath) {
    return { kind: "playbook" };
  }

  return { kind: "rootDoc" };
}

const SKIPPED_DIRECTORIES = new Set([".git", "node_modules", ".pstack-state"]);

function listMarkdownFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (absoluteDir: string, relativeDir: string): void => {
    const entries = readdirSync(absoluteDir, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) {
          continue;
        }
        const nextRelative = relativeDir === "" ? entry.name : `${relativeDir}/${entry.name}`;
        visit(path.join(absoluteDir, entry.name), nextRelative);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (!entry.name.toLowerCase().endsWith(".md")) {
        continue;
      }
      files.push(relativeDir === "" ? entry.name : `${relativeDir}/${entry.name}`);
    }
  };
  visit(root, "");
  return files;
}

function readUpstreamCommit(root: string): string {
  const result = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status === 0) {
    return (result.stdout ?? "").trim();
  }
  return "unknown";
}

export function scanUpstream(root: string): UpstreamInventory {
  const resolvedRoot = path.resolve(root);
  const relativeFiles = listMarkdownFiles(resolvedRoot);
  const principles: UpstreamPrinciple[] = [];
  const playbooks: UpstreamPlaybook[] = [];
  const rootDocs: UpstreamRootDoc[] = [];

  for (const relativePath of relativeFiles) {
    const absolutePath = path.join(resolvedRoot, ...relativePath.split("/"));
    const content = readFileSync(absolutePath, "utf8");
    const document = parseMarkdownDocument(relativePath, content);
    const classification = classifyDocument(document, relativePath);
    const segments = relativePath.split("/");
    const fileName = segments[segments.length - 1] ?? relativePath;
    const stem = fileName.replace(/\.md$/i, "");

    if (classification.kind === "principle") {
      principles.push({
        ...document,
        id: classificationIdForPrinciple(document, segments, stem),
      });
      continue;
    }
    if (classification.kind === "playbook") {
      playbooks.push({
        ...document,
        id: classificationIdForPlaybook(document, segments, stem),
        procedureCount: document.numberedItems.filter((item) => item.indent === 0).length,
      });
      continue;
    }
    rootDocs.push({
      ...document,
      id: stem,
    });
  }

  const byId = (left: { id: string; path: string }, right: { id: string; path: string }): number => {
    if (left.id !== right.id) {
      return left.id < right.id ? -1 : 1;
    }
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  };

  principles.sort(byId);
  playbooks.sort(byId);
  rootDocs.sort(byId);

  return {
    root: resolvedRoot,
    upstreamCommit: readUpstreamCommit(resolvedRoot),
    scannedAt: new Date().toISOString(),
    principles,
    playbooks,
    rootDocs,
  };
}
