// Zero-dependency HTML -> Markdown converter, tuned for "give an AI agent
// clean readable text" rather than perfect fidelity. Deterministic, no DOM.

const ENTITIES: Record<string, string> = {
  lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  mdash: "—", ndash: "–", hellip: "…",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
  copy: "©", reg: "®", trade: "™", middot: "·",
  bull: "•", times: "×", laquo: "«", raquo: "»",
};

function safeChar(code: number): string {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
  try { return String.fromCodePoint(code); } catch { return ""; }
}

export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeChar(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/&amp;/g, "&");
}

// Elements whose entire subtree is noise for text extraction.
const STRIP_TAGS = ["script", "style", "noscript", "svg", "template", "iframe", "canvas", "form", "select", "button", "dialog"];
// Page chrome removed after picking the content root.
const CHROME_TAGS = ["nav", "footer", "aside", "header"];

function stripElement(src: string, tag: string): string {
  // Non-greedy, handles the common (non-nested) case; nested same-tag chrome
  // just loses a bit of extra text, which is acceptable for extraction.
  return src.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "gi"), " ");
}

function attr(tagToken: string, name: string): string {
  const m =
    tagToken.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "i")) ||
    tagToken.match(new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`, "i")) ||
    tagToken.match(new RegExp(`\\b${name}\\s*=\\s*([^\\s"'>]+)`, "i"));
  return m ? decodeEntities(m[1]) : "";
}

function resolveUrl(href: string, base: string): string {
  if (!href || href.startsWith("#") || /^(javascript|data|mailto|tel):/i.test(href)) return "";
  try { return new URL(href, base).toString(); } catch { return ""; }
}

export interface Extracted { title: string; markdown: string; }

export function htmlToMarkdown(html: string, baseUrl: string): Extracted {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

  let src = html.replace(/<!--[\s\S]*?-->/g, " ");
  for (const t of STRIP_TAGS) src = stripElement(src, t);

  // Prefer the semantic content root when present.
  for (const t of ["main", "article", "body"]) {
    const m = src.match(new RegExp(`<${t}\\b[^>]*>([\\s\\S]*)<\\/${t}\\s*>`, "i"));
    if (m) { src = m[1]; break; }
  }
  for (const t of CHROME_TAGS) src = stripElement(src, t);

  let out = "";
  let pre = false;
  let skip = 0; // depth inside stripped-but-unmatched elements (unclosed script etc.)
  const linkHrefs: string[] = [];
  const lists: { ordered: boolean; index: number }[] = [];

  const endsWith = (s: string) => out.endsWith(s);
  const lineBreak = () => { if (out && !endsWith("\n")) out += "\n"; };
  const blockBreak = () => {
    if (!out) return;
    if (!endsWith("\n\n")) out = out.replace(/\n?$/, "\n\n");
  };

  const tokens = src.split(/(<[^>]*>)/);
  for (const tok of tokens) {
    if (!tok) continue;

    if (tok[0] === "<") {
      const isClose = tok[1] === "/";
      const nameMatch = tok.match(/^<\/?\s*([a-zA-Z][a-zA-Z0-9-]*)/);
      if (!nameMatch) continue;
      const name = nameMatch[1].toLowerCase();

      if (STRIP_TAGS.includes(name)) { // leftovers the regex pass missed
        skip += isClose ? -1 : 1;
        if (skip < 0) skip = 0;
        continue;
      }
      if (skip > 0) continue;

      if (!isClose) {
        switch (name) {
          case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
            blockBreak(); out += "#".repeat(Number(name[1])) + " "; break;
          case "p": case "section": case "article": case "figure": case "figcaption":
          case "table": case "dl": case "details": case "summary":
            blockBreak(); break;
          case "div": lineBreak(); break;
          case "br": out += "\n"; break;
          case "hr": blockBreak(); out += "---"; blockBreak(); break;
          case "ul": lists.push({ ordered: false, index: 0 }); lineBreak(); break;
          case "ol": lists.push({ ordered: true, index: 0 }); lineBreak(); break;
          case "li": {
            lineBreak();
            const depth = Math.max(0, lists.length - 1);
            const top = lists[lists.length - 1];
            const marker = top?.ordered ? `${++top.index}. ` : "- ";
            out += "  ".repeat(depth) + marker;
            break;
          }
          case "blockquote": blockBreak(); out += "> "; break;
          case "pre": blockBreak(); out += "```\n"; pre = true; break;
          case "code": if (!pre) out += "`"; break;
          case "strong": case "b": out += "**"; break;
          case "em": case "i": out += "*"; break;
          case "a": {
            const href = resolveUrl(attr(tok, "href"), baseUrl);
            linkHrefs.push(href);
            if (href) out += "[";
            break;
          }
          case "img": {
            const alt = attr(tok, "alt").replace(/\s+/g, " ").trim();
            const s = resolveUrl(attr(tok, "src"), baseUrl);
            if (s) out += `![${alt}](${s})`;
            else if (alt) out += alt;
            break;
          }
          case "tr": lineBreak(); break;
        }
      } else {
        switch (name) {
          case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
          case "p": case "blockquote": case "section": case "article":
          case "figure": case "figcaption": case "table": case "dl":
          case "details": case "summary":
            blockBreak(); break;
          case "div": lineBreak(); break;
          case "ul": case "ol": lists.pop(); lineBreak(); break;
          case "li": lineBreak(); break;
          case "pre": lineBreak(); out += "```"; blockBreak(); pre = false; break;
          case "code": if (!pre) out += "`"; break;
          case "strong": case "b": out += "**"; break;
          case "em": case "i": out += "*"; break;
          case "a": {
            const href = linkHrefs.pop() ?? "";
            if (href) out += `](${href})`;
            break;
          }
          case "th": case "td": out += " | "; break;
          case "tr": lineBreak(); break;
        }
      }
      continue;
    }

    if (skip > 0) continue;
    const text = decodeEntities(tok);
    if (pre) { out += text; continue; }
    const collapsed = text.replace(/\s+/g, " ");
    if (collapsed === " " && (!out || /\s$/.test(out))) continue;
    if (collapsed.trim() === "" && collapsed === "") continue;
    // Avoid leading spaces right after a block break.
    out += /\n$/.test(out) ? collapsed.replace(/^ /, "") : collapsed;
  }

  const markdown = out
    .replace(/\*\*\*\*/g, "")            // empty bold
    .replace(/(^|\n)`(\n|$)/g, "$1$2")   // stray empty inline code
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, markdown };
}
