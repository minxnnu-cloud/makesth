/**
 * makesth — Zero-dependency Cloudflare Workers Remote MCP Server (Streamable HTTP)
 *
 * Endpoint: POST /mcp
 * Health:   GET  /
 *
 * Required Cloudflare Secrets / Variables:
 *   - DISCORD_BOT_TOKEN (Secret)
 *   - DISCORD_GUILD_ID  (Text)
 * Optional:
 *   - MAKESTH_BOT_LABEL (Text, default: "makesth · AI Research & Summary")
 *   - MAKESTH_API_KEY   (Secret, optional Bearer token or ?key= guard)
 *   - MAKESTH_ADMIN_KEY (separate Secret, Bearer only, required for workspace tools)
 */

import { workspaceTools, runWorkspace } from "./workspace.mjs";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const CHANNEL_TYPE_CATEGORY = 4;
const CHANNEL_TYPE_PUBLIC_THREAD = 11;
const READABLE_CHANNEL_TYPES = new Set([0, 5, 15]);
const FLAG_SUPPRESS_EMBEDS = 1 << 2;
const MAX_MESSAGE_CONTENT = 1950;
const MAX_DISCORD_FILE_BYTES = 9_961_472; // 9.5 MiB safety cap under Discord's 10 MB free-server limit
const MAX_ATTACHMENTS_PER_MSG = 10;

const THEME_COLORS = {
  summary: 0x5865f2,
  research: 0x1abc9c,
  decision: 0xf1c40f,
  alert: 0xe74c3c,
};

const THEME_BADGES = {
  summary: "📝 요약",
  research: "🔎 리서치 & 데이터",
  decision: "📌 결론 & 결정",
  alert: "⚠️ 이슈 & 주의",
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version",
};

// ---------------- Fuzzy Matcher ----------------

function normalizeName(name) {
  return String(name || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function matchScore(query, target) {
  const qNorm = normalizeName(query);
  const tNorm = normalizeName(target);
  if (!qNorm || !tNorm) return 0;

  const qCompact = qNorm.replace(/\s+/g, "");
  const tCompact = tNorm.replace(/\s+/g, "");

  if (qCompact === tCompact) return 1.0;
  if (tCompact.includes(qCompact)) {
    return 0.8 + 0.19 * (qCompact.length / Math.max(tCompact.length, 1));
  }
  if (qCompact.includes(tCompact)) {
    return 0.7 + 0.15 * (tCompact.length / Math.max(qCompact.length, 1));
  }

  const qTokens = new Set(qNorm.split(" "));
  const tTokens = new Set(tNorm.split(" "));
  let hit = 0;
  for (const qt of qTokens) {
    for (const tt of tTokens) {
      if (tt.includes(qt) || qt.includes(tt)) {
        hit++;
        break;
      }
    }
  }
  const coverage = hit / qTokens.size;
  let inter = 0;
  for (const qt of qTokens) if (tTokens.has(qt)) inter++;
  const union = new Set([...qTokens, ...tTokens]).size;
  return Number((0.65 * coverage + 0.15 * (inter / Math.max(union, 1))).toFixed(4));
}

function resolveNamedItem(query, items, minScore = 0.5, margin = 0.05) {
  const scored = [];
  for (const item of items) {
    const score = matchScore(query, item.name || "");
    if (score >= minScore) scored.push({ score, item });
  }
  if (!scored.length) {
    return {
      status: "not_found",
      matched: null,
      candidates: items.slice(0, 10),
      message: `'${query}'와(과) 일치하는 대상을 찾지 못했습니다.`,
    };
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  if (scored.length > 1 && top.score - scored[1].score < margin && top.score < 0.99) {
    return {
      status: "ambiguous",
      matched: null,
      candidates: scored.filter((s) => top.score - s.score < margin).slice(0, 5).map((s) => s.item),
      message: `'${query}'에 해당하는 후보가 여러 개입니다. 정확한 이름을 지정해 주세요.`,
    };
  }
  return {
    status: "matched",
    matched: top.item,
    candidates: scored.slice(0, 5).map((s) => s.item),
    message: `'${top.item.name}'로 매칭되었습니다.`,
  };
}

// ---------------- Formatting ----------------

function truncate(text, limit) {
  const s = String(text || "").trim();
  return s.length <= limit ? s : s.slice(0, Math.max(limit - 1, 1)).trimEnd() + "…";
}

function formatThreadName(title) {
  const cleaned = String(title || "").trim();
  if (cleaned.length >= 8 && /^\d{2,4}\s/.test(cleaned)) {
    return truncate(cleaned, 100);
  }
  const now = new Date(Date.now() + 9 * 3600 * 1000); // KST
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const wrapped = cleaned.startsWith("<") && cleaned.endsWith(">") ? cleaned : `<${cleaned}>`;
  return truncate(`${yyyy} ${mm} ${dd} ${wrapped}`, 100);
}

function splitMarkdownChunks(text, limit = MAX_MESSAGE_CONTENT) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return [];
  if (trimmed.length <= limit) return [trimmed];

  const blocks = trimmed.split("\n\n");
  const chunks = [];
  let current = "";

  for (const rawBlock of blocks) {
    const block = rawBlock.trim();
    if (!block) continue;
    const candidate = current ? `${current}\n\n${block}` : block;
    if (candidate.length <= limit) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = "";
    }
    if (block.length <= limit) {
      current = block;
    } else {
      for (const line of block.split("\n")) {
        if (line.length > limit) {
          for (let i = 0; i < line.length; i += limit) {
            if (current) {
              chunks.push(current);
              current = "";
            }
            chunks.push(line.slice(i, i + limit));
          }
          continue;
        }
        const lineCand = current ? `${current}\n${line}` : line;
        if (lineCand.length <= limit) {
          current = lineCand;
        } else {
          if (current) chunks.push(current);
          current = line;
        }
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

const PLACEHOLDER_AUTHORS = new Set([
  "",
  "username",
  "user",
  "unknown",
  "anonymous",
  "none",
  "null",
  "닉네임",
  "이름",
  "본인이름",
  "본인닉네임",
  "사용자",
]);

function isPlaceholderAuthor(val) {
  const norm = String(val || "").trim().toLowerCase();
  return !norm || PLACEHOLDER_AUTHORS.has(norm);
}

function formatPromptBlock(userPrompt) {
  const raw = String(userPrompt || "").trim();
  if (!raw) return null;
  const quoted = raw
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return "`<prompt>`\n" + quoted;
}

// ---------------- Discord-Safe LaTeX Math Sanitizer ----------------

const LATEX_SYMBOLS = [
  [/\\alpha\b/g, "α"], [/\\beta\b/g, "β"], [/\\gamma\b/g, "γ"], [/\\Gamma\b/g, "Γ"],
  [/\\delta\b/g, "δ"], [/\\Delta\b/g, "Δ"], [/\\varepsilon\b|\\epsilon\b/g, "ε"],
  [/\\zeta\b/g, "ζ"], [/\\eta\b/g, "η"], [/\\theta\b|\\vartheta\b/g, "θ"], [/\\Theta\b/g, "Θ"],
  [/\\iota\b/g, "ι"], [/\\kappa\b/g, "κ"], [/\\lambda\b/g, "λ"], [/\\Lambda\b/g, "Λ"],
  [/\\mu\b/g, "μ"], [/\\nu\b/g, "ν"], [/\\xi\b/g, "ξ"], [/\\Xi\b/g, "Ξ"],
  [/\\pi\b/g, "π"], [/\\Pi\b/g, "Π"], [/\\rho\b|\\varrho\b/g, "ρ"],
  [/\\sigma\b|\\varsigma\b/g, "σ"], [/\\Sigma\b/g, "Σ"], [/\\tau\b/g, "τ"],
  [/\\phi\b|\\varphi\b/g, "φ"], [/\\Phi\b/g, "Φ"], [/\\chi\b/g, "χ"],
  [/\\psi\b/g, "ψ"], [/\\Psi\b/g, "Ψ"], [/\\omega\b/g, "ω"], [/\\Omega\b/g, "Ω"],
  [/\\times\b/g, "×"], [/\\cdot\b/g, "·"], [/\\pm\b/g, "±"], [/\\mp\b/g, "∓"],
  [/\\div\b/g, "÷"], [/\\leq\b|\\le\b/g, "≤"], [/\\geq\b|\\ge\b/g, "≥"],
  [/\\neq\b|\\ne\b/g, "≠"], [/\\approx\b/g, "≈"], [/\\equiv\b/g, "≡"],
  [/\\sim\b/g, "~"], [/\\propto\b/g, "∝"], [/\\infty\b/g, "∞"],
  [/\\partial\b/g, "∂"], [/\\nabla\b/g, "∇"], [/\\sum\b/g, "∑"], [/\\prod\b/g, "∏"],
  [/\\int\b/g, "∫"], [/\\in\b/g, "∈"], [/\\notin\b/g, "∉"],
  [/\\subseteq\b/g, "⊆"], [/\\subset\b/g, "⊂"], [/\\supseteq\b/g, "⊇"], [/\\supset\b/g, "⊃"],
  [/\\cup\b/g, "∪"], [/\\cap\b/g, "∩"], [/\\emptyset\b|\\varnothing\b/g, "∅"],
  [/\\forall\b/g, "∀"], [/\\exists\b/g, "∃"], [/\\neg\b|\\lnot\b/g, "¬"],
  [/\\land\b/g, "∧"], [/\\lor\b/g, "∨"], [/\\Rightarrow\b|\\implies\b/g, "⇒"],
  [/\\Leftarrow\b/g, "⇐"], [/\\Leftrightarrow\b|\\iff\b/g, "⇔"],
  [/\\rightarrow\b|\\to\b/g, "→"], [/\\leftarrow\b/g, "←"], [/\\leftrightarrow\b/g, "↔"],
  [/\\dots\b|\\ldots\b|\\cdots\b/g, "…"], [/\\ast\b/g, "∗"],
  [/\\mathbb\{E\}/g, "𝔼"], [/\\mathbb\{R\}/g, "ℝ"], [/\\mathbb\{N\}/g, "ℕ"],
  [/\\mathbb\{Z\}/g, "ℤ"], [/\\mathbb\{P\}/g, "ℙ"],
];

const UNICODE_SUB = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄",
  "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "=": "₌", "(": "₍", ")": "₎",
  a: "ₐ", e: "ₑ", h: "ₕ", i: "ᵢ", j: "ⱼ", k: "ₖ", l: "ₗ",
  m: "ₘ", n: "ₙ", o: "ₒ", p: "ₚ", r: "ᵣ", s: "ₛ", t: "ₜ", u: "ᵤ", v: "ᵥ", x: "ₓ",
};

const UNICODE_SUP = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴",
  "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾",
  i: "ⁱ", n: "ⁿ", "*": "∗",
};

function toUnicodeScript(str, table) {
  let out = "";
  for (const ch of str) {
    if (!table[ch]) return null;
    out += table[ch];
  }
  return out;
}

function convertLatexExpr(expr, isDisplay = false) {
  let s = String(expr || "").trim();
  if (!s) return "";

  // Strip sizing & spacing commands
  s = s
    .replace(/\\(?:left|right|big|Big|bigg|Bigg)\b/g, "")
    .replace(/\\(?:qquad|quad)\b/g, " ")
    .replace(/\\[,;:! ]/g, " ");

  // Unwrap \text{...}, \mathrm{...}, \mathbf{...}, \mathcal{...}, \operatorname{...}
  for (let i = 0; i < 4; i++) {
    const next = s.replace(/\\(?:text|mathrm|mathbf|mathit|mathsf|mathcal|operatorname)\{([^{}]*)\}/g, "$1");
    if (next === s) break;
    s = next;
  }

  // Convert \frac{a}{b} (supports simple nested fractions)
  for (let i = 0; i < 4; i++) {
    const next = s.replace(/\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}/g, (_, num, den) => {
      const n = num.trim();
      const d = den.trim();
      const simpleN = /^[A-Za-z0-9α-ωΑ-Ω]+$/.test(n);
      const simpleD = /^[A-Za-z0-9α-ωΑ-Ω]+$/.test(d);
      return simpleN && simpleD ? `(${n}/${d})` : `(${n})/(${d})`;
    });
    if (next === s) break;
    s = next;
  }

  // Convert \sqrt{x}
  s = s.replace(/\\sqrt\{([^{}]+)\}/g, "√($1)");

  // Replace Greek letters & math operators
  for (const [re, rep] of LATEX_SYMBOLS) {
    s = s.replace(re, rep);
  }

  // Convert _{...} and _x subscripts
  s = s.replace(/_\{([^{}]+)\}/g, (_, inner) => {
    const clean = inner.trim();
    const uni = toUnicodeScript(clean, UNICODE_SUB);
    if (uni) return uni;
    return isDisplay ? `_${clean}` : `\\_${clean}`;
  });
  s = s.replace(/_([A-Za-z0-9])/g, (_, ch) => {
    if (UNICODE_SUB[ch]) return UNICODE_SUB[ch];
    return isDisplay ? `_${ch}` : `\\_${ch}`;
  });

  // Convert ^{...} and ^x superscripts
  s = s.replace(/\^\{([^{}]+)\}/g, (_, inner) => {
    const clean = inner.trim();
    const uni = toUnicodeScript(clean, UNICODE_SUP);
    if (uni) return uni;
    return `^(${clean})`;
  });
  s = s.replace(/\^([A-Za-z0-9*])/g, (_, ch) => {
    if (UNICODE_SUP[ch]) return UNICODE_SUP[ch];
    return `^${ch}`;
  });

  // Clean remaining braces & stray whitespace
  s = s.replace(/[{}]/g, "").replace(/\s{2,}/g, " ").trim();

  // Prevent Discord Markdown italics/bold on remaining * or _ in inline text
  if (!isDisplay) {
    s = s.replace(/\*/g, "∗");
  }
  return s;
}

function sanitizeDiscordMath(text) {
  const raw = String(text ?? "");
  if (!raw || (!raw.includes("$") && !raw.includes("\\(") && !raw.includes("\\["))) {
    return raw;
  }

  // Protect fenced code blocks and inline code spans
  const saved = [];
  let work = raw.replace(/```[\s\S]*?```|`[^`\n]+`/g, (m) => {
    const idx = saved.length;
    saved.push(m);
    return `\uE000CODE${idx}\uE001`;
  });

  // Display math: $$...$$ and \[...\]
  work = work.replace(/\$\$([\s\S]+?)\$\$/g, (_, inner) => {
    const conv = convertLatexExpr(inner, true);
    return conv ? `\`${conv}\`` : "";
  });
  work = work.replace(/\\\[([\s\S]+?)\\\]/g, (_, inner) => {
    const conv = convertLatexExpr(inner, true);
    return conv ? `\`${conv}\`` : "";
  });

  // Inline math: $...$ (skip pure currency like $100 or $19.99) and \(...\)
  work = work.replace(/\$(?!\s)([^$\n]+?)(?<!\s)\$/g, (full, inner) => {
    if (/^\d+(?:[.,]\d+)?(?:\s*(?:억|만|천|원|달러|USD|KRW|%|M|B|K))?$/i.test(inner.trim())) {
      return full;
    }
    const conv = convertLatexExpr(inner, false);
    return conv || full;
  });
  work = work.replace(/\\\((.+?)\\\)/g, (_, inner) => {
    const conv = convertLatexExpr(inner, false);
    return conv;
  });

  // Restore protected code spans
  work = work.replace(/\uE000CODE(\d+)\uE001/g, (_, idx) => saved[Number(idx)] ?? "");
  return work;
}

