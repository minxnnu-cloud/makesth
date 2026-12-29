// Only create categories and child text channels in the configured guild.
// Reads and writes share a strict, parent-scoped plan. Never infer a target by fuzzy matching.
const CATEGORY = 4, TEXT = 0, MAX_CHILDREN = 50;
const ADMIN = 8n, MANAGE = 16n, VIEW = 1024n, REQUIRED = MANAGE | VIEW;
const nameSchema = { type: "string", minLength: 1, maxLength: 100 };
const previewSchema = { type: "boolean", default: true, description: "Preview only unless explicitly false. Verify names and permission scope before creating." };

function tool(name, description, properties, required = []) {
  return {
    name, description,
    annotations: { readOnlyHint: name === "check_permissions", destructiveHint: false, openWorldHint: true },
    inputSchema: { type: "object", properties, required, additionalProperties: false },
  };
}

export const workspaceTools = [
  tool("check_permissions", "Read the Discord bot's server permissions and, optionally, effective permissions under one exact category. No changes.", { category: nameSchema }),
  tool("create_category", "Preview or create one Discord category. Reuse an exact existing category. Never change permissions.", { category: nameSchema, dry_run: previewSchema }, ["category"]),
  tool("create_channel", "Preview or create one text channel under an existing exact category. Reuse a matching child.", { category: nameSchema, channel: nameSchema, dry_run: previewSchema }, ["category", "channel"]),
  tool("create_workspace", "Preview a category and 1–50 text channels. Only dry_run=false creates missing items. After partial completion inspect pending items and repeat the same request to resume.", {
    category: nameSchema, channels: { type: "array", minItems: 1, maxItems: MAX_CHILDREN, items: nameSchema, uniqueItems: true }, dry_run: previewSchema,
  }, ["category", "channels"]),
];
const writes = new Set();

class WorkspaceError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function normalize(value, type) {
  const trimmed = value.normalize("NFC").trim();
  return type === TEXT ? trimmed.toLowerCase().replace(/\s+/gu, "-") : trimmed;
}

function target(raw, type) {
  if (typeof raw !== "string" || /[\/\\\p{Cc}\p{Cs}]/u.test(raw)) {
    throw new WorkspaceError("invalid_input", "이름에는 제어 문자나 슬래시를 사용할 수 없어요.");
  }
  const name = normalize(raw, type);
  if (!name || name.length > 100) throw new WorkspaceError("invalid_input", "이름은 UTF-16 기준 1~100자로 입력해 주세요.");
  return { id: null, name, type, parent_id: null, action: "create" };
}

function plan(name, args) {
  const spec = workspaceTools.find(t => t.name === name);
  if (!spec || Object.keys(args).some(k => !Object.hasOwn(spec.inputSchema.properties, k)) ||
      (args.dry_run !== undefined && typeof args.dry_run !== "boolean")) {
    throw new WorkspaceError("invalid_input", "도구 인수와 dry_run의 불리언 형식을 확인해 주세요.");
  }
  const category = target(args.category, CATEGORY);
  const names = name === "create_category" ? [] : name === "create_channel" ? [args.channel] : args.channels;
  if (!Array.isArray(names) || (name !== "create_category" && names.length === 0) || names.length > MAX_CHILDREN) {
    throw new WorkspaceError("invalid_input", "채널 이름 1~50개를 입력해 주세요.");
  }
  const channels = names.map(value => target(value, TEXT));
  if (new Set(channels.map(ch => ch.name)).size !== channels.length) {
    throw new WorkspaceError("invalid_input", "중복된 채널 이름이 있어요.");
  }
  return { category, channels };
}

async function readPermissions(guild, get) {
  const bot = await get("/users/@me");
  const member = await get("/guilds/" + guild + "/members/" + bot.id);
  const roles = new Map((await get("/guilds/" + guild + "/roles")).map(r => [r.id, BigInt(r.permissions)]));
  const assigned = new Set(member.roles);
  assigned.delete(guild);
  let bits = roles.get(guild);
  for (const id of assigned) bits |= roles.get(id);
  const administrator = !!(bits & ADMIN);
  const canCreate = administrator || (bits & REQUIRED) === REQUIRED;
  const info = {
    guild_id: guild, bot_id: bot.id, administrator, manage_channels: administrator || !!(bits & MANAGE),
    view_channel: administrator || !!(bits & VIEW), can_create_category: canCreate,
  };
  function under(parent) {
    if (!parent || administrator || !canCreate) return canCreate;
    let mask = bits;
    for (const [type, ids] of [[0, new Set([guild])], [0, assigned], [1, new Set([bot.id])]]) {
      let deny = 0n, allow = 0n;
      for (const ow of parent.permission_overwrites || []) {
        if (Number(ow.type) !== type || !ids.has(ow.id)) continue;
        deny |= BigInt(ow.deny ?? 0);
        allow |= BigInt(ow.allow ?? 0);
      }
      mask = (mask & ~deny) | allow;
    }
    return (mask & REQUIRED) === REQUIRED;
  }
  return { info, under };
}

