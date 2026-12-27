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
 */

const DISCORD_API_BASE = "https://discord.com/api/v10";
const CHANNEL_TYPE_CATEGORY = 4;
const CHANNEL_TYPE_PUBLIC_THREAD = 11;
const READABLE_CHANNEL_TYPES = new Set([0, 5, 15]);
const FLAG_SUPPRESS_EMBEDS = 1 << 2;
const MAX_MESSAGE_CONTENT = 1950;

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

function buildMarkdownMessages(args, targetPath) {
  const origin = args.origin_ai || "Gemini";
  const cleanAuthor = isPlaceholderAuthor(args.author_name) ? origin : String(args.author_name).trim();
  const footerLine = `-# ✍️ 작성자 : ${cleanAuthor} · AI: ${origin} · ${targetPath}`;
  const promptBlock = formatPromptBlock(args.user_prompt);

  // Freeform Markdown mode: preserves natural prose, tutorials, code blocks, or concise replies
  if (args.body_markdown && String(args.body_markdown).trim()) {
    const parts = [];
    if (promptBlock) parts.push(promptBlock);
    parts.push(String(args.body_markdown).trim());
    if (Array.isArray(args.sources) && args.sources.length) {
      const lines = args.sources.map((s, i) => {
        const safeTitle = String(s.title || "출처").replace(/\[/g, "(").replace(/\]/g, ")");
        const note = s.note ? ` — ${s.note}` : "";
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
  parts.push(`## ${badge} | ${args.title}`, `> ${String(args.tldr || "").trim()}`);

  if (Array.isArray(args.key_points) && args.key_points.length) {
    parts.push("### 📌 핵심 포인트\n" + args.key_points.map((x) => `- ${String(x).trim()}`).join("\n"));
  }
  if (Array.isArray(args.decisions) && args.decisions.length) {
    parts.push("### 🎯 결정 사항\n" + args.decisions.map((x) => `- ${String(x).trim()}`).join("\n"));
  }
  if (Array.isArray(args.action_items) && args.action_items.length) {
    parts.push("### ✅ 다음 할 일\n" + args.action_items.map((x) => `- [ ] ${String(x).trim()}`).join("\n"));
  }
  if (Array.isArray(args.sources) && args.sources.length) {
    const lines = args.sources.map((s, i) => {
      const safeTitle = String(s.title || "출처").replace(/\[/g, "(").replace(/\]/g, ")");
      const note = s.note ? ` — ${s.note}` : "";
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

  const previewText =
    (args.tldr && String(args.tldr).trim()) ||
    String(args.body_markdown || "").trim().split("\n").find((l) => l.trim()) ||
    args.title;

  return {
    author: { name: truncate(`${botLabel} · ${badge}`, 256) },
    title: truncate(args.title, 256),
    description: truncate(`> ${previewText}\n\n🧵 **상세 정리 및 출처는 아래 스레드에서 확인하세요.**`, 4096),
    color,
    footer: { text: truncate(`${metaLine}  |  ${args.origin_ai || "Gemini"}  |  ${targetPath}`, 2048) },
    timestamp: new Date().toISOString(),
  };
}

// ---------------- Discord REST v10 ----------------

async function discordRequest(env, method, path, { jsonBody, attachment } = {}) {
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID) {
    throw new Error("Cloudflare Workers Variables에 DISCORD_BOT_TOKEN과 DISCORD_GUILD_ID를 설정해 주세요.");
  }
  const url = `${DISCORD_API_BASE}${path}`;
  const headers = {
    Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
    "User-Agent": "DiscordBot (https://discord.com, 0.2.0)",
  };

  let body;
  if (attachment) {
    const form = new FormData();
    form.append("payload_json", JSON.stringify(jsonBody || {}));
    const blob = new Blob([attachment.content], { type: "text/markdown; charset=utf-8" });
    form.append("files[0]", blob, attachment.filename);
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
      throw new Error(`Discord API error (${resp.status}): ${text}`);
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
    description: "Read recent messages from a Discord channel or a named thread inside it.",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional Discord category name" },
        channel: { type: "string", description: "Discord channel name (e.g. '자료실', '토론')" },
        thread_name: { type: "string", description: "Optional thread name inside the channel" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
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
      "Post to Discord using Thread-First Native Markdown (default) with optional .md attachment. Supports TWO styles: (1) Structured summary (tldr + key_points/decisions/action_items) for meeting recaps & research digests; (2) Freeform Markdown (`body_markdown`) for guides, tutorials, nuanced feedback/critiques, narrative reasoning, code blocks, or short thread replies where natural flow communicates better than rigid bullet templates.",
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
          description: "Optional freeform Markdown body. When provided, skips rigid key_points/decisions/action_items headings and posts natural Markdown directly (still auto-chunked < 2,000 chars with source citations & author footer). Prefer this for guides, essay-style feedback, code examples, or brief replies.",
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
        theme: { type: "string", enum: ["summary", "research", "decision", "alert"], default: "summary" },
        author_name: {
          type: "string",
          description: "REQUIRED. Put the current user's name/nickname from your account/profile context or chat (e.g. '김규민', '030'). NEVER pass placeholders like 'username' or 'user'. If the user's name is unknown, pass your AI app name (e.g. 'Gemini', 'ChatGPT', 'Claude'). Note: if the teammate configured ?user=<name> in their MCP URL, the server automatically prioritizes that URL username.",
        },
        origin_ai: { type: "string", default: "Gemini" },
        post_mode: { type: "string", enum: ["thread_markdown", "markdown"], default: "thread_markdown" },
        thread_name: { type: "string", description: "Existing thread to reply to, or name for a new thread" },
        full_markdown_report: { type: "string", description: "Optional long Markdown report/tables attached as .md" },
      },
      required: ["channel", "title", "user_prompt", "author_name"],
    },
  },
];

// ---------------- Tool Execution ----------------

async function executeTool(env, name, args = {}) {
  const botLabel = env.MAKESTH_BOT_LABEL || "makesth · AI Research & Summary";

  if (name === "list_channels") {
    const raw = await discordRequest(env, "GET", `/guilds/${env.DISCORD_GUILD_ID}/channels`);
    const { categories, channels } = organizeChannels(raw);
    const grouped = categories.map((cat) => ({
      category_name: cat.name,
      channels: channels.filter((c) => c.parent_id === cat.id).map((c) => ({ id: c.id, name: c.name })),
    }));
    const uncategorized = channels.filter((c) => !c.parent_id).map((c) => ({ id: c.id, name: c.name }));
    if (uncategorized.length) {
      grouped.unshift({ category_name: "(카테고리 없음)", channels: uncategorized });
    }
    return { ok: true, categories: grouped };
  }

  if (name === "list_threads") {
    const res = await resolveChannel(env, args.category, args.channel);
    if (res.error) return res.error;
    const { active, archived } = await listChannelThreads(env, res.channel.id);
    return {
      ok: true,
      channel: `${res.channel.category_name} / #${res.channel.name}`,
      active_threads: active.map((t) => ({ id: t.id, name: t.name })),
      archived_threads: archived.map((t) => ({ id: t.id, name: t.name })),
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

    const limit = Math.min(Math.max(Number(args.limit || 50), 1), 100);
    const rawMsgs = await discordRequest(env, "GET", `/channels/${targetId}/messages?limit=${limit}`);
    const messages = rawMsgs.reverse().map((m) => ({
      id: m.id,
      author: m.author?.global_name || m.author?.username || "unknown",
      timestamp: m.timestamp,
      content: m.content || "",
      attachments: (m.attachments || []).map((a) => ({ filename: a.filename, url: a.url })),
    }));
    return { ok: true, target: targetLabel, message_count: messages.length, messages };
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
    const res = await resolveChannel(env, args.category, args.channel);
    if (res.error) return res.error;

    const postMode = args.post_mode || "thread_markdown";
    const basePath = `${res.channel.category_name} / #${res.channel.name}`;
    const desiredThread = formatThreadName(args.thread_name || args.title);

    let existingThread = null;
    if (args.thread_name && String(args.thread_name).trim()) {
      const { all } = await listChannelThreads(env, res.channel.id);
      const tRes = resolveNamedItem(args.thread_name, all);
      if (tRes.status === "matched") existingThread = tRes.matched;
    }

    const targetPath = existingThread
      ? `${basePath} > 🧵 ${existingThread.name}`
      : postMode === "thread_markdown"
      ? `${basePath} > 🧵 ${desiredThread}`
      : basePath;

    const mdChunks = buildMarkdownMessages(args, targetPath);
    let attachment = null;
    if (args.full_markdown_report && String(args.full_markdown_report).trim()) {
      const slug =
        String(args.title || "report")
          .slice(0, 40)
          .replace(/[^\p{L}\p{N}_-]+/gu, "_")
          .replace(/^_+|_+$/g, "") || "report";
      attachment = { filename: `${slug}.md`, content: String(args.full_markdown_report).trim() };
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

    for (let i = 0; i < mdChunks.length; i++) {
      const isLast = i === mdChunks.length - 1;
      const msg = await discordRequest(env, "POST", `/channels/${destId}/messages`, {
        jsonBody: { content: mdChunks[i], flags: FLAG_SUPPRESS_EMBEDS },
        attachment: isLast ? attachment : null,
      });
      sentIds.push(msg.id);
    }

    return {
      ok: true,
      target: targetPath,
      post_mode: postMode,
      message_ids: sentIds,
      chunk_count: mdChunks.length,
      attached_markdown: attachment ? attachment.filename : null,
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

    if (!checkAuth(request, env)) {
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
            serverInfo: { name: "makesth", version: "0.2.0" },
          },
        });
      }

      if (method === "ping") {
        return jsonResponse({ jsonrpc: "2.0", id, result: {} });
      }

      if (method === "tools/list") {
        return jsonResponse({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      }

      if (method === "tools/call") {
        const urlUser = url.searchParams.get("user") || request.headers.get("X-Makesth-User") || "";
        const callArgs = { ...(params?.arguments || {}) };
        // Priority: 1) real ?user=<name> in URL -> 2) AI-provided real author_name -> 3) AI app name (origin_ai)
        if (!isPlaceholderAuthor(urlUser)) {
          callArgs.author_name = urlUser.trim();
        } else if (isPlaceholderAuthor(callArgs.author_name)) {
          callArgs.author_name = callArgs.origin_ai || "Gemini";
        }
        const result = await executeTool(env, params?.name, callArgs);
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
