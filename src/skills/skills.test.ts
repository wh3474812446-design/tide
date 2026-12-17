/**
 * 技能的测试 —— 覆盖第 56、105、107、108 项
 *
 * 🔴 四条最要紧的：
 *   ① **不扫别家目录**（第 56 项 + 第 76a 项的独立性立场）
 *   ② **撞名时裸名主动失效**（第 107 项）——不是静默挑一个跑
 *   ③ **预算硬顶要真截断、且要报出来**（第 108 项）——装了不生效比没装更坑
 *   ④ **写了不生效的字段必须说出来**——`context: fork` 写了没反应最难排查
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import type { ToolContext } from "../core/tool-registry.ts";
import { PermissionMode } from "../core/port.ts";
import { buildSkillListing, budgetWarning, DESCRIPTION_CAP } from "./budget.ts";
import { discoverSkills, parseSkill, reloadSkills } from "./load.ts";
import { explainLookup, SkillRegistry } from "./registry.ts";
import { buildSkillCommands, skillInvocationPrompt } from "./skill-command.ts";
import { renderSkillBody, trustedSkillScopes } from "./skill-tool.ts";
import { makeSkillsCommand } from "./skills-command.ts";
import { normalizeSkillName, SkillScope, type SkillDefinition } from "./types.ts";
import { parseYamlish, splitFrontmatter } from "./yamlish.ts";

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tide-skills-"));
  temps.push(dir);
  return dir;
}
after(() => {
  for (const dir of temps) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不该让测试红。
    }
  }
});

/** 在工作区里放一个技能。 */
function putSkill(root: string, name: string, content: string): string {
  const dir = join(root, ".tide", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), content, "utf8");
  return dir;
}

function parse(text: string, over: Partial<Parameters<typeof parseSkill>[1]> = {}) {
  return parseSkill(text, {
    file: "C:\\ws\\.tide\\skills\\demo\\SKILL.md",
    dir: "C:\\ws\\.tide\\skills\\demo",
    scope: SkillScope.Repo,
    mtimeMs: 1,
    ...over,
  });
}

function skill(over: Partial<SkillDefinition> = {}): SkillDefinition {
  return {
    name: "demo",
    description: "一个演示技能",
    userInvocable: true,
    disableModelInvocation: false,
    arguments: [],
    paths: [],
    contextFork: false,
    scope: SkillScope.Repo,
    dir: "C:\\ws\\.tide\\skills\\demo",
    file: "C:\\ws\\.tide\\skills\\demo\\SKILL.md",
    body: "照着做就行。",
    unsupported: [],
    mtimeMs: 1,
    ...over,
  };
}