function match(item, rows, guild, parentId = null) {
  item.parent_id = parentId;
  const key = normalize(item.name, item.type).toLowerCase();
  const matches = rows.filter(c => (c.parent_id ?? null) === parentId &&
    normalize(c.name, item.type).toLowerCase() === key);
  const found = matches[0];
  if (matches.length > 1 || (found && (found.type !== item.type || !found.id)) ||
      (item.id && found?.id !== item.id)) {
    throw new WorkspaceError("conflict", "같은 이름의 항목이 여러 개이거나 형식·위치·ID가 달라요. " + item.name);
  }
  if (found) {
    if (item.action === "create") item.action = item.id ? "created" : "reuse";
    item.id = found.id;
    item.name = found.name;
    if (item.type === TEXT) {
      item.url = "https://discord.com/channels/" + guild + "/" + item.id;
      item.mention = "<#" + item.id + ">";
    }
  }
  return found;
}

function inspect(rows, result, permissions, requireParent) {
  const parent = match(result.category, rows, result.guild_id);
  if (!parent && requireParent) throw new WorkspaceError("not_found", "목록에서 정확히 일치하는 카테고리를 찾지 못했어요.");
  const children = parent ? rows.filter(c => c.parent_id === parent.id) : [];
  for (const item of result.channels) match(item, children, result.guild_id, parent?.id ?? null);
  const needed = result.channels.filter(c => c.action === "create").length;
  if (children.length + needed > MAX_CHILDREN) throw new WorkspaceError("conflict", "카테고리당 최대 채널 수인 50개를 초과해요.");
  if ((!parent || needed) && !permissions.under(parent)) throw new WorkspaceError("forbidden", "서버 및 카테고리의 채널 보기·관리 권한을 확인해 주세요.");
}

function failure(err) {
  if (err instanceof WorkspaceError) return { status: err.status, error: err.message };
  const status = err?.status === 403 ? "forbidden" : err?.status === 404 ? "not_found" : "failed";
  return { status, error: "Discord 요청 결과를 확인하지 못했어요. 채널 목록과 권한을 확인한 뒤 다시 미리 보세요." };
}

export async function runWorkspace(env, name, args, request) {
  const guild = env.DISCORD_GUILD_ID;
  const get = path => request(env, "GET", path);
  const path = "/guilds/" + guild + "/channels";
  const check = name === "check_permissions";
  const dry = args.dry_run !== false;
  const result = check ? { ok: false, category: null, can_create_channel: false }
    : { ok: false, guild_id: guild, dry_run: dry, category: null, channels: [] };
  let acquired = false, acknowledged = false;
  try {
    if (check) {
      if (Object.keys(args).some(k => k !== "category")) throw new WorkspaceError("invalid_input", "카테고리 이름만 지정할 수 있어요.");
      const cat = args.category == null ? null : target(args.category, CATEGORY);
      const perms = await readPermissions(guild, get);
      Object.assign(result, perms.info);
      const parent = cat ? match(cat, await get(path), guild) : null;
      if (cat && !parent) throw new WorkspaceError("not_found", "목록에서 카테고리를 찾지 못했어요.");
      return { ...result, ok: true, status: "completed", category: cat, can_create_channel: perms.under(parent) };
    }
    Object.assign(result, plan(name, args));
    if (!dry) {
      if (writes.has(guild)) throw new WorkspaceError("conflict", "이 서버의 다른 생성 요청이 진행 중이에요.");
      writes.add(guild);
      acquired = true;
    }
    const perms = await readPermissions(guild, get);
    let rows = await get(path);
    inspect(rows, result, perms, name === "create_channel");
    if (dry) return { ...result, ok: true, status: "preview" };
    for (const item of [result.category, ...result.channels]) {
      if (item.action !== "create") continue;
      const jsonBody = { name: item.name, type: item.type };
      if (item.type === TEXT) jsonBody.parent_id = result.category.id;
      const created = await request(env, "POST", path, { jsonBody });
      acknowledged = true;
      if (!created?.id || typeof created.id !== "string" || rows.some(c => c.id === created.id) ||
          created.type !== item.type || (created.parent_id ?? null) !== item.parent_id ||
          normalize(created.name, item.type).toLowerCase() !== item.name.toLowerCase()) {
        throw new WorkspaceError("failed", "생성 응답이 요청과 달라요. 채널 목록을 확인해 주세요.");
      }
      item.id = created.id;
      // Recheck the complete visible scope before using the new ID or advancing.
      rows = await get(path);
      inspect(rows, result, perms, true);
    }
    return { ...result, ok: true, status: "completed" };
  } catch (err) {
    Object.assign(result, failure(err));
    if (acknowledged) result.status = "partial";
    for (const item of [result.category, ...(result.channels || [])]) {
      if (item?.action === "create") item.action = "pending";
    }
    return result;
  } finally {
    if (acquired) writes.delete(guild);
  }
}
