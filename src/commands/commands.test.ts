/**
 * 斜杠命令的测试 —— 第 32 / 33 / 34 项 + 第 39.2 / 48 项的命令壳
 *
 * 第 34 项那套判断顺序是这里最容易写错的部分，所以正反两面都要验：
 * 该拦的拦住（不进模型），该放的放行（`/etc/hosts` 这类正常文本）。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const dataRoot = mkdtempSync(join(tmpdir(), "tide-cmd-data-"));
process.env["TIDE_DATA_DIR"] = dataRoot;

const { CommandRegistry } = await import("./commands.ts");
const { makeRewindCommand } = await import("./rewind.ts");
const { CheckpointStore, RewindScope } = await import("../checkpoint/checkpoint.ts");
const { Conversation } = await import("../core/conversation.ts");
const { createMessage } = await import("../core/message.ts");
const { PermissionMode } = await import("../core/port.ts");
const { TideError } = await import("../errors.ts");
const { normalizeSkillName } = await import("../skills/types.ts");

const workspaces: string[] = [];
function newWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-cmd-ws-"));
  workspaces.push(dir);
  return dir;
}

after(() => {
  for (const dir of [...workspaces, dataRoot]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不该让测试挂掉。
    }
  }
});

function registryWith(...names: string[]): InstanceType<typeof CommandRegistry> {
  const reg = new CommandRegistry();
  for (const name of names) {
    reg.register({ name, summary: `${name} 的说明`, run: () => ({ kind: "none" }) });
  }
  return reg;
}

// ── 第 56 项：技能命令要能整组换掉（热加载） ────────────────────────

describe("🔴 第 56 项 · removeGroup：技能命令整组摘掉", () => {
  const skillCmd = (name: string) => ({
    name,
    group: "skill",
    summary: "技能",
    run: () => ({ kind: "none" as const }),
  });

  test("只摘带这个组名的，内置命令一条不动", () => {
    const reg = registryWith("clear", "help");
    reg.register(skillCmd("提交")).register(skillCmd("user:提交"));

    const removed = reg.removeGroup("skill");

    assert.equal(removed, 2, "要如实回报摘了几条");
    assert.deepEqual(
      reg.list().map((c) => c.name).sort(),
      ["clear", "help"],
      "内置命令被误伤了",
    );
  });

  test("摘完能用同一个名字重新注册（不然热加载第二次就撞名抛错）", () => {
    const reg = new CommandRegistry();
    reg.register(skillCmd("提交"));
    reg.removeGroup("skill");

    assert.doesNotThrow(() => reg.register(skillCmd("提交")));
    assert.equal(reg.get("提交")?.name, "提交");
  });

  test("🔴 摘干净了，名字才不再算保留字（第 32 项那道门要跟着放开）", () => {
    /**
     * 🔴 这条钉的是**顺序**：`isReserved` 查的是已注册的全部名字。
     * 热加载时"先造后摘"的话，一个技能会**把上一轮的自己**看成保留字，
     * 于是裸名当场失效、只剩限定名——**每热加载一次就退化一次**，
     * 表现出来只像"这个技能今天忽然要写全名了"。
     */
    const reg = new CommandRegistry();
    reg.register(skillCmd("提交"));
    assert.equal(reg.isReserved("提交"), true, "前提：注册着的时候算保留字");

    reg.removeGroup("skill");
    assert.equal(reg.isReserved("提交"), false, "🔴 摘掉了还算保留字的话，重造时裸名会白白失效");
  });

  test("没有这一组时返回 0，不炸", () => {
    assert.equal(registryWith("clear").removeGroup("skill"), 0);
  });
});

// ── 第 33 项：只认句首 ──────────────────────────────────────────────

describe("第 33 项 · 斜杠命令只认句首", () => {
  test("句首的斜杠是命令", () => {
    const route = registryWith("rewind").route("/rewind");
    assert.equal(route.kind, "command");
  });

  test("🔴 句中的斜杠一律是普通字符", () => {
    // 全文扫描能让一句话同时触发多个命令，但会误伤路径；我们要的是完全可预测。
    for (const text of [
      "看看 /rewind 这个命令怎么用",
      "帮我读一下 /etc/hosts",
      "路径是 src/ui/app.ts",
    ]) {
      assert.equal(registryWith("rewind").route(text).kind, "prompt", text);
    }
  });

  test("开头有空格就不算命令", () => {
    assert.equal(registryWith("rewind").route(" /rewind").kind, "prompt");
  });

  test("光一个斜杠不算命令", () => {
    assert.equal(registryWith("rewind").route("/").kind, "prompt");
  });

  test("命令后面的东西是参数", () => {
    const route = registryWith("rewind").route("/rewind  3  ");
    assert.equal(route.kind, "command");
    assert.equal(route.kind === "command" ? route.args : "", "3");
  });
});

