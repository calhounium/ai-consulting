// Quick sanity checks for the HTML -> Markdown converter.
// Run: npm test  (uses node --experimental-strip-types, no deps)
import { htmlToMarkdown } from "../src/markdown.ts";

let failures = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) console.log(`ok   ${name}`);
  else { failures++; console.error(`FAIL ${name}${detail ? `\n     ${detail}` : ""}`); }
}

const html = `<!doctype html>
<html><head><title>Test &amp; Page</title><style>body{color:red}</style>
<script>alert("no")</script></head>
<body>
<nav><a href="/home">Home</a></nav>
<main>
  <h1>Hello <em>World</em></h1>
  <p>First paragraph with a <a href="/rel/path">relative link</a> and <strong>bold</strong> text.</p>
  <ul><li>one</li><li>two <code>inline()</code></li></ul>
  <ol><li>alpha</li><li>beta</li></ol>
  <pre><code>const x = 1;
console.log(x);</code></pre>
  <blockquote>Quoted &mdash; wisdom</blockquote>
  <img src="https://cdn.example.com/pic.png" alt="A picture">
</main>
<footer>copyright</footer>
</body></html>`;

const { title, markdown } = htmlToMarkdown(html, "https://example.com/page");
console.log("---- output ----\n" + markdown + "\n----------------");

check("title decoded", title === "Test & Page", title);
check("h1 with em", markdown.includes("# Hello *World*"));
check("relative link resolved", markdown.includes("[relative link](https://example.com/rel/path)"));
check("bold", markdown.includes("**bold**"));
check("ul items", markdown.includes("- one") && markdown.includes("- two `inline()`"));
check("ol numbering", markdown.includes("1. alpha") && markdown.includes("2. beta"));
check("code fence", /```\nconst x = 1;\nconsole\.log\(x\);\n```/.test(markdown));
check("blockquote", markdown.includes("> Quoted — wisdom"));
check("image", markdown.includes("![A picture](https://cdn.example.com/pic.png)"));
check("nav stripped", !markdown.includes("Home"));
check("footer stripped", !markdown.includes("copyright"));
check("script stripped", !markdown.includes("alert"));
check("style stripped", !markdown.includes("color:red"));

// No <main>: falls back to body; unclosed tags don't crash.
const messy = htmlToMarkdown(`<body><p>Plain <b>text<p>Second`, "https://x.test/");
check("messy html survives", messy.markdown.includes("Plain **text") && messy.markdown.includes("Second"));

process.exit(failures ? 1 : 0);
