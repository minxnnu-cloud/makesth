import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker/index.js";

const env = {
  DISCORD_GUILD_ID: "100", DISCORD_BOT_TOKEN: "mock-bot",
  MAKESTH_API_KEY: "ordinary", MAKESTH_ADMIN_KEY: "admin",
};
const legacy = [
  "list_channels", "list_threads", "read_messages", "create_thread", "post_summary",
  "upload_file", "delete_target", "edit_message", "read_attachment",
];
const category = "연구 자료", channel = "공지";
const plan = { category, channels: [channel, "토론"] };
const execute = { ...plan, dry_run: false };
const tools = {
  check_permissions: {}, create_category: { category },
  create_channel: { category, channel }, create_workspace: plan,
};
const parent = { id: "200", name: category, type: 4, parent_id: null };
const child = { id: "201", name: channel, type: 0, parent_id: parent.id };
const VIEW = 1024, MANAGE = 16, ADMIN = 8;
const inventory = "/guilds/100/channels";

function discord(t, channels = []) {
  const state = { channels, view: VIEW, role: MANAGE, posts: [], calls: [] };
  const unexpected = [];
  // Worker errors may be converted to MCP error results. Also check the mock independently.
  t.after(() => assert.deepEqual(unexpected, []));
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const req = new Request(url, options);
    const path = req.url.replace(/^https:\/\/discord\.com\/api\/v10/, "");
    const call = req.method + " " + path;
    state.calls.push(call);
    if (req.headers.get("Authorization") !== "Bot mock-bot") unexpected.push("bot auth");
    switch (call) {
      case "GET /users/@me": return Response.json({ id: "101", bot: true });
      case "GET /guilds/100/members/101": return Response.json({ roles: ["102"] });
      case "GET /guilds/100/roles": return Response.json([
        { id: "100", permissions: String(state.view) },
        { id: "102", permissions: String(state.role) },
        { id: "103", permissions: String(ADMIN) }, // Not assigned.
      ]);
      case "GET " + inventory: return Response.json(state.channels);
      case "POST " + inventory: {
        const body = await req.json();
        state.posts.push(body);
        if (state.fail === body.name) return Response.json({ message: "mock error" }, { status: 403 });
        const row = { id: String(300 + state.posts.length), parent_id: null, ...body };
        if (state.hidden !== body.name) state.channels.push(row);
        return Response.json(row, { status: 201 });
      }
      case "GET /channels/202": return Response.json({ ...state.target, guild_id: "100", id: "202" });
      default: unexpected.push(call); throw new Error("Unexpected Discord request: " + call);
    }
  });
  return state;
}