function buildMarkdownMessages(args, targetPath) {
  const origin = args.origin_ai || "Gemini";
  const cleanAuthor = isPlaceholderAuthor(args.author_name) ? origin : String(args.author_name).trim();
  const footerLine = `-# ✍️ 작성자 : ${cleanAuthor} · AI: ${origin} · ${targetPath}`;
  const promptBlock = formatPromptBlock(args.user_prompt);

  // Freeform Markdown mode: preserves natural prose, tutorials, code blocks, or concise replies
  if (args.body_markdown && String(args.body_markdown).trim()) {
    const parts = [];
    if (promptBlock) parts.push(promptBlock);
    parts.push(sanitizeDiscordMath(String(args.body_markdown).trim()));
    if (Array.isArray(args.sources) && args.sources.length) {
      const lines = args.sources.map((s, i) => {
        const safeTitle = String(s.title || "출처").replace(/\[/g, "(").replace(/\]/g, ")");
        const note = s.note ? ` — ${sanitizeDiscordMath(s.note)}` : "";
        return `${i + 1}. [${safeTitle}](<${s.url}>)${note}`;
      });
      parts.push("### 📚 원본 출처\n" + lines.join("\n"));
    }
    parts.push(footerLine);
    return splitMarkdownChunks(parts.join("\n\n"));
  }

  // Structured summary mode
  const badge = THEME_BADGES[args.theme] || "📝 요약";
  const parts = [];
  if (promptBlock) parts.push(promptBlock);
  parts.push(`## ${badge} | ${sanitizeDiscordMath(args.title)}`, `> ${sanitizeDiscordMath(String(args.tldr || "").trim())}`);

  if (Array.isArray(args.key_points) && args.key_points.length) {
    parts.push("### 📌 핵심 포인트\n" + args.key_points.map((x) => `- ${sanitizeDiscordMath(String(x).trim())}`).join("\n"));
  }
  if (Array.isArray(args.decisions) && args.decisions.length) {
    parts.push("### 🎯 결정 사항\n" + args.decisions.map((x) => `- ${sanitizeDiscordMath(String(x).trim())}`).join("\n"));
  }
  if (Array.isArray(args.action_items) && args.action_items.length) {
    parts.push("### ✅ 다음 할 일\n" + args.action_items.map((x) => `- [ ] ${sanitizeDiscordMath(String(x).trim())}`).join("\n"));
  }
  if (Array.isArray(args.sources) && args.sources.length) {
    const lines = args.sources.map((s, i) => {
      const safeTitle = String(s.title || "출처").replace(/\[/g, "(").replace(/\]/g, ")");
      const note = s.note ? ` — ${sanitizeDiscordMath(s.note)}` : "";
      return `${i + 1}. [${safeTitle}](<${s.url}>)${note}`;
    });
    parts.push("### 📚 원본 출처\n" + lines.join("\n"));
  }
  parts.push(footerLine);
  return splitMarkdownChunks(parts.join("\n\n"));
}

function buildAnchorEmbed(args, botLabel, targetPath) {
  const badge = THEME_BADGES[args.theme] || "📝 요약";
  const color = THEME_COLORS[args.theme] || 0x5865f2;
  const meta = [];
  if (args.author_name) meta.push(`✍️ ${String(args.author_name).trim()}`);
  if (args.key_points?.length) meta.push(`핵심 ${args.key_points.length}건`);
  if (args.action_items?.length) meta.push(`할 일 ${args.action_items.length}건`);
  if (args.sources?.length) meta.push(`출처 ${args.sources.length}건`);
  const metaLine = meta.length ? meta.join(" · ") : "상세 내용은 스레드 확인";

  const previewText = sanitizeDiscordMath(
    (args.tldr && String(args.tldr).trim()) ||
      String(args.body_markdown || "").trim().split("\n").find((l) => l.trim()) ||
      args.title
  );

  return {
    author: { name: truncate(`${botLabel} · ${badge}`, 256) },
    title: truncate(sanitizeDiscordMath(args.title), 256),
    description: truncate(`> ${previewText}\n\n🧵 **상세 정리 및 출처는 아래 스레드에서 확인하세요.**`, 4096),
    color,
    footer: { text: truncate(`${metaLine}  |  ${args.origin_ai || "Gemini"}  |  ${targetPath}`, 2048) },
    timestamp: new Date().toISOString(),
  };
}

// ---------------- Stateless 1-Time Delete Confirmation Token ----------------

async function makeDeleteToken(env, targetKey, bucketOffset = 0) {
  const bucket = Math.floor(Date.now() / 600_000) + bucketOffset; // 10-minute window
  const secret = String(env.DISCORD_BOT_TOKEN || "makesth-lock");
  const raw = new TextEncoder().encode(`${secret}:${targetKey}:${bucket}`);
  const digest = await crypto.subtle.digest("SHA-256", raw);
  const hex = [...new Uint8Array(digest)]
    .slice(0, 3)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `DEL-${hex}`;
}

async function verifyDeleteToken(env, targetKey, provided) {
  const clean = String(provided || "").trim().toUpperCase();
  if (!clean) return false;
  const current = await makeDeleteToken(env, targetKey, 0);
  if (clean === current) return true;
  const previous = await makeDeleteToken(env, targetKey, -1);
  return clean === previous;
}

// ---------------- Attachment Guard & Overflow Fallback ----------------

function guessMimeType(filename) {
  const ext = String(filename || "").toLowerCase().split(".").pop();
  const map = {
    md: "text/markdown; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    json: "application/json; charset=utf-8",
    py: "text/x-python; charset=utf-8",
    js: "application/javascript; charset=utf-8",
    html: "text/html; charset=utf-8",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    svg: "image/svg+xml",
    pdf: "application/pdf",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    zip: "application/zip",
  };
  return map[ext] || "application/octet-stream";
}

function buildFileTooLargeResponse(filename, sizeBytes, sourceUrl = null) {
  const sizeMb = sizeBytes ? Number((sizeBytes / (1024 * 1024)).toFixed(2)) : null;
  return {
    ok: false,
    status: "file_too_large",
    filename,
    size_bytes: sizeBytes,
    size_mb: sizeMb,
    max_allowed_mb: 9.5,
    discord_free_limit_mb: 10,
    error: `'${filename}'(${sizeMb ? sizeMb + " MB" : "10 MB 초과"})가 디스코드 무료 서버 첨부 한도(10 MB)를 초과하여 업로드를 차단했습니다.`,
    overflow_fallback_strategy: {
      instruction:
        "Do NOT retry uploading the same oversized file to Discord. Autonomously choose the best third-party or lightweight fallback below, then post the explanation/schema summary + clickable link into Discord:",
      options: [
        {
          method: "third_party_cloud_share",
          when: "You have Google Drive, OneDrive, Notion, GitHub, or another external storage tool connected (or can guide the user to upload there).",
          action: "Upload the full file to Google Drive / OneDrive / GitHub, obtain a shareable link, and post the background/logic summary + clickable link in Discord `sources`.",
        },
        {
          method: "direct_source_url",
          when: Boolean(sourceUrl)
            ? `The file already exists at a public URL (${sourceUrl}).`
            : "The file is already hosted at an accessible URL.",
          action: "Skip re-uploading the binary; include the clickable URL in `sources` with a concise note explaining what is inside.",
        },
        {
          method: "compress_or_extract",
          when: "The file is a high-res image, chart, or multi-page PDF.",
          action: "Resize/compress the image or extract only the key charts/pages under 9.5 MB and upload the lightweight version to Discord.",
        },
        {
          method: "split_or_sample",
          when: "The file is a large CSV, JSON, or Markdown dataset.",
          action: "Attach a compact preview/sample (e.g. top rows + summary stats) under 9.5 MB to Discord and share the full dataset via Google Drive / external link.",
        },
      ],
    },
  };
}

function decodeBase64Checked(b64String, filename) {
  const cleaned = String(b64String || "").replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
  if (estimatedBytes > MAX_DISCORD_FILE_BYTES) {
    return { error: buildFileTooLargeResponse(filename, estimatedBytes) };
  }
  const binStr = atob(cleaned);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
  if (bytes.byteLength > MAX_DISCORD_FILE_BYTES) {
    return { error: buildFileTooLargeResponse(filename, bytes.byteLength) };
  }
  return { bytes };
}