// ── 第 34 项：打错命令 ──────────────────────────────────────────────

describe("第 34 项 · 打错斜杠命令：先判断像命令名还是像路径", () => {
  test("🔴 像命令名但不存在 → 报未知命令，不进模型", () => {
    const route = registryWith("rewind").route("/rewnid");
    assert.equal(route.kind, "unknown");
    assert.equal(route.kind === "unknown" ? route.name : "", "rewnid");
  });

  test("🔴 参数保留下来，方便改一改重发", () => {
    const route = registryWith("rewind").route("/rewnid 把代码退回去");
    assert.equal(route.kind === "unknown" ? route.args : "", "把代码退回去");
  });

  test("🔴 像路径的一律放行当普通文字（不误伤 /etc/hosts）", () => {
    for (const text of ["/etc/hosts", "/var/tmp/x", "/usr/local/bin", "/api/v2/users", "/a.txt"]) {
      assert.equal(registryWith("rewind").route(text).kind, "prompt", text);
    }
  });

  test("🔴 判断顺序第一步：真实存在的文件路径优先放行", () => {
    // 这一步之所以排在字符集判断前面：路径长什么样没法穷举，
    // "它真的在磁盘上" 是比任何字符集规则都硬的证据。
    const ws = newWorkspace();
    const name = "看起来像命令名";
    writeFileSync(join(ws, "x"), "", "utf8");

    // 造一个"名字合乎命令名规则、但确实是磁盘上一个路径"的场景。
    const reg = registryWith("rewind");
    const routeAsCommand = reg.route(`/${name}`);
    // 中文不合命令名字符集，所以这条本来就该放行。
    assert.equal(routeAsCommand.kind, "prompt");

    // 真正验路径分支：根目录下多半存在的路径。
    const existing = process.platform === "win32" ? "/Windows" : "/tmp";
    assert.equal(reg.route(existing).kind, "prompt", `${existing} 是真实路径，该放行`);
  });

  test("含中文、点、斜杠的都不像命令名 → 放行", () => {
    for (const text of ["/帮我看看", "/a.b", "/x/y"]) {
      assert.equal(registryWith("rewind").route(text).kind, "prompt", text);
    }
  });

  test("冒号是命令名的合法字符（阶段 11 的「作用域:名字」要用）", () => {
    const route = registryWith("rewind").route("/user:commit");
    assert.equal(route.kind, "unknown", "现在没有这条命令，但形状是命令名");
  });
});

// ── 第 32 项：内置名是保留字 ────────────────────────────────────────

describe("第 32 项 · 内置名是保留字", () => {
  test("撞名注册直接抛，不静默顶掉", () => {
    const reg = registryWith("rewind");
    assert.throws(
      () => reg.register({ name: "rewind", summary: "冒牌的", run: () => ({ kind: "none" }) }),
      (err: unknown) => err instanceof TideError,
    );
  });

  test("名字不合规的命令注册时就炸——它永远匹配不上", () => {
    const reg = new CommandRegistry();
    assert.throws(
      () => reg.register({ name: "带 空格", summary: "x", run: () => ({ kind: "none" }) }),
      (err: unknown) => err instanceof TideError,
    );
  });

  test("isReserved 是阶段 11 注册技能命令前该问的那道门", () => {
    const reg = registryWith("rewind");
    assert.equal(reg.isReserved("rewind"), true);
    assert.equal(reg.isReserved("commit"), false);
  });
});

// ── P0-9：中文名技能曾经让整个 Tide 起不来 ──────────────────────────