async function rpc(method, params, { key = "admin", query = "", config = env } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (key) headers.Authorization = "Bearer " + key;
  const res = await worker.fetch(new Request("https://example.invalid/mcp" + query, {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), config);
  if ([401, 403].includes(res.status)) return { error: res.status };
  assert.equal(res.status, 200);
  return res.json();
}

async function call(name, args, access) {
  const { error, result } = await rpc("tools/call", { name, arguments: args }, access);
  assert.equal(error, undefined);
  assert.equal(result.content[0].type, "text");
  return JSON.parse(result.content[0].text);
}

test("only an admin bearer can discover or invoke the workspace tools", async (t) => {
  const db = discord(t);
  const open = { ...env, MAKESTH_API_KEY: "" };
  for (const access of [
    { key: null, config: open }, { key: "ordinary" }, { key: null, query: "?key=ordinary&user=admin" },
    { key: null, query: "?key=admin&user=admin", config: open },
    { key: "admin", config: { ...open, MAKESTH_ADMIN_KEY: undefined } },
  ]) {
    const list = await rpc("tools/list", {}, access);
    assert.deepEqual(list.result.tools.map(tool => tool.name).sort(), legacy.toSorted());
    for (const [name, args] of Object.entries(tools)) {
      const reply = await rpc("tools/call", { name, arguments: args }, access);
      assert.ok(reply.error || reply.result.isError || JSON.parse(reply.result.content[0].text).ok === false, name);
    }
  }
  const list = await rpc("tools/list", {});
  assert.deepEqual(list.result.tools.map(tool => tool.name).sort(), [...legacy, ...Object.keys(tools)].sort());
  assert.deepEqual(db.calls, []);
});

test("each creation tool previews by default and create_channel needs an exact existing category", async (t) => {
  const db = discord(t);
  for (const name of ["create_category", "create_workspace", "create_channel"]) {
    if (name === "create_channel") {
      db.channels.push({ ...parent, name: category + " 2" });
      assert.equal((await call(name, { category, channel, dry_run: false })).status, "not_found");
      db.channels.push(parent);
    }
    const result = await call(name, tools[name]);
    assert.equal(result.ok, true);
    assert.equal(result.status, "preview");
    assert.equal(result.dry_run, true);
    assert.equal(result.category.action, name === "create_channel" ? "reuse" : "create");
    for (const item of result.channels) assert.equal(item.action, "create");
  }
  assert.deepEqual(db.posts, []);
});

test("the public endpoint and a missing or shared admin key do not expose management", async t => {
  const db = discord(t);
  for (const config of [
    { ...env, MAKESTH_API_KEY: "", MAKESTH_ADMIN_KEY: "" },
    { ...env, MAKESTH_API_KEY: "admin" },
  ]) {
    const result = await rpc("tools/list", {}, { config });
    assert.deepEqual(result.result.tools.map(tool => tool.name).sort(), legacy.slice().sort());
    const reply = await rpc("tools/call", { name: "create_workspace", arguments: execute }, { config });
    assert.ok(reply.error);
  }
  assert.deepEqual(db.calls, []);
});

test("message edits and deletions reject malformed IDs before dispatch", async t => {
  const db = discord(t, [parent, child]);
  const args = { category, channel, message_id: "not an id", target_type: "message", new_content: "수정" };
  for (const name of ["edit_message", "delete_target"]) {
    assert.equal((await call(name, args)).status, "invalid_target");
  }
  assert.ok(db.calls.every(call => call === "GET " + inventory));
});

test("invalid arguments, including falsy non-booleans, never create anything", async (t) => {
  const db = discord(t);
  for (const invalid of [
    { dry_run: "false" }, { dry_run: null }, { dry_run: 0 }, { category: "  " },
    { permission_overwrites: [] }, { channels: [] }, { channels: ["A B", "a-b"] }, { channels: ["ok", "bad/name"] },
    { channels: ["a".repeat(101)] }, { channels: Array.from({ length: 51 }, (_, i) => String(i)) },
  ]) {
    const result = await call("create_workspace", { ...execute, ...invalid });
    assert.equal(result.status, "invalid_input");
    assert.equal(result.ok, false);
  }
  assert.deepEqual(db.posts, []);
});

test("workspace writes a category first, verifies children and reuses all IDs on replay", async (t) => {
  const db = discord(t);
  const first = await call("create_workspace", execute);
  assert.equal(first.status, "completed");
  assert.equal(first.ok, true);
  assert.equal(first.dry_run, false);
  assert.equal(first.category.name, category);
  assert.equal(first.category.action, "created");
  const id = first.category.id;
  assert.equal(id, "301");
  assert.deepEqual(db.posts.map(p => [p.name, p.type, p.parent_id ?? null]), [
    [category, 4, null], [channel, 0, id], ["토론", 0, id],
  ]);
  assert.equal(db.calls.at(-1), "GET " + inventory);
  assert.deepEqual(first.channels.map(c => [c.name, c.parent_id, c.action]), [
    [channel, id, "created"], ["토론", id, "created"],
  ]);
  const again = await call("create_workspace", execute);
  assert.equal(again.status, "completed");
  assert.equal(again.category.action, "reuse");
  assert.deepEqual(again.channels.map(c => [c.id, c.action]), [["302", "reuse"], ["303", "reuse"]]);
  assert.equal(db.posts.length, 3);
});

test("standalone channel creation stays under the chosen category", async (t) => {
  const db = discord(t, [parent, child]);
  const created = await call("create_category", { category: "개발", dry_run: false });
  assert.equal(created.status, "completed");
  const result = await call("create_channel", { category: "개발", channel, dry_run: false });
  assert.equal(result.status, "completed");
  assert.equal(result.channels[0].parent_id, created.category.id);
  assert.equal(db.posts[1].parent_id, created.category.id);
  assert.equal(db.posts.length, 2);
});

test("readback reuses a decomposed category name while creating another child", async (t) => {
  const stored = { ...parent, name: category.normalize("NFD") };
  const db = discord(t, [stored, child]);
  const result = await call("create_workspace", execute);
  assert.equal(result.status, "completed");
  assert.equal(result.category.id, parent.id);
  assert.equal(result.category.name, stored.name);
  assert.deepEqual(result.channels.map(c => c.action), ["reuse", "created"]);
  assert.deepEqual(db.posts, [{ name: "토론", type: 0, parent_id: parent.id }]);
});

test("preflight checks every child for collisions and counts existing children toward 50", async (t) => {
  const db = discord(t, [parent, { ...child, name: "토론", type: 2 }]);
  assert.equal((await call("create_workspace", execute)).status, "conflict");
  db.channels = [parent, child, { ...child, id: "202" }];
  assert.equal((await call("create_workspace", execute)).status, "conflict");
  db.channels = [parent, child, ...Array.from({ length: 49 }, (_, i) =>
    ({ ...child, id: String(500 + i), name: "기존-" + i }))];
  assert.equal((await call("create_workspace", execute)).status, "conflict");
  assert.equal((await call("create_channel", { category, channel, dry_run: false })).status, "completed");
  assert.deepEqual(db.posts, []);
});

test("partial failure leaves completed work intact and retries only missing children", async (t) => {
  const db = discord(t);
  db.fail = "토론";
  const result = await call("create_workspace", execute);
  assert.equal(result.ok, false);
  assert.equal(result.status, "partial");
  assert.deepEqual(result.channels.map(c => c.action), ["created", "pending"]);
  db.fail = null;
  const recovered = await call("create_workspace", execute);
  assert.equal(recovered.status, "completed");
  assert.deepEqual(recovered.channels.map(c => c.action), ["reuse", "created"]);
  assert.deepEqual(db.posts.map(p => p.name), [category, channel, "토론", "토론"]);
});

test("a POST receipt alone cannot confirm a missing channel", async (t) => {
  const db = discord(t, [parent]);
  db.hidden = channel;
  const result = await call("create_channel", { category, channel, dry_run: false });
  assert.equal(result.ok, false);
  assert.equal(result.status, "partial");
  assert.equal(db.posts.length, 1);
  assert.equal(db.calls.at(-1), "GET " + inventory);
});

test("guild and parent each require view and manage, with member overrides and administrator bypass", async (t) => {
  const overrides = [];
  const db = discord(t, [{ ...parent, permission_overwrites: overrides }]);
  const create = () => call("create_channel", { category, channel, dry_run: false });
  for (const bit of [MANAGE, VIEW]) {
    db.view = 0;
    db.role = bit;
    const guild = await call("check_permissions", {});
    assert.equal(guild.can_create_category, false);
    assert.equal((await call("create_category", { category: "신규", dry_run: false })).status, "forbidden");
    db.view = VIEW;
    db.role = MANAGE;
    overrides.push({ id: "100", type: 0, deny: String(bit), allow: "0" });
    const scoped = await call("check_permissions", { category });
    assert.equal(scoped.can_create_category, true);
    assert.equal(scoped.can_create_channel, false);
    assert.equal((await create()).status, "forbidden");
    overrides.push({ id: "102", type: 0, deny: "0", allow: String(bit) });
    assert.equal((await call("check_permissions", { category })).can_create_channel, true);
    overrides.push({ id: "101", type: 1, deny: String(bit), allow: "0" });
    assert.equal((await create()).status, "forbidden");
    overrides.length = 0;
  }
  assert.deepEqual(db.posts, []);
  db.role = ADMIN;
  overrides.push({ id: "101", type: 1, deny: String(VIEW | MANAGE), allow: "0" });
  assert.equal((await call("check_permissions", { category })).can_create_channel, true);
  assert.equal((await create()).status, "completed");
  assert.equal(db.posts.length, 1);
});

test("legacy thread delete and rename reject nonthreads and unrelated threads without writes", async (t) => {
  const db = discord(t, [parent, child]);
  const ordinary = { key: "ordinary" };
  const args = { category, channel, thread_id: "202" };
  for (const target of [{ type: 0, parent_id: child.id }, { type: 11, parent_id: "999" }]) {
    db.target = { ...target, name: "다른 대상" };
    const deletion = await call("delete_target", { ...args, target_type: "thread" }, ordinary);
    assert.equal(deletion.ok, false);
    assert.equal(deletion.confirmation_token, undefined);
    const rename = await call("edit_message", { ...args, new_thread_name: "변경", dry_run: false }, ordinary);
    assert.equal(rename.ok, false);
  }
  const noThread = await call("edit_message", { category, channel, new_thread_name: "변경", dry_run: false }, ordinary);
  assert.equal(noThread.ok, false);
  db.target = { type: 11, parent_id: child.id, name: "대상" };
  const preview = await call("edit_message", { ...args, new_thread_name: "변경", dry_run: true }, ordinary);
  assert.equal(preview.ok, true);
  assert.ok(db.calls.every(c => c.startsWith("GET ")));
});