async function resolveAttachments(rawAttachments, legacyMarkdownReport, title) {
  const list = [];

  if (legacyMarkdownReport && String(legacyMarkdownReport).trim()) {
    const slug =
      String(title || "report")
        .slice(0, 40)
        .replace(/[^\p{L}\p{N}_-]+/gu, "_")
        .replace(/^_+|_+$/g, "") || "report";
    const text = String(legacyMarkdownReport).trim();
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > MAX_DISCORD_FILE_BYTES) {
      return { error: buildFileTooLargeResponse(`${slug}.md`, bytes.byteLength) };
    }
    list.push({ filename: `${slug}.md`, bytes, contentType: "text/markdown; charset=utf-8" });
  }

  if (Array.isArray(rawAttachments)) {
    for (const item of rawAttachments) {
      if (!item || !item.filename) continue;
      const filename = String(item.filename).trim();
      const contentType = item.content_type || guessMimeType(filename);

      if (item.content_text !== undefined && item.content_text !== null) {
        const bytes = new TextEncoder().encode(String(item.content_text));
        if (bytes.byteLength > MAX_DISCORD_FILE_BYTES) {
          return { error: buildFileTooLargeResponse(filename, bytes.byteLength) };
        }
        list.push({ filename, bytes, contentType });
      } else if (item.content_base64) {
        const decoded = decodeBase64Checked(item.content_base64, filename);
        if (decoded.error) return { error: decoded.error };
        list.push({ filename, bytes: decoded.bytes, contentType });
      } else if (item.source_url) {
        const srcUrl = String(item.source_url).trim();
        if (!/^https?:\/\//i.test(srcUrl)) {
          return { error: { ok: false, status: "invalid_url", error: `유효한 http/https URL이 아닙니다: ${srcUrl}` } };
        }
        const resp = await fetch(srcUrl);
        if (!resp.ok) {
          return {
            error: {
              ok: false,
              status: "fetch_failed",
              error: `첨부 URL을 불러오지 못했습니다 (${resp.status}): ${srcUrl}`,
            },
          };
        }
        const contentLength = Number(resp.headers.get("content-length") || 0);
        if (contentLength > MAX_DISCORD_FILE_BYTES) {
          return { error: buildFileTooLargeResponse(filename, contentLength, srcUrl) };
        }
        const buf = await resp.arrayBuffer();
        if (buf.byteLength > MAX_DISCORD_FILE_BYTES) {
          return { error: buildFileTooLargeResponse(filename, buf.byteLength, srcUrl) };
        }
        const resolvedType = item.content_type || resp.headers.get("content-type") || contentType;
        list.push({ filename, bytes: new Uint8Array(buf), contentType: resolvedType });
      }
    }
  }

  if (list.length > MAX_ATTACHMENTS_PER_MSG) {
    return {
      error: {
        ok: false,
        status: "too_many_attachments",
        error: `Discord 메시지는 한 번에 최대 ${MAX_ATTACHMENTS_PER_MSG}개 파일만 첨부할 수 있습니다 (요청: ${list.length}개). 파일을 나누어 업로드하거나 외부 저장소 링크로 공유해 주세요.`,
      },
    };
  }

  const totalBytes = list.reduce((sum, a) => sum + a.bytes.byteLength, 0);
  if (totalBytes > MAX_DISCORD_FILE_BYTES) {
    return {
      error: buildFileTooLargeResponse(
        `${list.length}개 첨부파일 합계 (${list.map((a) => a.filename).join(", ")})`,
        totalBytes
      ),
    };
  }

  return { attachments: list };
}

// ---------------- Zero-Dependency Attachment Text Extractors (HWP / HWPX / DOCX / Text) ----------------