describe("P0-9 · 中文命令名（注册字符集 ≠ 第 34 项启发式）", () => {
  test("🔴 中文名能注册——曾经这一句直接抛，整个 Tide 起不来", () => {
    const reg = new CommandRegistry();
    // 这就是那个复现：`.tide/skills/提交/` → normalizeSkillName → "提交" → register() 抛。
    assert.doesNotThrow(() =>
      reg.register({ name: "提交", summary: "提交代码", run: () => ({ kind: "none" }) }),
    );
    assert.equal(reg.isReserved("提交"), true);
  });

  test("🔴 注册过的中文命令敲得出来（否则注册了也白搭）", () => {
    const reg = new CommandRegistry();
    reg.register({ name: "提交", summary: "提交代码", run: () => ({ kind: "none" }) });

    const route = reg.route("/提交 顺手带上测试");
    assert.equal(route.kind, "command", "已注册的命令必须命中，不许被字符集判断挡回去");
    assert.equal(route.kind === "command" ? route.command.name : "", "提交");
    assert.equal(route.kind === "command" ? route.args : "", "顺手带上测试");
  });

  test("🔴 限定名形态（作用域:中文名）也要能注册和命中", () => {
    const reg = new CommandRegistry();
    reg.register({ name: "user:提交", summary: "x", run: () => ({ kind: "none" }) });
    assert.equal(reg.route("/user:提交").kind, "command");
  });

  test("🔴 跨文件不变式：normalizeSkillName 吐出来的名字必须都注册得上", () => {
    // 这条测的是两个文件之间的约定。当初就是这两处字符集对不上才炸的：
    // types.ts 用 \p{L} 保中文，commands.ts 写死 A-Za-z。
    const reg = new CommandRegistry();
    const raws = ["提交", "Commit Helper", "代码 review", "发布_v2", "复盘-周报", "ci:部署"];
    for (const raw of raws) {
      const name = normalizeSkillName(raw);
      assert.notEqual(name, "", `${raw} 规范化后不该是空的`);
      assert.doesNotThrow(
        () => reg.register({ name, summary: "x", run: () => ({ kind: "none" }) }),
        `normalizeSkillName(${JSON.stringify(raw)}) = ${JSON.stringify(name)} 注册不上`,
      );
    }
  });

  test("第 34 项没被改动：没注册过的中文仍当普通话发给模型", () => {
    // 🔴 这条是防我自己改过头的锚。放宽注册字符集 ≠ 放宽第 34 项那条启发式——
    // 中文不分词，`/看看这个文件` 整串会变成一个"命令名"，报未知命令毫无用处。
    for (const text of ["/帮我看看", "/看看这个文件", "/提交"]) {
      assert.equal(registryWith("rewind").route(text).kind, "prompt", text);
    }
  });

  test("真正不合规的名字仍然 fail loud（没把闸门整个拆掉）", () => {
    const reg = new CommandRegistry();
    for (const bad of ["带 空格", "有/斜杠", "有.点", ""]) {
      assert.throws(
        () => reg.register({ name: bad, summary: "x", run: () => ({ kind: "none" }) }),
        (err: unknown) => err instanceof TideError,
        `${JSON.stringify(bad)} 该被拒`,
      );
    }
  });
});

// ── /rewind 命令壳（第 39.2 + 48 项）────────────────────────────────