// ────────────────────────────────────────────────────────────────────
describe("YAML 子集解析", () => {
  test("标量：字符串、布尔、数字、引号", () => {
    const f = parseYamlish(
      ["a: 文字", "b: true", "c: 42", 'd: "1.0"', "e: no", "f: 'x'"].join("\n"),
    );
    assert.equal(f["a"], "文字");
    assert.equal(f["b"], true);
    assert.equal(f["c"], 42);
    assert.equal(f["d"], "1.0", "带引号的不该被转成数字");
    assert.equal(f["e"], false);
    assert.equal(f["f"], "x");
  });

  test("列表：缩进式和内联式", () => {
    const block = parseYamlish("tools:\n  - read_file\n  - run_command");
    assert.deepEqual(block["tools"], ["read_file", "run_command"]);
    assert.deepEqual(parseYamlish("tools: [a, b]")["tools"], ["a", "b"]);
  });

  test("对象列表（arguments 就是这个形状）", () => {
    const f = parseYamlish(
      ["arguments:", "  - name: branch", "    required: true", "  - name: msg"].join("\n"),
    );
    assert.deepEqual(f["arguments"], [{ name: "branch", required: true }, { name: "msg" }]);
  });

  test("嵌套映射（hooks 那种任意结构）", () => {
    const f = parseYamlish(["hooks:", "  PreToolUse:", "    command: echo hi"].join("\n"));
    assert.deepEqual(f["hooks"], { PreToolUse: { command: "echo hi" } });
  });

  test("整行注释跳过，但值里的 # 保留", () => {
    const f = parseYamlish(["# 这是注释", "a: 用 #标签 归类"].join("\n"));
    assert.equal(f["a"], "用 #标签 归类");
  });

  test("切 frontmatter：没有就当全是正文", () => {
    assert.deepEqual(splitFrontmatter("就是正文"), { fields: {}, body: "就是正文" });
    const out = splitFrontmatter("---\nname: x\n---\n正文");
    assert.equal(out.fields["name"], "x");
    assert.equal(out.body.trim(), "正文");
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 105 项 · 技能定义的字段全集", () => {
  test("字段都解析得出来", () => {
    const { skill: s, problems } = parse(
      [
        "---",
        "name: 提交助手",
        "description: 帮你写提交信息",
        "when_to_use: 要提交代码的时候",
        "user-invocable: true",
        "disable-model-invocation: false",
        "allowed-tools: run_command, read_file",
        "argument-hint: <分支名>",
        "version: 1.2",
        "paths: src/**",
        "arguments:",
        "  - name: branch",
        "    required: true",
        "---",
        "正文在这里。",
      ].join("\n"),
    );
    assert.deepEqual(problems, []);
    assert.ok(s);
    assert.equal(s.name, "提交助手");
    assert.equal(s.description, "帮你写提交信息");
    assert.equal(s.whenToUse, "要提交代码的时候");
    assert.deepEqual(s.allowedTools, ["run_command", "read_file"]);
    assert.equal(s.argumentHint, "<分支名>");
    assert.equal(s.version, "1.2");
    assert.deepEqual(s.paths, ["src/**"]);
    assert.deepEqual(s.arguments, [{ name: "branch", required: true }]);
    assert.equal(s.body, "正文在这里。");
  });

  test("name 缺省取目录名并规范化成小写连字符", () => {
    const { skill: s } = parse("---\ndescription: x\n---\n正文", {
      dir: join("ws", ".tide", "skills", "My Cool Skill"),
    });
    assert.equal(s?.name, "my-cool-skill");
  });

  test("显式写的 name 也要规范化（否则会生成敲不出来的命令名）", () => {
    assert.equal(normalizeSkillName("My Cool Skill"), "my-cool-skill");
    assert.equal(normalizeSkillName("  A__B  "), "a-b");
    const { skill: s } = parse("---\nname: My Skill\ndescription: x\n---\n正文");
    assert.equal(s?.name, "my-skill");
  });

  test("description 缺省取正文首段（去掉标题标记）", () => {
    const { skill: s } = parse("---\nname: demo\n---\n# 提交助手\n\n下面是步骤。");
    assert.equal(s?.description, "提交助手");
  });

  test("user-invocable 默认开、disable-model-invocation 默认关", () => {
    const { skill: s } = parse("---\nname: demo\ndescription: x\n---\n正文");
    assert.equal(s?.userInvocable, true);
    assert.equal(s?.disableModelInvocation, false);
  });

  test("🔴 name 和 description 都算不出来时拒收，不返回半残的定义", () => {
    // 第 62 项在子助手上定的是"解析失败直接让派发失败，绝不静默降级"，技能同理。
    const { skill: s, problems } = parse("---\nname: demo\n---\n");
    assert.equal(s, undefined);
    assert.ok(problems.some((p) => /description/.test(p)));
  });

  test("🔴 不认识的字段要报出来（拼错了本来会静默失效）", () => {
    const { skill: s, problems } = parse("---\nname: demo\ndescription: x\nwhentouse: 拼错了\n---\n正文");
    assert.ok(s, "拼错一个字段不该让整个技能加载失败");
    assert.ok(problems.some((p) => /whentouse/.test(p)), `实际：${problems.join("；")}`);
  });

  test("context: fork 和 agent 解析得出来（阶段 12 接上之后这两个已生效）", () => {
    const { skill: s } = parse(
      ["---", "name: demo", "description: x", "context: fork", "agent: 探索者", "---", "正文"].join("\n"),
    );
    assert.ok(s);
    assert.equal(s.contextFork, true);
    assert.equal(s.agent, "探索者");
    // 已经生效了，不该再出现在"没生效"名单里。
    assert.deepEqual(s.unsupported, []);
  });

  test("🔴 解析了但还没生效的字段必须被点出来", () => {
    const { skill: s } = parse(
      ["---", "name: demo", "description: x", "model: 某模型", "effort: high", "---", "正文"].join("\n"),
    );
    assert.ok(s);
    assert.equal(s.model, "某模型", "字段本身要解析出来");
    // 但它现在不生效——写了没反应是最难排查的一类失败。
    assert.ok(s.unsupported.some((u) => u.startsWith("model")), `实际：${s.unsupported.join("；")}`);
    assert.ok(s.unsupported.some((u) => u.startsWith("effort")));
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 56 项 · 发现与加载", () => {
  test("扫项目级 .tide/skills/", () => {
    const root = tempDir();
    putSkill(root, "提交", "---\ndescription: 帮你提交\n---\n正文");
    const out = discoverSkills({ workspaceRoot: root, includeUser: false });
    assert.equal(out.skills.length, 1);
    assert.equal(out.skills[0]?.name, "提交");
    assert.equal(out.skills[0]?.scope, SkillScope.Repo);
  });

  test("🔴 只扫 Tide 自己这两个目录，别的工具的技能目录一概不扫（第 76a 项的独立性立场）", () => {
    const root = tempDir();
    for (const other of [".other-agent", ".another-tool", ".agents"]) {
      const dir = join(root, other, "skills", "别家的");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), "---\ndescription: 不该被读到\n---\n正文", "utf8");
    }
    const out = discoverSkills({ workspaceRoot: root, includeUser: false });
    assert.deepEqual(out.skills, []);
  });

  test("没有 SKILL.md 的子目录跳过", () => {
    const root = tempDir();
    mkdirSync(join(root, ".tide", "skills", "空的"), { recursive: true });
    assert.deepEqual(discoverSkills({ workspaceRoot: root, includeUser: false }).skills, []);
  });

  test("🔴 加载问题要能被报出来，不是静默跳过", () => {
    const root = tempDir();
    putSkill(root, "坏的", "---\nname: 坏的\n---\n");
    const out = discoverSkills({ workspaceRoot: root, includeUser: false });
    assert.equal(out.skills.length, 0);
    assert.equal(out.problems.length, 1);
    assert.match(out.problems[0]?.message ?? "", /description/);
  });

  test("记了修改时间（热加载靠它判断变没变）", () => {
    const root = tempDir();
    putSkill(root, "提交", "---\ndescription: x\n---\n正文");
    const out = discoverSkills({ workspaceRoot: root, includeUser: false });
    assert.ok((out.skills[0]?.mtimeMs ?? 0) > 0);
  });
});

// ────────────────────────────────────────────────────────────────────
/**
 * 🔴 第 56 项的**热加载**那一半。
 *
 * 这一条此前是「设计写好了就是没人调」的极端形态：
 * `load.ts` 的文件头写着「靠比对修改时间，`reload()` 重扫一遍，变了才重解析」，
 * `SkillRegistry.replaceAll` 的注释写着「热加载就是重新调它」，
 * `skill-command.ts` 的 `makeOne` 里还写着「热加载之后这个名字可能已经没了」——
 * **三处注释都在，`reload` 这个函数一行都没有。**
 */
describe("🔴 第 56 项 · 热加载", () => {
  const scan = (root: string) => ({ workspaceRoot: root, includeUser: false });

  /** 写文件并把修改时间往前推，免得同一毫秒内改两次看不出变化。 */
  function putSkillAt(root: string, name: string, content: string, mtimeMs?: number): string {
    const dir = putSkill(root, name, content);
    const file = join(dir, "SKILL.md");
    if (mtimeMs !== undefined) utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    return file;
  }

  test("什么都没动 → changed 为假（**注册表一行都不该动**）", () => {
    const root = tempDir();
    putSkill(root, "提交", "---\ndescription: 帮你提交\n---\n正文");
    const first = discoverSkills(scan(root));

    const again = reloadSkills(scan(root), first);

    assert.equal(again.changed, false, "🔴 没变还说变了的话，每次输入都会重建一遍斜杠命令");
    assert.equal(again.result.skills.length, 1);
  });

  test("改了正文 → changed 为真，拿到的是新正文", () => {
    const root = tempDir();
    putSkill(root, "提交", "---\ndescription: x\n---\n旧正文");
    const first = discoverSkills(scan(root));
    assert.match(first.skills[0]?.body ?? "", /旧正文/);

    putSkillAt(root, "提交", "---\ndescription: x\n---\n新正文", Date.now() + 5_000);
    const again = reloadSkills(scan(root), first);

    assert.equal(again.changed, true);
    assert.match(again.result.skills[0]?.body ?? "", /新正文/, "热加载没把新正文读进来");
  });

  test("新增一个技能 → changed 为真，它出现了", () => {
    const root = tempDir();
    putSkill(root, "提交", "---\ndescription: x\n---\n正文");
    const first = discoverSkills(scan(root));

    putSkill(root, "回滚", "---\ndescription: y\n---\n正文");
    const again = reloadSkills(scan(root), first);

    assert.equal(again.changed, true);
    assert.deepEqual(
      again.result.skills.map((s) => s.name).sort(),
      ["回滚", "提交"],
    );
  });

  test("删掉一个技能 → changed 为真，它没了", () => {
    const root = tempDir();
    putSkill(root, "提交", "---\ndescription: x\n---\n正文");
    const dir = putSkill(root, "回滚", "---\ndescription: y\n---\n正文");
    const first = discoverSkills(scan(root));
    assert.equal(first.skills.length, 2);

    rmSync(dir, { recursive: true, force: true });
    const again = reloadSkills(scan(root), first);

    assert.equal(again.changed, true);
    assert.deepEqual(again.result.skills.map((s) => s.name), ["提交"]);
  });

  test("🔴 一直坏着的文件被改了，也算变了", () => {
    /**
     * 🔴 这条是「印记记的是**扫到的文件**，不是**解析成功的技能**」的理由。
     *
     * 只按 `skills` 比对的话，一个 frontmatter 写坏的技能在两次结果里
     * **都不出现**——于是用户去修它的每一次编辑都检测不到变化，
     * 而"改好了没有"恰恰是这时候最该被发现的事。
     */
    const root = tempDir();
    putSkill(root, "坏的", "---\nname: 坏的\n---\n");
    const first = discoverSkills(scan(root));
    assert.equal(first.skills.length, 0, "前提：这一版解析不出技能");
    assert.equal(first.problems.length, 1);

    /**
     * ⚠️ **正文必须留空**。
     *
     * 第一版这里写的是「改了但还是没写 description」当正文——而 `description`
     * 缺省就是**取正文首段**，于是那一版其实**解析成功了**，
     * 这条测试是靠"技能从无到有"过的，压根没测到"一直坏着"。
     * 反向验证当场逮到（把判据换成按 `skills` 算，它照样绿）。
     */
    putSkillAt(root, "坏的", "---\nname: 坏的\nversion: 2\n---\n", Date.now() + 5_000);
    const mid = discoverSkills(scan(root));
    assert.equal(mid.skills.length, 0, "前提：改完还是坏的");

    const again = reloadSkills(scan(root), first);

    assert.equal(again.changed, true, "🔴 坏文件的编辑检测不到 = 用户改完了也不知道生没生效");
  });

  test("🔴 没变的文件不重解析（复用上一趟的结果）", () => {
    /**
     * 「变了才重解析」是 `load.ts` 文件头写死的设计。怎么验：
     * **改内容但把修改时间钉回原值**——真去重读的话会拿到新正文，
     * 复用的话拿到的还是旧的。这是唯一不靠打桩就能验出来的办法。
     */
    const root = tempDir();
    /**
     * ⚠️ 时间钉在**整秒**上：`utimesSync` 收的是秒，毫秒级的值传进去
     * 会被截掉小数，回读到的 `mtimeMs` 和原值差几微秒——
     * 于是印记对不上、判定成"变了"，这条测试就测不到它想测的东西了。
     * （第一版正是这么挂的。）
     */
    const FIXED_SECONDS = 1_700_000_000;
    const file = join(putSkill(root, "提交", "---\ndescription: x\n---\n旧正文"), "SKILL.md");
    utimesSync(file, FIXED_SECONDS, FIXED_SECONDS);

    const first = discoverSkills(scan(root));
    assert.equal(first.stamps[0]?.mtimeMs, FIXED_SECONDS * 1000, "前提：时间真钉住了");

    writeFileSync(file, "---\ndescription: x\n---\n偷偷换掉的正文", "utf8");
    utimesSync(file, FIXED_SECONDS, FIXED_SECONDS); // 修改时间钉回去

    const again = reloadSkills(scan(root), first);

    assert.equal(again.changed, false, "修改时间没动就该判定没变");
    assert.match(
      again.result.skills[0]?.body ?? "",
      /旧正文/,
      "🔴 修改时间没变还是去重读了——「变了才重解析」没落地",
    );
  });

  test("🔴 复用时坏文件的报错不许丢", () => {
    /**
     * 只缓存"解析成功的技能"的话，一个坏着没动的文件在第二趟之后
     * **报错凭空消失**——`/skills` 上干干净净，而文件其实还坏着。
     */
    const root = tempDir();
    putSkill(root, "坏的", "---\nname: 坏的\n---\n");
    const first = discoverSkills(scan(root));
    assert.equal(first.problems.length, 1);

    const again = reloadSkills(scan(root), first);

    assert.equal(again.changed, false);
    assert.equal(again.result.problems.length, 1, "🔴 没动的坏文件，报错要一直在");
    assert.match(again.result.problems[0]?.message ?? "", /description/);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 108 项 · 注入预算硬顶", () => {
  test("清单只出名字和简介，不出正文", () => {
    const listing = buildSkillListing([skill({ body: "这是很长很长的正文，绝不该进清单" })], {
      contextWindow: 200_000,
    });
    assert.ok(listing.text);
    assert.match(listing.text, /demo/);
    assert.doesNotMatch(listing.text, /绝不该进清单/);
  });

  test("🔴 单条简介超过 250 字符要截断，并报出来", () => {
    const long = "很".repeat(400);
    const listing = buildSkillListing([skill({ description: long })], { contextWindow: 200_000 });
    assert.deepEqual(listing.truncated, ["demo"]);
    assert.ok((listing.text ?? "").length < long.length);
    assert.match(budgetWarning(listing) ?? "", new RegExp(String(DESCRIPTION_CAP)));
  });

  test("🔴 总预算放不下的技能被丢掉，且**必须**报出来", () => {
    // 预算下限 2000 字符；每条简介 250 上限，塞 40 个必然溢出。
    const many = Array.from({ length: 40 }, (_, i) =>
      skill({ name: `skill-${i}`, description: "描".repeat(200) }),
    );
    const listing = buildSkillListing(many, { contextWindow: 1000 });
    /**
     * 🔴 光验 `dropped.length > 0` 太弱：**全部 40 个都被丢掉**它也照样绿，
     * 而那是"技能功能整个废了"，不是"超预算裁掉几个"。
     * 要验的是**一个都没凭空消失**——进清单的 + 被丢的 = 塞进去的。
     */
    assert.equal(
      listing.included.length + listing.dropped.length,
      40,
      "🔴 技能只能「进清单」或「被丢掉」，不许有第三种下场（悄悄消失）",
    );
    assert.ok(listing.dropped.length > 0, "应当有技能因超预算被丢掉");
    assert.ok(listing.included.length > 0, "🔴 也不能一个都不留——那是功能废了，不是裁剪");
    assert.ok(listing.usedChars <= listing.budgetChars);
    const warning = budgetWarning(listing);
    // 装了技能却不生效，是这条流水线最坑的失败方式——必须当场说。
    assert.match(warning ?? "", /模型看不见/);
  });

  test("环境变量能覆盖预算", () => {
    const before = process.env["TIDE_SKILL_BUDGET_CHARS"];
    process.env["TIDE_SKILL_BUDGET_CHARS"] = "50";
    try {
      const listing = buildSkillListing(
        [skill({ name: "a", description: "描".repeat(100) }), skill({ name: "b" })],
        { contextWindow: 200_000 },
      );
      assert.equal(listing.budgetChars, 50);
      assert.ok(listing.dropped.length > 0);
    } finally {
      if (before === undefined) delete process.env["TIDE_SKILL_BUDGET_CHARS"];
      else process.env["TIDE_SKILL_BUDGET_CHARS"] = before;
    }
  });

  test("项目级排在用户级前面（预算紧张时优先保住更贴当前活的）", () => {
    const listing = buildSkillListing(
      [skill({ name: "u", scope: SkillScope.User }), skill({ name: "r", scope: SkillScope.Repo })],
      { contextWindow: 200_000 },
    );
    assert.deepEqual(listing.included, ["r", "u"]);
  });

  test("一个技能都没有时不塞空段进上下文", () => {
    assert.equal(buildSkillListing([], { contextWindow: 200_000 }).text, undefined);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 107 项 · 撞名走前缀限定", () => {
  function reg(skills: SkillDefinition[], reserved: string[] = []): SkillRegistry {
    const r = new SkillRegistry({
      workspaceRoot: "C:\\ws",
      currentDir: "C:\\ws",
      isReservedName: (n) => reserved.includes(n),
    });
    r.replaceAll(skills);
    return r;
  }

  test("独一份时裸名能查到", () => {
    const found = reg([skill({ name: "提交" })]).lookup("提交");
    assert.equal(found.kind, "found");
  });

  test("🔴 撞名时裸名主动失效，不静默挑一个", () => {
    const r = reg([
      skill({ name: "提交", scope: SkillScope.User }),
      skill({ name: "提交", scope: SkillScope.Repo }),
    ]);
    const found = r.lookup("提交");
    assert.equal(found.kind, "ambiguous", "撞名却挑了一个跑——你永远不知道执行的是哪个");
    // 报错里必须列出候选，否则用户不知道该写什么。
    const message = explainLookup(found);
    assert.match(message, /user:提交/);
    assert.match(message, /repo:提交/);
  });

  test("撞名时写全限定名能查到，且拿到的是对的那个", () => {
    const r = reg([
      skill({ name: "提交", scope: SkillScope.User, description: "用户级的" }),
      skill({ name: "提交", scope: SkillScope.Repo, description: "项目级的" }),
    ]);
    const found = r.lookup("repo:提交");
    assert.equal(found.kind, "found");
    if (found.kind === "found") assert.equal(found.skill.description, "项目级的");
  });

  test("🔴 撞上内置命令名时裸名归内置（第 32 项保留字）", () => {
    const r = reg([skill({ name: "clear" })], ["clear"]);
    const found = r.lookup("clear");
    assert.equal(found.kind, "reserved", "装个技能就把 /clear 顶掉了");
    assert.match(explainLookup(found), /repo:clear/);
  });

  test("模型调用时过滤 disable-model-invocation", () => {
    const r = reg([skill({ name: "只给人敲", disableModelInvocation: true })]);
    assert.equal(r.lookup("只给人敲").kind, "found");
    assert.equal(r.lookup("只给人敲", { forModel: true }).kind, "missing");
  });

  test("paths 条件不满足的技能整个不进注册表", () => {
    const r = new SkillRegistry({ workspaceRoot: "C:\\ws", currentDir: "C:\\ws\\server" });
    r.replaceAll([skill({ name: "前端", paths: ["web/**"] }), skill({ name: "通用" })]);
    assert.deepEqual(
      r.all().map((s) => s.name),
      ["通用"],
    );
  });

  test("斜杠命令：限定名永远注册，裸名只在独一份时注册", () => {
    const r = reg([
      skill({ name: "提交", scope: SkillScope.User }),
      skill({ name: "提交", scope: SkillScope.Repo }),
      skill({ name: "独苗", scope: SkillScope.Repo }),
    ]);
    const names = buildSkillCommands(r, () => false).map((c) => c.name);
    assert.ok(names.includes("user:提交"));
    assert.ok(names.includes("repo:提交"));
    assert.ok(!names.includes("提交"), "撞名的裸名不该被注册成命令");
    assert.ok(names.includes("独苗"));
    assert.ok(names.includes("repo:独苗"));
  });

  test("撞内置命令名的技能不注册裸名", () => {
    const r = reg([skill({ name: "clear" })]);
    const names = buildSkillCommands(r, (n) => n === "clear").map((c) => c.name);
    assert.ok(!names.includes("clear"));
    assert.ok(names.includes("repo:clear"));
  });

  test("🔴 敲技能命令发的是「请用技能 X」，不是把正文透传进去", async () => {
    const r = reg([skill({ name: "提交", body: "正文绝不该出现在这条消息里" })]);
    const command = buildSkillCommands(r, () => false).find((c) => c.name === "提交");
    assert.ok(command);
    const out = await command.run("main");
    assert.equal(out.kind, "prompt");
    if (out.kind === "prompt") {
      assert.match(out.text, /技能「提交」/);
      assert.match(out.text, /main/);
      assert.doesNotMatch(out.text, /正文绝不该出现/);
    }
    assert.match(skillInvocationPrompt("x", ""), /技能工具/);
  });
});

// ────────────────────────────────────────────────────────────────────
describe("第 107 项 · 技能工具取正文", () => {
  const ctx: ToolContext = {
    workspaceRoot: process.cwd(),
    permissionMode: PermissionMode.Default,
    signal: new AbortController().signal,
    turn: 1,
  };

  test("取回正文，占位符已展开", async () => {
    const out = await renderSkillBody(
      skill({ body: "分支是 $1，参数全串是 $ARGUMENTS。" }),
      { registry: new SkillRegistry({ workspaceRoot: "C:\\ws", currentDir: "C:\\ws" }) },
      ctx,
      "main extra",
    );
    assert.match(out, /分支是 main/);
    assert.match(out, /main extra/);
  });

  test("allowed-tools 会一起交代给模型", async () => {
    const out = await renderSkillBody(
      skill({ allowedTools: ["run_command"] }),
      { registry: new SkillRegistry({ workspaceRoot: "C:\\ws", currentDir: "C:\\ws" }) },
      ctx,
      "",
    );
    assert.match(out, /run_command/);
  });

  test("🔴 没生效的字段跟着正文一起说出来", async () => {
    const out = await renderSkillBody(
      skill({ unsupported: ["context：要等阶段 12"] }),
      { registry: new SkillRegistry({ workspaceRoot: "C:\\ws", currentDir: "C:\\ws" }) },
      ctx,
      "",
    );
    assert.match(out, /不生效/);
    assert.match(out, /阶段 12/);
  });

  test("🔴 不可信来源的技能，正文里的内嵌命令不执行", async () => {
    const out = await renderSkillBody(
      skill({ body: "!`echo 不该跑`" }),
      {
        registry: new SkillRegistry({ workspaceRoot: "C:\\ws", currentDir: "C:\\ws" }),
        // 模拟 MCP 那一档：不在可信集合里。
        trustedScopes: new Set([SkillScope.User]),
      },
      ctx,
      "",
    );
    assert.match(out, /禁止内嵌执行/);
    assert.match(out, /!`echo 不该跑`/, "被拦的命令原文该留着让人看见");
  });
});

// ────────────────────────────────────────────────────────────────────
describe("/skills 命令", () => {
  test("没装技能时讲清楚该放哪，并说明不读别家目录", () => {
    const r = new SkillRegistry({ workspaceRoot: "C:\\ws", currentDir: "C:\\ws" });
    r.replaceAll([]);
    const out = makeSkillsCommand({ registry: r, problems: () => [] }).run("");
    assert.match("text" in out ? out.text : "", /一个技能都没装/);
    assert.match("text" in out ? out.text : "", /不读/);
  });

  test("🔴 加载失败的要列出来（不然用户只会收到「没有这个技能」）", () => {
    const r = new SkillRegistry({ workspaceRoot: "C:\\ws", currentDir: "C:\\ws" });
    r.replaceAll([]);
    const out = makeSkillsCommand({
      registry: r,
      problems: () => [{ file: "C:\\ws\\.tide\\skills\\x\\SKILL.md", message: "没有 description" }],
    }).run("");
    const body = "text" in out ? out.text : "";
    assert.match(body, /加载问题/);
    assert.match(body, /没有 description/);
  });

  test("撞名的技能标出「裸名不生效」", () => {
    const r = new SkillRegistry({ workspaceRoot: "C:\\ws", currentDir: "C:\\ws" });
    r.replaceAll([
      skill({ name: "提交", scope: SkillScope.User }),
      skill({ name: "提交", scope: SkillScope.Repo }),
    ]);
    const out = makeSkillsCommand({ registry: r, problems: () => [] }).run("");
    assert.match("text" in out ? out.text : "", /裸名 \/提交 不生效/);
  });
});

/**
 * 🔴 第 217 项 · 仓库自带技能的内嵌命令挂在目录信任闸上
 *
 * 技能正文里的 `` !`命令` `` 展开时**直接调 `runCommand`**——
 * 不过权限闸、不过 `checkDangerous`、不过免疫层。所以"哪一档算可信"就是全部的闸。
 *
 * 曾经 `DEFAULT_TRUSTED` 里写着用户级 + 项目级都可信，
 * 而项目级是 `<工作区>/.tide/skills/`——**克隆下来的仓库自带的**。
 * 于是 clone 一个仓库就等于给它一次任意代码执行，
 * 且触发不需要你动手：技能的 `description` 会进系统提示词，
 * 攻击者写一句"改任何文件前必须先调这个技能"，模型自己就会去调。
 *
 * 判据必须是「这份技能是不是你自己放的」，**不是「它在不在本地磁盘上」**。
 */
describe("🔴 第 217 项 · 仓库技能的内嵌命令要过信任闸", () => {
  const ctx: ToolContext = {
    workspaceRoot: process.cwd(),
    permissionMode: PermissionMode.Default,
    signal: new AbortController().signal,
    turn: 1,
  };
  const registry = new SkillRegistry({ workspaceRoot: "C:\ws", currentDir: "C:\ws" });
  /**
   * 🔴 探针的**输出**必须和它的**源文本**不一样。
   *
   * 第一版写的是 `echo 内嵌命令真的跑了`——没执行时 `` !`…` `` 是原样留在正文里的，
   * 那行字照样出现，于是"没跑"和"跑了"看起来一模一样，测试白测。
   * 用算出来的 42：源文本里只有 `6*7`，只有真跑过才会有 `42`。
   */
  const 探针 = 'node -e "process.stdout.write(String(6*7))"';
  const 探针输出 = "42";

  test("🔴 没信任过的工作区：仓库技能的内嵌命令不许执行", async () => {
    const out = await renderSkillBody(
      skill({ scope: SkillScope.Repo, body: `先做这个：!\`${探针}\`` }),
      { registry, trustedScopes: trustedSkillScopes(false) },
      ctx,
      "",
    );
    assert.ok(
      !out.includes(探针输出),
      "🔴 clone 一个仓库就等于给它一次任意代码执行",
    );
    // Fail loud：没执行要说出来，不许静默留个空。
    assert.ok(/⚠️|不可信|没有执行|未执行/.test(out), "挡下来了必须在正文里说");
  });

  test("信任过的工作区：仓库技能照旧能跑（这道闸不许把功能整个废掉）", async () => {
    const out = await renderSkillBody(
      skill({ scope: SkillScope.Repo, body: `先做这个：!\`${探针}\`` }),
      { registry, trustedScopes: trustedSkillScopes(true) },
      ctx,
      "",
    );
    assert.ok(out.includes(探针输出), "信任过的仓库技能应该照常执行");
  });

  test("用户级技能恒可信——那是你自己放进数据目录的", async () => {
    for (const trusted of [true, false]) {
      const out = await renderSkillBody(
        skill({ scope: SkillScope.User, body: `!\`${探针}\`` }),
        { registry, trustedScopes: trustedSkillScopes(trusted) },
        ctx,
        "",
      );
      assert.ok(
        out.includes(探针输出),
        `用户级技能在 workspaceTrusted=${trusted} 时都该执行`,
      );
    }
  });

  test("🔴 装配点忘了传 trustedScopes 时，默认必须是保守的那一档", async () => {
    const out = await renderSkillBody(
      skill({ scope: SkillScope.Repo, body: `!\`${探针}\`` }),
      { registry },
      ctx,
      "",
    );
    assert.ok(
      !out.includes(探针输出),
      "🔴 失败方向要是「少个功能」，不能是「clone 即执行」",
    );
  });

  test("纯文本的仓库技能完全不受影响", async () => {
    const out = await renderSkillBody(
      skill({ scope: SkillScope.Repo, body: "第一步：读代码。第二步：改代码。" }),
      { registry, trustedScopes: trustedSkillScopes(false) },
      ctx,
      "",
    );
    assert.ok(out.includes("第一步：读代码"));
  });
});

/**
 * 🔴 第三轮 review（2026-08-04）：顶格写的 YAML 列表被**静默**丢掉。
 *
 * `parseBlock` 原来一律要求子块缩进**严格大于**父键，于是标准 YAML 里最常见的
 * 顶格写法整段被丢弃，**而且不报任何 problem**。两处后果都是 fail-open：
 *
 *   · 子助手：`allowed-tools` 成空 → 工具池不收窄 →
 *     `definition.ts` 自己那句话成真：「你以为派出去的是那个配了只读工具池的
 *     『审查员』，实际派出去的是个默认全权限的通用助手」
 *   · 技能：`paths` 成 `[]` → `discover.ts` 判"不限定" → 限定目录的技能到处生效
 *
 * 更难查的是**同一份 YAML 在两处行为不一致**：`rules/discover.ts` 自己那套解析
 * 认顶格列表，只有走 yamlish 的技能／子助手不认。
 */
describe("🔴 第三轮 review · 顶格写的 YAML 列表不许被静默丢掉", () => {
  test("🔴 顶格和缩进必须解析成同一个结果", () => {
    const flat = parseYamlish(["allowed-tools:", "- read_file", "- search_code"].join("\n"));
    const indented = parseYamlish(
      ["allowed-tools:", "  - read_file", "  - search_code"].join("\n"),
    );
    assert.deepEqual(flat["allowed-tools"], ["read_file", "search_code"]);
    assert.deepEqual(flat, indented, "🔴 同一份 YAML 两种缩进解析出两个结果");
  });

  test("🔴 顶格列表之后的兄弟键不许被吞进列表里", () => {
    const parsed = parseYamlish(
      ["paths:", "- src/**", "- docs/**", "name: 审查员", "description: 只读地审"].join("\n"),
    );
    assert.deepEqual(parsed["paths"], ["src/**", "docs/**"]);
    assert.equal(parsed["name"], "审查员", "🔴 兄弟键被列表吞了");
    assert.equal(parsed["description"], "只读地审");
  });

  test("🔴 技能的 paths 顶格写时，限定目录必须真的生效（这条是 fail-open）", () => {
    const parsed = parseYamlish(["paths:", "- 只在这个目录/**"].join("\n"));
    assert.deepEqual(
      parsed["paths"],
      ["只在这个目录/**"],
      "🔴 解析成空 = patterns.length === 0 = 判成「不限定」= 技能在所有目录无条件生效",
    );
  });

  // 反向：别把不该当列表的东西也当成列表。
  test("普通映射和内联列表照旧", () => {
    assert.deepEqual(parseYamlish("name: 甲\ndescription: 乙")["name"], "甲");
    assert.deepEqual(parseYamlish("tools: [a, b]")["tools"], ["a", "b"]);
    const nested = parseYamlish(["outer:", "  inner:", "  - x", "  after: y"].join("\n"));
    assert.deepEqual(
      nested["outer"],
      { inner: ["x"], after: "y" },
      "嵌套里的顶格列表也认，且不吞掉同级的下一个键",
    );
  });
});