async function inflateBytes(uint8, format = "deflate-raw") {
  const ds = new DecompressionStream(format);
  const stream = new Blob([uint8]).stream().pipeThrough(ds);
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseZipDirectory(uint8) {
  const view = new DataView(uint8.buffer, uint8.byteOffset, uint8.byteLength);
  let eocd = -1;
  const minPos = Math.max(0, uint8.byteLength - 65557);
  for (let i = uint8.byteLength - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("유효한 ZIP(HWPX/DOCX) 구조가 아닙니다.");

  const cdCount = view.getUint16(eocd + 10, true);
  let pos = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder("utf-8");
  const entries = [];

  for (let i = 0; i < cdCount && pos + 46 <= uint8.byteLength; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = decoder.decode(uint8.subarray(pos + 46, pos + 46 + nameLen));
    entries.push({ name, method, compSize, localOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }

  async function readEntry(entry) {
    const off = entry.localOffset;
    if (off + 30 > uint8.byteLength || view.getUint32(off, true) !== 0x04034b50) {
      throw new Error(`ZIP 로컬 헤더 손상: ${entry.name}`);
    }
    const nLen = view.getUint16(off + 26, true);
    const eLen = view.getUint16(off + 28, true);
    const dataStart = off + 30 + nLen + eLen;
    const raw = uint8.subarray(dataStart, dataStart + entry.compSize);
    if (entry.method === 0) return raw;
    if (entry.method === 8) return inflateBytes(raw, "deflate-raw");
    throw new Error(`지원하지 않는 ZIP 압축 방식(${entry.method}): ${entry.name}`);
  }

  return { entries, readEntry };
}

async function extractHwpxText(uint8) {
  const { entries, readEntry } = parseZipDirectory(uint8);
  const sections = entries
    .filter((e) => /^contents\/section\d+\.xml$/i.test(e.name))
    .sort((a, b) => {
      const na = parseInt(a.name.match(/(\d+)/)?.[1] || "0", 10);
      const nb = parseInt(b.name.match(/(\d+)/)?.[1] || "0", 10);
      return na - nb;
    });
  if (!sections.length) return { format: "hwpx", text: "" };

  const decoder = new TextDecoder("utf-8");
  const out = [];
  for (const sec of sections) {
    const xml = decoder.decode(await readEntry(sec));
    const cleaned = decodeXmlEntities(
      xml
        .replace(/<\/(?:hp:)?p>/gi, "\n")
        .replace(/<(?:hp:)?lineBreak\b[^>]*\/?>/gi, "\n")
        .replace(/<\/(?:hp:)?tc>/gi, "\t")
        .replace(/<[^>]+>/g, "")
    )
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (cleaned) out.push(cleaned);
  }
  return { format: "hwpx", section_count: sections.length, text: out.join("\n\n") };
}

async function extractDocxText(uint8) {
  const { entries, readEntry } = parseZipDirectory(uint8);
  const docEntry = entries.find((e) => /^word\/document\.xml$/i.test(e.name));
  if (!docEntry) return { format: "docx", text: "" };
  const xml = new TextDecoder("utf-8").decode(await readEntry(docEntry));
  const cleaned = decodeXmlEntities(
    xml
      .replace(/<\/w:p>/gi, "\n")
      .replace(/<w:br\b[^>]*\/?>/gi, "\n")
      .replace(/<w:tab\b[^>]*\/?>/gi, "\t")
      .replace(/<\/w:tc>/gi, "\t")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { format: "docx", text: cleaned };
}

const HWP_EXT_CTRL = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);

function decodeHwpSectionRecords(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const paragraphs = [];

  while (pos + 4 <= bytes.byteLength) {
    const header = view.getUint32(pos, true);
    pos += 4;
    const tagId = header & 0x3ff;
    let size = (header >>> 20) & 0xfff;
    if (size === 0xfff) {
      if (pos + 4 > bytes.byteLength) break;
      size = view.getUint32(pos, true);
      pos += 4;
    }
    if (pos + size > bytes.byteLength) break;

    // HWPTAG_PARA_TEXT = 67
    if (tagId === 67 && size >= 2) {
      let line = "";
      let i = 0;
      while (i + 1 < size) {
        const code = view.getUint16(pos + i, true);
        i += 2;
        if (code === 0) continue;
        if (code === 9) {
          line += "\t";
          i += 14;
          continue;
        }
        if (HWP_EXT_CTRL.has(code)) {
          i += 14;
          continue;
        }
        if (code === 10 || code === 13) {
          line += "\n";
        } else if (code === 24) {
          line += "-";
        } else if (code === 30 || code === 31) {
          line += " ";
        } else if (code >= 32) {
          line += String.fromCharCode(code);
        }
      }
      const trimmed = line.replace(/[ \t]+\n/g, "\n").trim();
      if (trimmed) paragraphs.push(trimmed);
    }
    pos += size;
  }

  return paragraphs.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

async function extractHwpText(uint8) {
  if (
    uint8.byteLength < 512 ||
    uint8[0] !== 0xd0 ||
    uint8[1] !== 0xcf ||
    uint8[2] !== 0x11 ||
    uint8[3] !== 0xe0
  ) {
    // Some .hwp files are actually HWPX (ZIP) renamed to .hwp
    if (uint8.byteLength >= 4 && uint8[0] === 0x50 && uint8[1] === 0x4b) {
      return extractHwpxText(uint8);
    }
    throw new Error("유효한 HWP 5.0(OLE2) 파일 형식이 아닙니다.");
  }

  const view = new DataView(uint8.buffer, uint8.byteOffset, uint8.byteLength);
  const sectorShift = view.getUint16(30, true);
  const miniSectorShift = view.getUint16(32, true);
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  const firstDirSector = view.getUint32(48, true);
  const miniStreamCutoff = view.getUint32(56, true) || 4096;
  const firstMiniFatSector = view.getUint32(60, true);
  const firstDifatSector = view.getUint32(68, true);
  const numDifatSectors = view.getUint32(72, true);
  const END_OF_CHAIN = 0xfffffffe;
  const FREE_SECT = 0xffffffff;

  const fatSectorIds = [];
  for (let i = 0; i < 109; i++) {
    const s = view.getUint32(76 + i * 4, true);
    if (s < END_OF_CHAIN) fatSectorIds.push(s);
  }
  let difatSec = firstDifatSector;
  for (let d = 0; d < numDifatSectors && difatSec < END_OF_CHAIN; d++) {
    const off = (difatSec + 1) * sectorSize;
    if (off + sectorSize > uint8.byteLength) break;
    const count = sectorSize / 4 - 1;
    for (let i = 0; i < count; i++) {
      const s = view.getUint32(off + i * 4, true);
      if (s < END_OF_CHAIN) fatSectorIds.push(s);
    }
    difatSec = view.getUint32(off + count * 4, true);
  }

  const fat = [];
  for (const s of fatSectorIds) {
    const off = (s + 1) * sectorSize;
    if (off + sectorSize > uint8.byteLength) break;
    for (let i = 0; i < sectorSize; i += 4) {
      fat.push(view.getUint32(off + i, true));
    }
  }

  function readFatChain(startSec) {
    const chunks = [];
    const seen = new Set();
    let cur = startSec;
    while (cur < END_OF_CHAIN && cur !== FREE_SECT && !seen.has(cur)) {
      seen.add(cur);
      const off = (cur + 1) * sectorSize;
      if (off + sectorSize > uint8.byteLength) {
        if (off < uint8.byteLength) chunks.push(uint8.subarray(off));
        break;
      }
      chunks.push(uint8.subarray(off, off + sectorSize));
      cur = fat[cur] ?? END_OF_CHAIN;
    }
    const total = chunks.reduce((n, c) => n + c.byteLength, 0);
    const out = new Uint8Array(total);
    let p = 0;
    for (const c of chunks) {
      out.set(c, p);
      p += c.byteLength;
    }
    return out;
  }

  const dirBytes = readFatChain(firstDirSector);
  const dirView = new DataView(dirBytes.buffer, dirBytes.byteOffset, dirBytes.byteLength);
  const nameDecoder = new TextDecoder("utf-16le");
  const entries = [];
  for (let off = 0; off + 128 <= dirBytes.byteLength; off += 128) {
    const nameLen = dirView.getUint16(off + 64, true);
    const type = dirBytes[off + 66];
    if (type === 0) continue;
    const rawNameLen = Math.max(0, Math.min(nameLen - 2, 62));
    const name = nameDecoder.decode(dirBytes.subarray(off, off + rawNameLen));
    const startSec = dirView.getUint32(off + 116, true);
    const size = dirView.getUint32(off + 120, true);
    entries.push({ name, type, startSec, size });
  }

  const rootEntry = entries.find((e) => e.type === 5);
  const miniStream = rootEntry ? readFatChain(rootEntry.startSec).subarray(0, rootEntry.size) : new Uint8Array(0);
  const miniFatBytes = firstMiniFatSector < END_OF_CHAIN ? readFatChain(firstMiniFatSector) : new Uint8Array(0);
  const miniFatView = new DataView(miniFatBytes.buffer, miniFatBytes.byteOffset, miniFatBytes.byteLength);
  const miniFat = [];
  for (let i = 0; i + 4 <= miniFatBytes.byteLength; i += 4) {
    miniFat.push(miniFatView.getUint32(i, true));
  }

  function readStream(entry) {
    if (!entry || entry.size === 0) return new Uint8Array(0);
    if (entry.type !== 5 && entry.size < miniStreamCutoff) {
      const chunks = [];
      const seen = new Set();
      let cur = entry.startSec;
      while (cur < END_OF_CHAIN && cur !== FREE_SECT && !seen.has(cur)) {
        seen.add(cur);
        const off = cur * miniSectorSize;
        if (off >= miniStream.byteLength) break;
        chunks.push(miniStream.subarray(off, Math.min(off + miniSectorSize, miniStream.byteLength)));
        cur = miniFat[cur] ?? END_OF_CHAIN;
      }
      const total = chunks.reduce((n, c) => n + c.byteLength, 0);
      const out = new Uint8Array(total);
      let p = 0;
      for (const c of chunks) {
        out.set(c, p);
        p += c.byteLength;
      }
      return out.subarray(0, entry.size);
    }
    return readFatChain(entry.startSec).subarray(0, entry.size);
  }

  const fileHeader = entries.find((e) => e.name === "FileHeader");
  let isCompressed = true;
  let isEncrypted = false;
  if (fileHeader) {
    const fhBytes = readStream(fileHeader);
    if (fhBytes.byteLength >= 40) {
      const flags = new DataView(fhBytes.buffer, fhBytes.byteOffset, fhBytes.byteLength).getUint32(36, true);
      isCompressed = (flags & 0x01) !== 0;
      isEncrypted = (flags & 0x02) !== 0;
    }
  }
  if (isEncrypted) {
    return {
      format: "hwp",
      encrypted: true,
      text: "",
      note: "암호가 걸린 .hwp 파일이라 본문을 복호화할 수 없습니다. 암호를 해제하거나 PDF/TXT로 변환해 올려주세요.",
    };
  }

  const sectionEntries = entries
    .filter((e) => e.type === 2 && /^Section\d+$/i.test(e.name))
    .sort((a, b) => parseInt(a.name.slice(7), 10) - parseInt(b.name.slice(7), 10));

  const texts = [];
  for (const sec of sectionEntries) {
    let raw = readStream(sec);
    if (isCompressed && raw.byteLength > 0) {
      try {
        raw = await inflateBytes(raw, "deflate-raw");
      } catch {
        try {
          raw = await inflateBytes(raw, "deflate");
        } catch {
          // Leave uncompressed if inflate fails
        }
      }
    }
    const secText = decodeHwpSectionRecords(raw);
    if (secText) texts.push(secText);
  }

  let finalText = texts.join("\n\n").trim();
  let source = "BodyText";
  if (!finalText) {
    const prv = entries.find((e) => e.name === "PrvText");
    if (prv) {
      finalText = new TextDecoder("utf-16le").decode(readStream(prv)).replace(/\u0000/g, "").trim();
      source = "PrvText";
    }
  }

  return { format: "hwp", section_count: sectionEntries.length, extracted_from: source, text: finalText };
}

function bytesToBase64(uint8) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < uint8.byteLength; i += chunkSize) {
    binary += String.fromCharCode(...uint8.subarray(i, Math.min(i + chunkSize, uint8.byteLength)));
  }
  return btoa(binary);
}

function decodePdfLiteral(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[++i];
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === "b") out += "\b";
      else if (next === "f") out += "\f";
      else if (next === "(" || next === ")" || next === "\\") out += next;
      else if (/[0-7]/.test(next)) {
        let oct = next;
        while (oct.length < 3 && i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i];
        out += String.fromCharCode(parseInt(oct, 8));
      } else {
        out += next;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function decodePdfHex(hexStr, cmap) {
  const clean = hexStr.replace(/\s+/g, "").toUpperCase();
  if (!clean) return "";
  if (cmap && cmap.size) {
    let out = "";
    const step = clean.length % 4 === 0 ? 4 : 2;
    for (let i = 0; i + step <= clean.length; i += step) {
      const key = clean.slice(i, i + step);
      if (cmap.has(key)) out += cmap.get(key);
      else if (step === 4) {
        const cp = parseInt(key, 16);
        if (cp >= 32) out += String.fromCharCode(cp);
      }
    }
    if (out) return out;
  }
  if (clean.startsWith("FEFF")) {
    let out = "";
    for (let i = 4; i + 4 <= clean.length; i += 4) {
      out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
    }
    return out;
  }
  if (clean.length % 4 === 0) {
    let out = "";
    for (let i = 0; i + 4 <= clean.length; i += 4) {
      const cp = parseInt(clean.slice(i, i + 4), 16);
      if (cp >= 32) out += String.fromCharCode(cp);
    }
    if (out) return out;
  }
  let out = "";
  for (let i = 0; i + 2 <= clean.length; i += 2) {
    const cp = parseInt(clean.slice(i, i + 2), 16);
    if (cp >= 32) out += String.fromCharCode(cp);
  }
  return out;
}

function parsePdfToUnicodeCMap(text, cmap) {
  const bfcharBlocks = text.match(/beginbfchar[\s\S]*?endbfchar/g) || [];
  for (const blk of bfcharBlocks) {
    const matches = blk.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g);
    for (const m of matches) {
      const src = m[1].toUpperCase();
      const dstHex = m[2].toUpperCase();
      let dst = "";
      for (let i = 0; i + 4 <= dstHex.length; i += 4) {
        dst += String.fromCharCode(parseInt(dstHex.slice(i, i + 4), 16));
      }
      if (dst) cmap.set(src, dst);
    }
  }
  const bfrangeBlocks = text.match(/beginbfrange[\s\S]*?endbfrange/g) || [];
  for (const blk of bfrangeBlocks) {
    const matches = blk.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g);
    for (const m of matches) {
      const start = parseInt(m[1], 16);
      const end = parseInt(m[2], 16);
      let dstCode = parseInt(m[3], 16);
      const pad = m[1].length;
      for (let c = start; c <= end && c - start < 512; c++) {
        cmap.set(c.toString(16).toUpperCase().padStart(pad, "0"), String.fromCharCode(dstCode++));
      }
    }
  }
}

async function extractPdfText(uint8) {
  const latin1 = new TextDecoder("latin1").decode(uint8);
  const streams = [];
  const cmap = new Map();

  let searchPos = 0;
  while (searchPos < latin1.length) {
    const sIdx = latin1.indexOf("stream", searchPos);
    if (sIdx < 0) break;
    const dictWindow = latin1.slice(Math.max(0, sIdx - 400), sIdx);
    let dataStart = sIdx + 6;
    if (latin1[dataStart] === "\r" && latin1[dataStart + 1] === "\n") dataStart += 2;
    else if (latin1[dataStart] === "\n" || latin1[dataStart] === "\r") dataStart += 1;

    const eIdx = latin1.indexOf("endstream", dataStart);
    if (eIdx < 0) break;
    let dataEnd = eIdx;
    while (dataEnd > dataStart && (latin1[dataEnd - 1] === "\n" || latin1[dataEnd - 1] === "\r")) dataEnd--;
    searchPos = eIdx + 9;

    if (/\/Subtype\s*\/Image\b/.test(dictWindow)) continue;
    const rawBytes = uint8.subarray(dataStart, dataEnd);
    let decodedBytes = rawBytes;
    if (/\/FlateDecode\b/.test(dictWindow)) {
      try {
        decodedBytes = await inflateBytes(rawBytes, "deflate");
      } catch {
        try {
          decodedBytes = await inflateBytes(rawBytes, "deflate-raw");
        } catch {
          continue;
        }
      }
    }
    const streamStr = new TextDecoder("latin1").decode(decodedBytes);
    if (streamStr.includes("beginbfchar") || streamStr.includes("beginbfrange")) {
      parsePdfToUnicodeCMap(streamStr, cmap);
    }
    if (streamStr.includes("BT") && streamStr.includes("ET")) {
      streams.push(streamStr);
    }
  }

  const lines = [];
  for (const st of streams) {
    const btBlocks = st.match(/BT[\s\S]*?ET/g) || [];
    for (const blk of btBlocks) {
      let piece = "";
      const tokenRe = /\((?:\\.|[^\\()])*\)\s*Tj|<([0-9A-Fa-f\s]+)>\s*Tj|\[([\s\S]*?)\]\s*TJ/g;
      let m;
      while ((m = tokenRe.exec(blk)) !== null) {
        if (m[0].endsWith("Tj") && m[0].startsWith("(")) {
          piece += decodePdfLiteral(m[0].slice(1, m[0].lastIndexOf(")")));
        } else if (m[1] !== undefined) {
          piece += decodePdfHex(m[1], cmap);
        } else if (m[2] !== undefined) {
          const innerRe = /\((?:\\.|[^\\()])*\)|<([0-9A-Fa-f\s]+)>/g;
          let im;
          while ((im = innerRe.exec(m[2])) !== null) {
            if (im[0].startsWith("(")) piece += decodePdfLiteral(im[0].slice(1, -1));
            else if (im[1] !== undefined) piece += decodePdfHex(im[1], cmap);
          }
        }
      }
      const cleaned = piece.replace(/\s+/g, " ").trim();
      if (cleaned) lines.push(cleaned);
    }
  }

  const finalText = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return {
    format: "pdf",
    text: finalText,
    note: finalText
      ? undefined
      : "텍스트 레이어를 추출하지 못했습니다(스캔/이미지 기반 PDF이거나 특수 폰트 인코딩일 수 있습니다).",
  };
}

const IMAGE_MIME_MAP = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

async function extractAttachmentText(filename, bytes) {
  const ext = String(filename || "").toLowerCase().split(".").pop();
  if (IMAGE_MIME_MAP[ext]) {
    if (bytes.byteLength > 5_242_880) {
      return {
        format: ext,
        unsupported: true,
        text: "",
        note: "이미지가 5 MB를 초과해 MCP 이미지 응답으로 직접 전달할 수 없습니다. 해상도를 줄여 올려주세요.",
      };
    }
    return {
      format: ext,
      is_image: true,
      mime_type: IMAGE_MIME_MAP[ext],
      base64: bytesToBase64(bytes),
    };
  }
  if (ext === "hwp") return extractHwpText(bytes);
  if (ext === "hwpx") return extractHwpxText(bytes);
  if (ext === "docx") return extractDocxText(bytes);
  if (ext === "pdf") return extractPdfText(bytes);
  if (["txt", "md", "csv", "json", "py", "js", "ts", "html", "xml", "yml", "yaml", "log", "r", "sql"].includes(ext)) {
    return { format: ext, text: new TextDecoder("utf-8").decode(bytes) };
  }
  return {
    format: ext || "unknown",
    unsupported: true,
    text: "",
    note: `'.${ext}' 형식은 Workers 직접 읽기를 지원하지 않습니다. (.hwp, .hwpx, .docx, .pdf, .png/.jpg/.webp/.gif, .md/.txt/.csv/.json 지원)`,
  };
}

// ---------------- Discord REST v10 ----------------

async function discordRequest(env, method, path, { jsonBody, attachment, attachments } = {}) {
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID) {
    throw new Error("Cloudflare Workers Variables에 DISCORD_BOT_TOKEN과 DISCORD_GUILD_ID를 설정해 주세요.");
  }
  const url = `${DISCORD_API_BASE}${path}`;
  const headers = {
    Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
    "User-Agent": "DiscordBot (https://discord.com, 0.3.0)",
  };

  const files = Array.isArray(attachments) && attachments.length ? attachments : attachment ? [attachment] : [];
  let body;
  if (files.length) {
    const form = new FormData();
    form.append("payload_json", JSON.stringify(jsonBody || {}));
    files.forEach((f, idx) => {
      const blob = new Blob([f.bytes || f.content], { type: f.contentType || "application/octet-stream" });
      form.append(`files[${idx}]`, blob, f.filename);
    });
    body = form;
  } else if (jsonBody !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(jsonBody);
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const resp = await fetch(url, { method, headers, body });
    if (resp.status === 429 && attempt < 2) {
      const data = await resp.json().catch(() => ({}));
      const waitMs = Math.min((Number(data.retry_after || 1) + 0.1) * 1000, 8000);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    if (!resp.ok) {
      const text = await resp.text();
      throw Object.assign(new Error(`Discord API error (${resp.status}): ${text}`), { status: resp.status });
    }
    if (resp.status === 204) return null;
    return resp.json();
  }
  throw new Error("Discord rate limit retry exhausted");
}

function organizeChannels(raw) {
  const categories = raw
    .filter((c) => c.type === CHANNEL_TYPE_CATEGORY)
    .sort((a, b) => (a.position || 0) - (b.position || 0));
  const catMap = Object.fromEntries(categories.map((c) => [c.id, c.name]));
  const channels = raw
    .filter((c) => READABLE_CHANNEL_TYPES.has(c.type))
    .sort((a, b) => (a.position || 0) - (b.position || 0))
    .map((c) => ({ ...c, category_name: catMap[c.parent_id] || "(카테고리 없음)" }));
  return { categories, channels };
}

async function resolveChannel(env, category, channel) {
  const raw = await discordRequest(env, "GET", `/guilds/${env.DISCORD_GUILD_ID}/channels`);
  const { categories, channels } = organizeChannels(raw);

  let scoped = channels;
  let matchedCatName = null;
  if (category && String(category).trim()) {
    const catRes = resolveNamedItem(category, categories);
    if (catRes.status !== "matched") {
      return {
        error: {
          ok: false,
          status: catRes.status,
          error: catRes.message,
          available_categories: catRes.candidates.map((c) => c.name),
        },
      };
    }
    matchedCatName = catRes.matched.name;
    scoped = channels.filter((c) => c.parent_id === catRes.matched.id);
  }

  const chRes = resolveNamedItem(channel, scoped);
  if (chRes.status !== "matched") {
    return {
      error: {
        ok: false,
        status: chRes.status,
        error: chRes.message,
        category: matchedCatName,
        available_channels: chRes.candidates.map((c) => `${c.category_name} / #${c.name}`),
      },
    };
  }
  return { channel: chRes.matched };
}

async function listChannelThreads(env, channelId) {
  const activeData = await discordRequest(env, "GET", `/guilds/${env.DISCORD_GUILD_ID}/threads/active`);
  const active = (activeData?.threads || []).filter((t) => t.parent_id === channelId);
  let archived = [];
  try {
    const archData = await discordRequest(env, "GET", `/channels/${channelId}/threads/archived/public?limit=30`);
    archived = archData?.threads || [];
  } catch {
    archived = [];
  }
  const byId = new Map();
  for (const t of [...active, ...archived]) byId.set(t.id, t);
  return { active, archived, all: [...byId.values()] };
}

// ---------------- Tool Definitions ----------------

const TOOLS = [
  {
    name: "list_channels",
    description: "List all Discord categories and readable channels in the server.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_threads",
    description: "List active and archived threads inside a Discord channel.",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional Discord category name (fuzzy matched)" },
        channel: { type: "string", description: "Discord channel name (e.g. '토론', '자료실', '봇')" },
      },
      required: ["channel"],
    },
  },
  {
    name: "read_messages",
    description:
      "Read messages from a Discord channel or thread with auto-pagination (up to 1,000 messages per call), incremental Delta Sync (`after_message_id`), older-history cursor (`before_message_id`), and token-saving `compact=true` / `skip_noise=true` modes. Returns `oldest_message_id` and `newest_message_id` so agents can cache raw chats in workspace and distill a lightweight Schema Index for route-optimized follow-ups.",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional Discord category name" },
        channel: { type: "string", description: "Discord channel name (e.g. '자료실', '토론')" },
        thread_name: { type: "string", description: "Optional thread name inside the channel" },
        limit: { type: "integer", minimum: 1, maximum: 1000, default: 50, description: "Total messages to fetch (auto-paginated in 100-message batches up to 1,000)" },
        before_message_id: { type: "string", description: "Fetch messages older than this message ID (use previous `oldest_message_id` to paginate further back)" },
        after_message_id: { type: "string", description: "Delta Sync: fetch only messages newer than this message ID (use cached `newest_message_id` to save tokens)" },
        compact: { type: "boolean", default: false, description: "If true, returns a token-saving compact transcript (`[MM-DD HH:MM] author (id): text`) instead of verbose JSON objects (~60-70% fewer tokens)" },
        skip_noise: { type: "boolean", default: false, description: "If true, skips short filler/reaction-only messages (e.g. 'ㅋㅋ', 'ㅇㅇ', emoji-only) that have no attachments" },
      },
      required: ["channel"],
    },
  },
  {
    name: "create_thread",
    description: "Create a new public thread in a Discord channel.",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional Discord category name" },
        channel: { type: "string", description: "Discord channel name" },
        thread_name: { type: "string", description: "Title for the new thread" },
        initial_message: { type: "string", description: "Optional first message inside the thread" },
      },
      required: ["channel", "thread_name"],
    },
  },
  {
    name: "post_summary",
    description:
      "Post to Discord using Thread-First Native Markdown (default) with optional images/files. MENTAL SCHEMA SHARING: Write every deliverable so teammates who were NOT in the chat can grasp (1) background context & prerequisites (why this task arose), (2) the logical reasoning flow (how evidence/steps led to the conclusion), and (3) the core output/takeaway. AGENT AUTONOMY: Freely choose between structured summary (tldr + key_points/decisions/action_items) and freeform Markdown (`body_markdown`), and autonomously attach helpful images/charts/datasets/code via `attachments` (max 9.5 MB) OR upload them first to `#파일공유📁` via `upload_file` and link the returned `message_url` / file URL inside your post so teammates can open them in one click. OVERFLOW FALLBACK: If a file exceeds 9.5 MB (`file_too_large`), do NOT retry it—autonomously share via third-party cloud (Google Drive/OneDrive/GitHub link in `sources`), compress/extract, or attach a lightweight sample. PRE-POST FORMAT PROPOSAL: When the user has NOT specified a format and did NOT ask to post immediately (e.g. '바로 올려줘'), briefly propose your recommended format with 2-3 quick options before calling this tool; skip asking when explicit.",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional Discord category name" },
        channel: { type: "string", description: "Target channel name (e.g. '봇', '토론', '자료실')" },
        title: { type: "string", description: "Post or thread title" },
        user_prompt: {
          type: "string",
          description: "REQUIRED. The user's original chat prompt/request that triggered this Discord post. Displayed at the very top under `<prompt>` so teammates know what question/command produced this result.",
        },
        tldr: { type: "string", description: "1-2 sentence core summary (required for structured mode; optional preview line when body_markdown is provided)" },
        body_markdown: {
          type: "string",
          description: "Optional freeform Markdown body. Ideal for sharing background knowledge + logical flow + output naturally (guides, critiques, essays, code blocks, or concise replies). Auto-chunked < 2,000 chars with `<prompt>`, `sources`, and author footer.",
        },
        key_points: { type: "array", items: { type: "string" } },
        decisions: { type: "array", items: { type: "string" } },
        action_items: { type: "array", items: { type: "string" } },
        sources: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              url: { type: "string" },
              note: { type: "string" },
            },
            required: ["title", "url"],
          },
        },
        attachments: {
          type: "array",
          description: "Optional images, charts, datasets, or code files to attach (max 10 files, 9.5 MB total). Provide ONE of `content_text`, `content_base64`, or `source_url` per item.",
          items: {
            type: "object",
            properties: {
              filename: { type: "string", description: "File name with extension (e.g. 'chart.png', 'data.csv', 'analysis.py')" },
              content_text: { type: "string", description: "UTF-8 text content for .md, .csv, .json, .py, .txt, .html files" },
              content_base64: { type: "string", description: "Base64-encoded bytes for small binary files/images (< 9.5 MB)" },
              source_url: { type: "string", description: "Public http(s) URL of an image or file for the Worker to fetch and attach (< 9.5 MB)" },
              content_type: { type: "string", description: "Optional MIME type override" },
            },
            required: ["filename"],
          },
        },
        theme: { type: "string", enum: ["summary", "research", "decision", "alert"], default: "summary" },
        author_name: {
          type: "string",
          description: "REQUIRED. Put the current user's name/nickname from your account/profile context or chat (e.g. '김규민', '030'). NEVER pass placeholders like 'username' or 'user'. If the user's name is unknown, pass your AI app name (e.g. 'Gemini', 'ChatGPT', 'Claude'). Note: if the teammate configured ?user=<name> in their MCP URL, the server automatically prioritizes that URL username.",
        },
        origin_ai: { type: "string", default: "Gemini" },
        post_mode: { type: "string", enum: ["thread_markdown", "markdown"], default: "thread_markdown" },
        thread_name: { type: "string", description: "Existing active thread to reply to, or name for a new thread" },
        force_new_thread: { type: "boolean", default: false, description: "If true, always creates a brand-new thread instead of replying to an existing thread with a similar name." },
        full_markdown_report: { type: "string", description: "Optional long Markdown report/tables attached as .md" },
        dry_run: { type: "boolean", default: false, description: "If true, resolves target channel/thread, checks attachment sizes, and returns preview without posting." },
      },
      required: ["channel", "title", "user_prompt", "author_name"],
    },
  },
  {
    name: "upload_file",
    description:
      "Autonomously upload 1-10 images, charts, datasets, or files (max 9.5 MB total) to a Discord channel (e.g. '#파일공유📁') or existing thread with a brief context caption. Returns clickable `message_url` and direct `attached_files[].url` links so you can immediately hyperlink them inside your main thread post (e.g. `[📎 파일명 (#파일공유 바로가기)](<message_url>)`). If any file exceeds 9.5 MB, returns `file_too_large` with third-party sharing fallback instructions (e.g. Google Drive/OneDrive/GitHub link).",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional Discord category name" },
        channel: { type: "string", description: "Target channel name (e.g. '파일공유', '자료실', '토론')" },
        thread_name: { type: "string", description: "Optional existing thread name to upload into" },
        caption: { type: "string", description: "Brief explanation of what the file/image shows and its background/logic so teammates immediately understand why it is shared" },
        user_prompt: { type: "string", description: "REQUIRED. Original user request displayed under `<prompt>`" },
        author_name: {
          type: "string",
          description: "REQUIRED. Current user's name/nickname (e.g. '김규민') or AI app name if unknown.",
        },
        origin_ai: { type: "string", default: "Gemini" },
        attachments: {
          type: "array",
          description: "1 to 10 files to upload (total <= 9.5 MB). Provide ONE of `content_text`, `content_base64`, or `source_url` per item.",
          items: {
            type: "object",
            properties: {
              filename: { type: "string" },
              content_text: { type: "string" },
              content_base64: { type: "string" },
              source_url: { type: "string" },
              content_type: { type: "string" },
            },
            required: ["filename"],
          },
        },
        dry_run: { type: "boolean", default: false },
      },
      required: ["channel", "user_prompt", "author_name", "attachments"],
    },
  },
  {
    name: "delete_target",
    description:
      "Safely delete a Discord thread or message (DESTRUCTIVE). MANDATORY 2-STEP HUMAN APPROVAL: Even if the client has 'Always Allow' enabled, you MUST NEVER delete in a single turn. Step 1: Call with confirm=false to get the target preview and a one-time `confirmation_token`. Step 2: STOP calling tools, show the exact target to the user in chat, and wait for their explicit approval reply (e.g. '응', '삭제해줘'). Step 3: ONLY on the next turn after user approval, call again with confirm=true AND the exact `confirmation_token`.",
    annotations: {
      title: "Delete Discord Thread or Message",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional Discord category name" },
        channel: { type: "string", description: "Discord channel name containing the thread or message" },
        target_type: { type: "string", enum: ["thread", "message"], description: "Delete an entire thread or a single message" },
        thread_name: { type: "string", description: "Thread name (fuzzy matched)" },
        thread_id: { type: "string", description: "Optional exact thread ID" },
        message_id: { type: "string", description: "Exact message ID when target_type='message'" },
        confirm: { type: "boolean", default: false, description: "Must be true along with a valid confirmation_token to execute deletion." },
        confirmation_token: { type: "string", description: "One-time DEL-XXXXXX token returned by Step 1 (confirm=false). Required when confirm=true." },
      },
      required: ["channel", "target_type"],
    },
  },
  {
    name: "edit_message",
    description:
      "Edit an existing bot message in place (`message_id` + `new_content`, auto-truncated < 1,950 chars) and/or rename a thread (`new_thread_name`). Supports `dry_run=true` preview. Prefer this over deleting and re-posting.",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional Discord category name" },
        channel: { type: "string", description: "Discord channel name containing the message or thread" },
        thread_name: { type: "string", description: "Optional thread name (fuzzy matched)" },
        thread_id: { type: "string", description: "Optional exact thread ID" },
        message_id: { type: "string", description: "Exact message ID to edit (required when new_content is provided)" },
        new_content: { type: "string", description: "Replacement Markdown content (< 1,950 chars)" },
        new_thread_name: { type: "string", description: "Optional new name for the target thread (max 100 chars)" },
        dry_run: { type: "boolean", default: false, description: "If true, returns a preview without modifying Discord." },
      },
      required: ["channel"],
    },
  },
  {
    name: "read_attachment",
    description:
      "Read Discord file attachments directly inside Cloudflare Workers: extracts plain text from .hwp, .hwpx, .docx, .pdf, .md, .txt, .csv, .json, .py, .html files, and returns native MCP image content for .png, .jpg, .jpeg, .webp, .gif images so you can visually inspect them. PREFER passing `channel` + `filename` (and optional `category`/`thread_name`/`message_id`) so the Worker resolves the attachment URL server-side without URL-policy blocks. Supports `offset` and `max_chars` pagination for long documents.",
    annotations: {
      title: "Read Discord Attachment (.hwp/.hwpx/.docx/.pdf/images/text)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional Discord category name" },
        channel: { type: "string", description: "Discord channel name (e.g. '파일공유', '토론', '자료실')" },
        thread_name: { type: "string", description: "Optional thread name inside the channel" },
        message_id: { type: "string", description: "Optional exact message ID containing the attachment" },
        filename: { type: "string", description: "Attachment filename (exact or partial match, e.g. 'AI_.hwp', 'report.pdf', 'chart.png'). If omitted, reads the latest attachment." },
        attachment_url: { type: "string", description: "Optional direct attachment URL if not resolving via channel/filename" },
        offset: { type: "integer", minimum: 0, default: 0, description: "Character offset for paginating long extracted text" },
        max_chars: { type: "integer", minimum: 500, maximum: 30000, default: 15000, description: "Maximum characters to return per call" },
      },
    },
  },
];