describe("/rewind 命令", () => {
  function setup(): {
    store: InstanceType<typeof CheckpointStore>;
    conv: InstanceType<typeof Conversation>;
    modes: string[];
    ws: string;
  } {
    const ws = newWorkspace();
    const store = new CheckpointStore({ workspaceRoot: ws, backupDir: join(ws, ".bk") });
    const conv = new Conversation();
    conv.append(createMessage.system(0, "系统提示词"));
    const modes: string[] = [];
    return { store, conv, modes, ws };
  }

  function command(s: ReturnType<typeof setup>) {
    return makeRewindCommand({
      checkpoints: s.store,
      conversation: s.conv,
      restorePermissionMode: (m) => s.modes.push(m),
    });
  }

  test("一个点都没有时，说清楚而不是弹一个空列表", async () => {
    const s = setup();
    const outcome = await command(s).run("");
    assert.equal(outcome.kind, "notice");
    assert.match(outcome.kind === "notice" ? outcome.text : "", /还没有可回滚的点/);
  });

  test("第一步列出检查点，显示的是当时说的那句话（第 47 项）", async () => {
    const s = setup();
    s.store.begin(1, "把登录改成验证码", PermissionMode.Default);
    s.store.begin(2, "再加个错误提示", PermissionMode.Default);

    const outcome = await command(s).run("");
    assert.equal(outcome.kind, "picker");
    const options = outcome.kind === "picker" ? outcome.picker.options : [];
    assert.equal(options.length, 2);
    // 最近的排最前面——想回的绝大多数时候是刚才那次。
    assert.equal(options[0]?.label, "再加个错误提示");
    assert.equal(options[1]?.label, "把登录改成验证码");
  });

  test("列表上标了这一步有没有改代码", async () => {
    const s = setup();
    const file = join(s.ws, "a.txt");
    writeFileSync(file, "内容", "utf8");
    s.store.begin(1, "改代码", PermissionMode.Default);
    await s.store.recordBeforeChange(file);
    s.store.begin(2, "只是聊天", PermissionMode.Default);

    const outcome = await command(s).run("");
    const options = outcome.kind === "picker" ? outcome.picker.options : [];
    assert.match(options[0]?.hint ?? "", /没改代码/);
    assert.match(options[1]?.hint ?? "", /改了 1 个文件/);
  });

  test("🔴 第二步是选回什么：三种范围（第 48 项）", async () => {
    const s = setup();
    s.store.begin(1, "改代码", PermissionMode.Default);

    const first = await command(s).run("");
    assert.equal(first.kind, "picker");
    const second = await (first.kind === "picker" ? first.picker.onChoose("0") : null);
    assert.equal(second?.kind, "picker");

    const values = second?.kind === "picker" ? second.picker.options.map((o) => o.value) : [];
    assert.deepEqual(values, [RewindScope.Both, RewindScope.Code, RewindScope.Conversation]);
  });

  test("选完真的执行回滚，并还原权限模式（第 2.3 项）", async () => {
    const s = setup();
    const file = join(s.ws, "a.txt");
    writeFileSync(file, "改动前", "utf8");

    s.conv.append(createMessage.user(1, "改代码"));
    s.store.begin(1, "改代码", PermissionMode.AcceptEdits);
    await s.store.recordBeforeChange(file);
    writeFileSync(file, "改动后", "utf8");

    const first = await command(s).run("");
    const second = await (first.kind === "picker" ? first.picker.onChoose("0") : null);
    const done = await (second?.kind === "picker" ? second.picker.onChoose(RewindScope.Both) : null);

    assert.equal(done?.kind, "notice");
    assert.deepEqual(s.modes, [PermissionMode.AcceptEdits]);
  });

  test("🔴 还原失败时给的是 error 不是 notice，且列出哪些文件没回去", async () => {
    const s = setup();
    const file = join(s.ws, "a.txt");
    writeFileSync(file, "改动前", "utf8");
    s.conv.append(createMessage.user(1, "改代码"));
    s.store.begin(1, "改代码", PermissionMode.Default);
    await s.store.recordBeforeChange(file);
    writeFileSync(file, "改动后", "utf8");

    // 备份被外力删了。
    rmSync(join(s.ws, ".bk"), { recursive: true, force: true });

    const first = await command(s).run("");
    const second = await (first.kind === "picker" ? first.picker.onChoose("0") : null);
    const done = await (second?.kind === "picker" ? second.picker.onChoose(RewindScope.Code) : null);

    assert.equal(done?.kind, "error", "回滚只完成一部分不能报成 notice");
    assert.match(done?.kind === "error" ? done.text : "", /没能还原/);
    assert.match(done?.kind === "error" ? done.text : "", /a\.txt/);
  });

  test("🔴 跨压缩时把「回不到原样」说出来", async () => {
    const s = setup();
    s.conv.append(createMessage.user(2, "第二句"));
    s.store.begin(2, "第二句", PermissionMode.Default);
    // 模拟压缩：那段消息被摘要顶替。
    s.conv.replaceAll([
      createMessage.system(0, "系统提示词"),
      createMessage.injection(9, "compaction_notice", "摘要"),
    ]);

    const first = await command(s).run("");
    const second = await (first.kind === "picker" ? first.picker.onChoose("0") : null);
    const done = await (second?.kind === "picker"
      ? second.picker.onChoose(RewindScope.Conversation)
      : null);

    assert.equal(done?.kind, "notice");
    assert.match(done?.kind === "notice" ? done.text : "", /回不到原样/);
  });

  test("点在两步之间没了，给的是可操作的提示不是崩溃", async () => {
    const s = setup();
    s.store.begin(1, "改代码", PermissionMode.Default);
    const first = await command(s).run("");
    const outcome = await (first.kind === "picker" ? first.picker.onChoose("99") : null);
    assert.equal(outcome?.kind, "error");
  });
});

// ── P1-n / P1-o：命令路由的两个静默失败 ────────────────────────────

describe("P1-n · 中文标点紧跟命令名", () => {
  test("🔴 `/compact，然后继续` 要命中 compact，不许整句掉进模型", () => {
    const reg = registryWith("compact");
    const route = reg.route("/compact，然后继续");
    assert.equal(route.kind, "command", "🔴 整句被当普通文字发出去了——这正是 P1-n");
    assert.equal(route.kind === "command" ? route.command.name : "", "compact");
    assert.equal(route.kind === "command" ? route.args : "", "，然后继续");
  });

  test("🔴 中文命令名 + 中文标点也要认", () => {
    const reg = registryWith("提交");
    const route = reg.route("/提交，顺手带上测试");
    assert.equal(route.kind, "command");
    assert.equal(route.kind === "command" ? route.command.name : "", "提交");
  });

  test("各种句读都认", () => {
    const reg = registryWith("compact");
    for (const p of ["，", "。", "；", "、", "！", "？"]) {
      assert.equal(reg.route(`/compact${p}继续`).kind, "command", `\`${p}\` 没认出来`);
    }
  });

  test("🔴 截短之后不是命令就不许乱认（宁可不认，不许错认）", () => {
    const reg = registryWith("compact");
    // `随便` 不是命令 → 整句照旧当普通文字，不许瞎猜。
    assert.equal(reg.route("/随便，说点什么").kind, "prompt");
  });

  test("参数原样带上，和空格形态合并（不丢用户打的字）", () => {
    const reg = registryWith("compact");
    const route = reg.route("/compact，重点保留 架构决策");
    assert.equal(route.kind === "command" ? route.args : "", "，重点保留 架构决策");
  });
});

describe("P1-o · 注册过的命令不许被同名目录顶掉", () => {
  test("🔴 磁盘上有同名东西也不许盖掉一条真命令", () => {
    // Windows 上 `existsSync("/model")` 解析成当前盘根、且大小写不敏感——
    // 仓库里恰好有个 `model` 文件夹，`/model` 就安静地敲不出来了。
    // 这里用一个在两个平台上都真实存在的根目录名来验同一条性质。
    const rootName = process.platform === "win32" ? "Windows" : "tmp";
    const reg = registryWith(rootName);
    const route = reg.route(`/${rootName}`);
    assert.equal(
      route.kind,
      "command",
      `🔴 /${rootName} 被磁盘上的同名目录顶掉了——这正是 P1-o`,
    );
  });

  test("没注册成命令时，真实路径仍然放行（第 34 项第 1 步没被废掉）", () => {
    const reg = registryWith("rewind");
    const existing = process.platform === "win32" ? "/Windows" : "/tmp";
    assert.equal(reg.route(existing).kind, "prompt", `${existing} 没这条命令，该当普通文字`);
  });
});

// ── 🔴 第 157 项：`!` 直通命令的路由 ──────────────────────────────

describe("🔴 第 157 项 · `!` 直通走结构化字段，不留文本前缀", () => {
  const route = (text: string) => registryWith("rewind", "compact").route(text);

  test("🔴 句首的 `!` 认成直通，而且 `!` 被吃掉", () => {
    const r = route("!ls -la");
    assert.equal(r.kind, "passthrough");
    assert.equal(r.kind === "passthrough" ? r.command : "", "ls -la");
  });

  test("🔴 `!` 绝不许留在命令里传下去", () => {
    /**
     * 决策原文：「文本通道里**不存在** `!` 约定，是不是直通走消息的元数据字段」。
     * 留着的话，第 37 项那个插话队列重放时就分不清"这是直通"还是
     * "用户说了一句以感叹号开头的话"。
     */
    const r = route("!echo 你好!");
    assert.equal(r.kind === "passthrough" ? r.command : "", "echo 你好!", "只吃开头那一个");
  });

  test("开头有空格就不算（第 33 项：只认句首）", () => {
    assert.equal(route(" !ls").kind, "prompt");
  });

  test("`!` 不在句首时是普通文字", () => {
    assert.equal(route("这个函数很重要!别删").kind, "prompt");
  });

  test("光敲一个 `!` 不当直通——没有可跑的东西", () => {
    assert.equal(route("!").kind, "prompt");
    assert.equal(route("!   ").kind, "prompt");
  });

  test("🔴 全角感叹号是中文标点，不是直通", () => {
    // 「！这也太离谱了」是一句正常的中文。认它就等于中文用户一开口就在跑命令。
    assert.equal(route("！这也太离谱了").kind, "prompt");
  });

  test("斜杠命令不受影响（两条路各走各的）", () => {
    assert.equal(route("/compact").kind, "command");
    assert.equal(route("普通一句话").kind, "prompt");
  });
});