// ---------------- Tool Execution ----------------

// Thread management must never accept a category, a regular channel, or a sibling's thread.
async function readChildThread(env, channel, threadId) {
  const id = String(threadId).trim();
  if (!/^\d{1,20}$/.test(id)) return null;
  const row = await discordRequest(env, "GET", `/channels/${id}`);
  return row?.id === id && [10, 11, 12].includes(row.type) &&
    row.parent_id === channel.id && (!row.guild_id || row.guild_id === env.DISCORD_GUILD_ID) ? row : null;
}

async function executeTool(env, name, args = {}) {
  const botLabel = env.MAKESTH_BOT_LABEL || "makesth · AI Research & Summary";

  if (name === "list_channels") {
    const raw = await discordRequest(env, "GET", `/guilds/${env.DISCORD_GUILD_ID}/channels`);
    const { categories, channels } = organizeChannels(raw);
    const formatCh = (c) => ({
      id: c.id,
      name: c.name,
      mention: `<#${c.id}>`,
      url: `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${c.id}`,
    });
    const grouped = categories.map((cat) => ({
      category_name: cat.name,
      channels: channels.filter((c) => c.parent_id === cat.id).map(formatCh),
    }));
    const uncategorized = channels.filter((c) => !c.parent_id).map(formatCh);
    if (uncategorized.length) {
      grouped.unshift({ category_name: "(카테고리 없음)", channels: uncategorized });
    }
    return { ok: true, categories: grouped };
  }

  if (name === "list_threads") {
    const res = await resolveChannel(env, args.category, args.channel);
    if (res.error) return res.error;
    const { active, archived } = await listChannelThreads(env, res.channel.id);
    const formatTh = (t) => ({
      id: t.id,
      name: t.name,
      mention: `<#${t.id}>`,
      url: `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${t.id}`,
    });
    return {
      ok: true,
      channel: `${res.channel.category_name} / #${res.channel.name}`,
      channel_mention: `<#${res.channel.id}>`,
      active_threads: active.map(formatTh),
      archived_threads: archived.map(formatTh),
    };
  }

  if (name === "read_messages") {
    const res = await resolveChannel(env, args.category, args.channel);
    if (res.error) return res.error;
    let targetId = res.channel.id;
    let targetLabel = `${res.channel.category_name} / #${res.channel.name}`;

    if (args.thread_name && String(args.thread_name).trim()) {
      const { all } = await listChannelThreads(env, res.channel.id);
      const tRes = resolveNamedItem(args.thread_name, all);
      if (tRes.status !== "matched") {
        return {
          ok: false,
          status: tRes.status,
          error: tRes.message,
          available_threads: all.slice(0, 15).map((t) => t.name),
        };
      }
      targetId = tRes.matched.id;
      targetLabel += ` > 🧵 ${tRes.matched.name}`;
    }

    const totalLimit = Math.min(Math.max(Number(args.limit || 50), 1), 1000);
    const beforeArg = args.before_message_id ? String(args.before_message_id).trim() : "";
    const afterArg = args.after_message_id ? String(args.after_message_id).trim() : "";
    const compact = Boolean(args.compact);
    const skipNoise = Boolean(args.skip_noise);

    const collected = [];
    let cursorBefore = beforeArg;
    let cursorAfter = afterArg;
    let hasMore = false;
    const maxPages = Math.ceil(totalLimit / 100);

    for (let page = 0; page < maxPages && collected.length < totalLimit; page++) {
      const batchSize = Math.min(100, totalLimit - collected.length);
      const qs = new URLSearchParams({ limit: String(batchSize) });
      if (cursorAfter) qs.set("after", cursorAfter);
      else if (cursorBefore) qs.set("before", cursorBefore);

      const batch = await discordRequest(env, "GET", `/channels/${targetId}/messages?${qs.toString()}`);
      if (!Array.isArray(batch) || !batch.length) {
        hasMore = false;
        break;
      }
      collected.push(...batch);
      if (batch.length < batchSize) {
        hasMore = false;
        break;
      }
      hasMore = true;
      if (cursorAfter) {
        cursorAfter = batch[0].id;
      } else {
        cursorBefore = batch[batch.length - 1].id;
      }
    }

    const byId = new Map();
    for (const m of collected) byId.set(m.id, m);
    const chronological = [...byId.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));

    const NOISE_RE = /^[\sㅋㅎㅇㄱㄴㄷㄹㅁㅂㅅㅈㅊㅌㅍㅠㅜㅡ!?.~^,;:'"()\[\]{}<>👍👌🙏🔥❤️😂🤣👏🙌✅✨🎉]+$/u;
    let filteredNoiseCount = 0;
    const normalized = [];
    for (const m of chronological) {
      const text = (m.content || "").trim();
      const atts = (m.attachments || []).map((a) => ({ filename: a.filename, url: a.url }));
      if (skipNoise && !atts.length && (!text || (text.length <= 6 && NOISE_RE.test(text)))) {
        filteredNoiseCount++;
        continue;
      }
      normalized.push({
        id: m.id,
        author: m.author?.global_name || m.author?.username || "unknown",
        timestamp: m.timestamp,
        content: m.content || "",
        attachments: atts,
      });
    }

    const oldestId = chronological.length ? chronological[0].id : null;
    const newestId = chronological.length ? chronological[chronological.length - 1].id : null;
    const baseMeta = {
      ok: true,
      target: targetLabel,
      target_id: targetId,
      target_mention: `<#${targetId}>`,
      fetched_count: chronological.length,
      message_count: normalized.length,
      filtered_noise_count: filteredNoiseCount,
      oldest_message_id: oldestId,
      newest_message_id: newestId,
      has_more: hasMore,
    };

    if (compact) {
      const lines = normalized.map((m) => {
        const ts = m.timestamp ? m.timestamp.slice(5, 16).replace("T", " ") : "";
        const attTag = m.attachments.length ? ` [📎 ${m.attachments.map((a) => a.filename).join(", ")}]` : "";
        const body = m.content.replace(/\s*\n\s*/g, " ⏎ ").trim();
        return `[${ts}] ${m.author} (${m.id}): ${body}${attTag}`;
      });
      return {
        ...baseMeta,
        format: "compact",
        transcript: lines.join("\n"),
      };
    }

    return { ...baseMeta, format: "json", messages: normalized };
  }

  if (name === "create_thread") {
    const res = await resolveChannel(env, args.category, args.channel);
    if (res.error) return res.error;
    const threadName = formatThreadName(args.thread_name);
    const thread = await discordRequest(env, "POST", `/channels/${res.channel.id}/threads`, {
      jsonBody: { name: threadName, type: CHANNEL_TYPE_PUBLIC_THREAD, auto_archive_duration: 10080 },
    });
    if (args.initial_message) {
      await discordRequest(env, "POST", `/channels/${thread.id}/messages`, {
        jsonBody: { content: String(args.initial_message).slice(0, 2000) },
      });
    }
    return {
      ok: true,
      channel: `${res.channel.category_name} / #${res.channel.name}`,
      thread_id: thread.id,
      thread_name: thread.name,
    };
  }

  if (name === "post_summary") {
    if (!args.user_prompt || !String(args.user_prompt).trim()) {
      return {
        ok: false,
        status: "missing_user_prompt",
        error: "`user_prompt`(사용자가 입력한 원본 채팅 요청)는 필수입니다. 글 상단 `<prompt>`에 기록할 수 있도록 사용자의 원본 요청을 `user_prompt`에 담아 다시 호출해 주세요.",
      };
    }
    const res = await resolveChannel(env, args.category, args.channel);
    if (res.error) return res.error;

    const postMode = args.post_mode || "thread_markdown";
    const basePath = `${res.channel.category_name} / #${res.channel.name}`;
    const desiredThread = formatThreadName(args.thread_name || args.title);

    let existingThread = null;
    if (!args.force_new_thread && args.thread_name && String(args.thread_name).trim()) {
      const { active } = await listChannelThreads(env, res.channel.id);
      const tRes = resolveNamedItem(args.thread_name, active);
      if (tRes.status === "matched") {
        const cand = tRes.matched;
        let isOrphanGhost = false;
        try {
          const me = await discordRequest(env, "GET", "/users/@me");
          if (cand.owner_id === me?.id) {
            try {
              await discordRequest(env, "GET", `/channels/${res.channel.id}/messages/${cand.id}`);
            } catch (e) {
              if (String(e?.message || "").includes("(404)")) isOrphanGhost = true;
            }
          }
        } catch {
          isOrphanGhost = false;
        }
        if (!isOrphanGhost) existingThread = cand;
      }
    }

    const targetPath = existingThread
      ? `${basePath} > 🧵 ${existingThread.name}`
      : postMode === "thread_markdown"
      ? `${basePath} > 🧵 ${desiredThread}`
      : basePath;

    const attRes = await resolveAttachments(args.attachments, args.full_markdown_report, args.title);
    if (attRes.error) return attRes.error;
    const resolvedAttachments = attRes.attachments;

    const mdChunks = buildMarkdownMessages(args, targetPath);

    if (args.dry_run) {
      return {
        ok: true,
        dry_run: true,
        target: targetPath,
        post_mode: postMode,
        format_used: args.body_markdown && String(args.body_markdown).trim() ? "freeform_markdown" : "structured_summary",
        will_create_thread: postMode === "thread_markdown" && !existingThread,
        chunk_count: mdChunks.length,
        attached_files: resolvedAttachments.map((a) => ({
          filename: a.filename,
          size_kb: Number((a.bytes.byteLength / 1024).toFixed(1)),
          content_type: a.contentType,
        })),
        preview_markdown: mdChunks,
      };
    }

    let destId = res.channel.id;
    const sentIds = [];

    if (postMode === "thread_markdown") {
      if (existingThread) {
        destId = existingThread.id;
      } else {
        const anchor = buildAnchorEmbed(args, botLabel, basePath);
        const anchorMsg = await discordRequest(env, "POST", `/channels/${res.channel.id}/messages`, {
          jsonBody: { embeds: [anchor] },
        });
        sentIds.push(anchorMsg.id);
        const newThread = await discordRequest(
          env,
          "POST",
          `/channels/${res.channel.id}/messages/${anchorMsg.id}/threads`,
          { jsonBody: { name: desiredThread, auto_archive_duration: 10080 } }
        );
        destId = newThread.id;
      }
    } else if (existingThread) {
      destId = existingThread.id;
    }

    let lastMsg = null;
    for (let i = 0; i < mdChunks.length; i++) {
      const isLast = i === mdChunks.length - 1;
      const msg = await discordRequest(env, "POST", `/channels/${destId}/messages`, {
        jsonBody: { content: mdChunks[i], flags: FLAG_SUPPRESS_EMBEDS },
        attachments: isLast ? resolvedAttachments : [],
      });
      sentIds.push(msg.id);
      lastMsg = msg;
    }

    const firstBodyMsgId = sentIds[postMode === "thread_markdown" && !existingThread ? 1 : 0] || sentIds[0];
    const messageUrl = `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${destId}/${firstBodyMsgId}`;
    const uploadedFiles = (lastMsg?.attachments || []).map((a) => ({
      filename: a.filename,
      url: a.url,
      size_bytes: a.size,
    }));

    return {
      ok: true,
      target: targetPath,
      post_mode: postMode,
      thread_id: destId,
      thread_mention: `<#${destId}>`,
      thread_url: `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${destId}`,
      message_ids: sentIds,
      message_url: messageUrl,
      chunk_count: mdChunks.length,
      attached_files: uploadedFiles,
    };
  }

  if (name === "upload_file") {
    if (!args.user_prompt || !String(args.user_prompt).trim()) {
      return {
        ok: false,
        status: "missing_user_prompt",
        error: "`user_prompt`(사용자가 입력한 원본 채팅 요청)는 필수입니다. 상단 `<prompt>`에 기록할 수 있도록 사용자의 원본 요청을 `user_prompt`에 담아 다시 호출해 주세요.",
      };
    }
    const res = await resolveChannel(env, args.category, args.channel);
    if (res.error) return res.error;

    const attRes = await resolveAttachments(args.attachments, null, "file");
    if (attRes.error) return attRes.error;
    if (!attRes.attachments.length) {
      return { ok: false, status: "no_attachments", error: "업로드할 파일이 비어 있습니다. content_text, content_base64, 또는 source_url을 제공해 주세요." };
    }

    let destId = res.channel.id;
    let targetPath = `${res.channel.category_name} / #${res.channel.name}`;
    if (args.thread_name && String(args.thread_name).trim()) {
      const { all } = await listChannelThreads(env, res.channel.id);
      const tRes = resolveNamedItem(args.thread_name, all);
      if (tRes.status !== "matched") {
        return {
          ok: false,
          status: tRes.status,
          error: tRes.message,
          available_threads: all.slice(0, 15).map((t) => t.name),
        };
      }
      destId = tRes.matched.id;
      targetPath += ` > 🧵 ${tRes.matched.name}`;
    }

    const origin = args.origin_ai || "Gemini";
    const cleanAuthor = isPlaceholderAuthor(args.author_name) ? origin : String(args.author_name).trim();
    const parts = [];
    const promptBlock = formatPromptBlock(args.user_prompt);
    if (promptBlock) parts.push(promptBlock);
    if (args.caption && String(args.caption).trim()) parts.push(sanitizeDiscordMath(String(args.caption).trim()));
    parts.push(`-# 📎 파일 공유 · ✍️ 작성자 : ${cleanAuthor} · AI: ${origin} · ${targetPath}`);
    const content = truncate(parts.join("\n\n"), MAX_MESSAGE_CONTENT);

    if (args.dry_run) {
      return {
        ok: true,
        dry_run: true,
        target: targetPath,
        attached_files: attRes.attachments.map((a) => ({
          filename: a.filename,
          size_kb: Number((a.bytes.byteLength / 1024).toFixed(1)),
          content_type: a.contentType,
        })),
        preview_caption: content,
      };
    }

    const msg = await discordRequest(env, "POST", `/channels/${destId}/messages`, {
      jsonBody: { content, flags: FLAG_SUPPRESS_EMBEDS },
      attachments: attRes.attachments,
    });
    const messageUrl = `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${destId}/${msg.id}`;
    const uploadedFiles = (msg.attachments || []).map((a) => ({
      filename: a.filename,
      url: a.url,
      size_bytes: a.size,
    }));

    return {
      ok: true,
      target: targetPath,
      message_id: msg.id,
      message_url: messageUrl,
      attached_files: uploadedFiles,
    };
  }

  if (name === "delete_target") {
    const res = await resolveChannel(env, args.category, args.channel);
    if (res.error) return res.error;
    const basePath = `${res.channel.category_name} / #${res.channel.name}`;
    const confirmed = Boolean(args.confirm);

    if (args.target_type === "thread") {
      let targetThread = null;
      if (args.thread_id && String(args.thread_id).trim()) {
        targetThread = await readChildThread(env, res.channel, args.thread_id);
        if (!targetThread) return { ok: false, status: "invalid_target", error: "지정한 채널의 스레드만 삭제할 수 있어요." };
      } else if (args.thread_name && String(args.thread_name).trim()) {
        const { all } = await listChannelThreads(env, res.channel.id);
        const tRes = resolveNamedItem(args.thread_name, all);
        if (tRes.status !== "matched") {
          return {
            ok: false,
            status: tRes.status,
            error: tRes.message,
            available_threads: all.slice(0, 15).map((t) => ({ id: t.id, name: t.name, mention: `<#${t.id}>` })),
          };
        }
        targetThread = tRes.matched;
      } else {
        return { ok: false, status: "missing_target", error: "target_type='thread'일 때는 thread_name 또는 thread_id가 필요합니다." };
      }

      const preview = {
        target_type: "thread",
        channel: basePath,
        thread_id: targetThread.id,
        thread_name: targetThread.name,
        thread_mention: `<#${targetThread.id}>`,
      };
      const tokenKey = `thread:${targetThread.id}`;
      const tokenOk = confirmed && (await verifyDeleteToken(env, tokenKey, args.confirmation_token));
      if (!tokenOk) {
        const token = await makeDeleteToken(env, tokenKey);
        return {
          ok: true,
          dry_run: true,
          requires_user_approval: true,
          confirmation_token: token,
          expires_in_minutes: 10,
          message: confirmed
            ? "유효한 1회용 confirmation_token이 없어 삭제를 차단했습니다. 아래 대상을 사용자에게 보여주고 승인을 받은 뒤 새 토큰으로 다시 요청해 주세요."
            : "2단계 삭제 잠금 활성화: 여기서 멈추고 사용자에게 삭제 대상을 보여준 뒤 승인('응'/'삭제해줘')을 받으면 다음 턴에 confirm=true와 confirmation_token을 함께 전달해 주세요.",
          next_step_instruction:
            "STOP HERE. Do NOT call delete_target again in this turn. Show `will_delete` to the user and wait for their explicit approval reply before calling with confirm=true + confirmation_token.",
          will_delete: preview,
        };
      }

      await discordRequest(env, "DELETE", `/channels/${targetThread.id}`);
      let deletedAnchor = false;
      try {
        await discordRequest(env, "DELETE", `/channels/${res.channel.id}/messages/${targetThread.id}`);
        deletedAnchor = true;
      } catch {
        deletedAnchor = false;
      }
      return {
        ok: true,
        deleted: true,
        deleted_anchor_message: deletedAnchor,
        ...preview,
      };
    }

    if (args.target_type === "message") {
      if (!args.message_id || !String(args.message_id).trim()) {
        return { ok: false, status: "missing_target", error: "target_type='message'일 때는 message_id가 필요합니다." };
      }
      let destId = res.channel.id;
      let targetPath = basePath;
      if (args.thread_name && String(args.thread_name).trim()) {
        const { all } = await listChannelThreads(env, res.channel.id);
        const tRes = resolveNamedItem(args.thread_name, all);
        if (tRes.status !== "matched") {
          return {
            ok: false,
            status: tRes.status,
            error: tRes.message,
            available_threads: all.slice(0, 15).map((t) => ({ id: t.id, name: t.name, mention: `<#${t.id}>` })),
          };
        }
        destId = tRes.matched.id;
        targetPath += ` > 🧵 ${tRes.matched.name}`;
      }
      const msgId = String(args.message_id).trim();
      if (!/^\d{1,20}$/.test(msgId)) return { ok: false, status: "invalid_target", error: "올바른 메시지 ID가 필요해요." };
      const preview = { target_type: "message", target: targetPath, message_id: msgId };
      const tokenKey = `message:${destId}:${msgId}`;
      const tokenOk = confirmed && (await verifyDeleteToken(env, tokenKey, args.confirmation_token));
      if (!tokenOk) {
        const token = await makeDeleteToken(env, tokenKey);
        return {
          ok: true,
          dry_run: true,
          requires_user_approval: true,
          confirmation_token: token,
          expires_in_minutes: 10,
          message: confirmed
            ? "유효한 1회용 confirmation_token이 없어 삭제를 차단했습니다. 아래 대상을 사용자에게 보여주고 승인을 받은 뒤 새 토큰으로 다시 요청해 주세요."
            : "2단계 삭제 잠금 활성화: 여기서 멈추고 사용자에게 삭제 대상을 보여준 뒤 승인('응'/'삭제해줘')을 받으면 다음 턴에 confirm=true와 confirmation_token을 함께 전달해 주세요.",
          next_step_instruction:
            "STOP HERE. Do NOT call delete_target again in this turn. Show `will_delete` to the user and wait for their explicit approval reply before calling with confirm=true + confirmation_token.",
          will_delete: preview,
        };
      }
      await discordRequest(env, "DELETE", `/channels/${destId}/messages/${msgId}`);
      return { ok: true, deleted: true, ...preview };
    }

    return { ok: false, status: "invalid_target_type", error: "target_type은 'thread' 또는 'message'여야 합니다." };
  }

  if (name === "edit_message") {
    const res = await resolveChannel(env, args.category, args.channel);
    if (res.error) return res.error;
    let destId = res.channel.id;
    let targetPath = `${res.channel.category_name} / #${res.channel.name}`;

    if (args.thread_id && String(args.thread_id).trim()) {
      const targetThread = await readChildThread(env, res.channel, args.thread_id);
      if (!targetThread) return { ok: false, status: "invalid_target", error: "지정한 채널의 스레드만 수정할 수 있어요." };
      destId = targetThread.id;
      targetPath += ` > 🧵 ${destId}`;
    } else if (args.thread_name && String(args.thread_name).trim()) {
      const { all } = await listChannelThreads(env, res.channel.id);
      const tRes = resolveNamedItem(args.thread_name, all);
      if (tRes.status !== "matched") {
        return {
          ok: false,
          status: tRes.status,
          error: tRes.message,
          available_threads: all.slice(0, 15).map((t) => ({ id: t.id, name: t.name, mention: `<#${t.id}>` })),
        };
      }
      destId = tRes.matched.id;
      targetPath += ` > 🧵 ${tRes.matched.name}`;
    }

    const hasContent = args.new_content !== undefined && args.new_content !== null && String(args.new_content).trim() !== "";
    const hasRename = Boolean(args.new_thread_name && String(args.new_thread_name).trim());
    if (hasRename && destId === res.channel.id) {
      return { ok: false, status: "invalid_target", error: "이름을 바꿀 스레드를 지정해 주세요." };
    }
    if (!hasContent && !hasRename) {
      return { ok: false, status: "nothing_to_edit", error: "new_content 또는 new_thread_name 중 하나 이상을 입력해 주세요." };
    }
    if (hasContent && (!args.message_id || !String(args.message_id).trim())) {
      return { ok: false, status: "missing_message_id", error: "메시지를 수정하려면 message_id가 필요합니다." };
    }
    if (hasContent && !/^\d{1,20}$/.test(String(args.message_id).trim())) {
      return { ok: false, status: "invalid_target", error: "올바른 메시지 ID가 필요해요." };
    }

    const nextContent = hasContent ? truncate(sanitizeDiscordMath(String(args.new_content).trim()), MAX_MESSAGE_CONTENT) : null;
    const nextThreadName = hasRename ? truncate(String(args.new_thread_name).trim(), 100) : null;

    if (args.dry_run) {
      return {
        ok: true,
        dry_run: true,
        target: targetPath,
        message_id: args.message_id || null,
        preview_content: nextContent,
        new_thread_name: nextThreadName,
      };
    }

    const result = { ok: true, target: targetPath, thread_id: destId, thread_mention: `<#${destId}>` };
    if (hasContent) {
      const msgId = String(args.message_id).trim();
      const updated = await discordRequest(env, "PATCH", `/channels/${destId}/messages/${msgId}`, {
        jsonBody: { content: nextContent, flags: FLAG_SUPPRESS_EMBEDS },
      });
      result.edited_message_id = updated.id;
      result.message_url = `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${destId}/${updated.id}`;
    }
    if (hasRename) {
      const renamed = await discordRequest(env, "PATCH", `/channels/${destId}`, {
        jsonBody: { name: nextThreadName },
      });
      result.renamed_thread = renamed.name;
    }
    return result;
  }

  if (name === "read_attachment") {
    let fileUrl = args.attachment_url ? String(args.attachment_url).trim() : "";
    let filename = args.filename ? String(args.filename).trim() : "";
    let targetLabel = fileUrl ? "direct_url" : "";
    let sourceMessageId = args.message_id ? String(args.message_id).trim() : null;

    if (!fileUrl) {
      if (!args.channel || !String(args.channel).trim()) {
        return { ok: false, status: "missing_target", error: "channel 또는 attachment_url 중 하나를 지정해 주세요." };
      }
      const res = await resolveChannel(env, args.category, args.channel);
      if (res.error) return res.error;
      let destId = res.channel.id;
      targetLabel = `${res.channel.category_name} / #${res.channel.name}`;

      if (args.thread_name && String(args.thread_name).trim()) {
        const { all } = await listChannelThreads(env, res.channel.id);
        const tRes = resolveNamedItem(args.thread_name, all);
        if (tRes.status !== "matched") {
          return {
            ok: false,
            status: tRes.status,
            error: tRes.message,
            available_threads: all.slice(0, 15).map((t) => ({ id: t.id, name: t.name, mention: `<#${t.id}>` })),
          };
        }
        destId = tRes.matched.id;
        targetLabel += ` > 🧵 ${tRes.matched.name}`;
      }

      let msgs = [];
      if (sourceMessageId) {
        const m = await discordRequest(env, "GET", `/channels/${destId}/messages/${sourceMessageId}`);
        msgs = m ? [m] : [];
      } else {
        msgs = await discordRequest(env, "GET", `/channels/${destId}/messages?limit=50`);
      }

      const allAtts = [];
      for (const m of msgs) {
        for (const a of m.attachments || []) {
          allAtts.push({ message_id: m.id, filename: a.filename, url: a.url, size: a.size });
        }
      }
      if (!allAtts.length) {
        return { ok: false, status: "no_attachments", target: targetLabel, error: "해당 채널/스레드의 최근 메시지에서 첨부파일을 찾지 못했습니다." };
      }

      let picked = allAtts[0];
      if (filename) {
        const q = filename.toLowerCase();
        const exact = allAtts.find((a) => a.filename.toLowerCase() === q);
        const partial = allAtts.find((a) => a.filename.toLowerCase().includes(q));
        picked = exact || partial || null;
        if (!picked) {
          return {
            ok: false,
            status: "not_found",
            target: targetLabel,
            error: `'${filename}' 첨부파일을 찾지 못했습니다.`,
            available_attachments: allAtts.slice(0, 20).map((a) => ({
              message_id: a.message_id,
              filename: a.filename,
              size_kb: Number(((a.size || 0) / 1024).toFixed(1)),
            })),
          };
        }
      }
      fileUrl = picked.url;
      filename = picked.filename;
      sourceMessageId = picked.message_id;
    } else if (!filename) {
      try {
        const u = new URL(fileUrl);
        filename = decodeURIComponent(u.pathname.split("/").pop() || "attachment");
      } catch {
        filename = "attachment";
      }
    }

    const resp = await fetch(fileUrl);
    if (!resp.ok) {
      return { ok: false, status: "fetch_failed", filename, error: `첨부파일 다운로드 실패 (${resp.status})` };
    }
    const contentLength = Number(resp.headers.get("content-length") || 0);
    if (contentLength > MAX_DISCORD_FILE_BYTES) {
      return { ok: false, status: "file_too_large", filename, size_bytes: contentLength, error: "9.5 MB를 초과하는 첨부파일은 Worker에서 직접 읽을 수 없습니다." };
    }
    const buf = await resp.arrayBuffer();
    if (buf.byteLength > MAX_DISCORD_FILE_BYTES) {
      return { ok: false, status: "file_too_large", filename, size_bytes: buf.byteLength, error: "9.5 MB를 초과하는 첨부파일은 Worker에서 직접 읽을 수 없습니다." };
    }

    const bytes = new Uint8Array(buf);
    const extracted = await extractAttachmentText(filename, bytes);

    // Native MCP image content block so Vision-capable AIs can inspect Discord images directly
    if (extracted.is_image) {
      const meta = {
        ok: true,
        target: targetLabel,
        message_id: sourceMessageId,
        filename,
        size_kb: Number((buf.byteLength / 1024).toFixed(1)),
        format: extracted.format,
        mime_type: extracted.mime_type,
      };
      return {
        _mcp_content: [
          { type: "text", text: JSON.stringify(meta, null, 2) },
          { type: "image", data: extracted.base64, mimeType: extracted.mime_type },
        ],
      };
    }

    const fullText = extracted.text || "";
    const offset = Math.max(0, Number(args.offset || 0));
    const maxChars = Math.min(Math.max(Number(args.max_chars || 15000), 500), 30000);
    const slice = fullText.slice(offset, offset + maxChars);
    const hasMore = offset + maxChars < fullText.length;

    return {
      ok: !extracted.unsupported && !extracted.encrypted,
      target: targetLabel,
      message_id: sourceMessageId,
      filename,
      size_kb: Number((buf.byteLength / 1024).toFixed(1)),
      format: extracted.format,
      section_count: extracted.section_count,
      extracted_from: extracted.extracted_from,
      note: extracted.note,
      total_chars: fullText.length,
      offset,
      returned_chars: slice.length,
      has_more: hasMore,
      next_offset: hasMore ? offset + maxChars : null,
      text: slice,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

// ---------------- MCP JSON-RPC 2.0 Handler ----------------

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function checkAuth(request, env) {
  if (!env.MAKESTH_API_KEY) return true;
  const auth = request.headers.get("Authorization") || "";
  if (auth === `Bearer ${env.MAKESTH_API_KEY}`) return true;
  const url = new URL(request.url);
  return url.searchParams.get("key") === env.MAKESTH_API_KEY;
}

function isWorkspaceAdmin(request, env) {
  const key = env.MAKESTH_ADMIN_KEY;
  return typeof key === "string" && !!key.trim() && key !== env.MAKESTH_API_KEY &&
    request.headers.get("Authorization") === `Bearer ${key}`;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return jsonResponse({
        ok: true,
        service: "makesth-remote-mcp",
        mcp_endpoint: `${url.origin}/mcp`,
        configured: Boolean(env.DISCORD_BOT_TOKEN && env.DISCORD_GUILD_ID),
      });
    }

    if (url.pathname !== "/mcp") {
      return jsonResponse({ error: "Not found. Use POST /mcp" }, 404);
    }

    const admin = isWorkspaceAdmin(request, env);
    if (!admin && !checkAuth(request, env)) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Use POST /mcp for MCP Streamable HTTP" }, 405);
    }

    let rpc;
    try {
      rpc = await request.json();
    } catch {
      return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }

    const { id, method, params } = rpc || {};

    if (method === "notifications/initialized") {
      return new Response(null, { status: 202, headers: CORS_HEADERS });
    }

    try {
      if (method === "initialize") {
        return jsonResponse({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "makesth", version: "0.3.0" },
          },
        });
      }

      if (method === "ping") {
        return jsonResponse({ jsonrpc: "2.0", id, result: {} });
      }

      if (method === "tools/list") {
        return jsonResponse({ jsonrpc: "2.0", id, result: { tools: admin ? [...TOOLS, ...workspaceTools] : TOOLS } });
      }

      if (method === "tools/call") {
        if (workspaceTools.some(t => t.name === params?.name)) {
          if (!admin) return jsonResponse({ error: "Workspace administrator credentials required" }, 403);
          const args = params?.arguments ?? {};
          const data = await runWorkspace(env, params.name, args, discordRequest);
          return jsonResponse({
            jsonrpc: "2.0", id,
            result: { isError: !data.ok, content: [{ type: "text", text: JSON.stringify(data) }] },
          });
        }
        const urlUser = url.searchParams.get("user") || request.headers.get("X-Makesth-User") || "";
        const callArgs = { ...(params?.arguments || {}) };
        // Priority: 1) real ?user=<name> in URL -> 2) AI-provided real author_name -> 3) AI app name (origin_ai)
        if (!isPlaceholderAuthor(urlUser)) {
          callArgs.author_name = urlUser.trim();
        } else if (isPlaceholderAuthor(callArgs.author_name)) {
          callArgs.author_name = callArgs.origin_ai || "Gemini";
        }
        const result = await executeTool(env, params?.name, callArgs);
        if (result && Array.isArray(result._mcp_content)) {
          return jsonResponse({
            jsonrpc: "2.0",
            id,
            result: { content: result._mcp_content },
          });
        }
        return jsonResponse({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          },
        });
      }

      return jsonResponse({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ ok: false, error: String(err?.message || err) }) }],
        },
      });
    }
  },
};
