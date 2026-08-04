/**
 * 提示词模板引擎 —— 第 51 项
 *
 * 第 51 项定的是「用模板引擎拼提示词，不用代码里的字符串拼接」。
 * 要害不是"看起来整齐"，是两件具体的事：
 *   1. **工具改名时所有引用自动跟随**（含参数描述）——不会再出现
 *      "说明书里提到的工具其实不存在"这种把模型带沟里的错。
 *   2. **第 52 项那套模板测试必须建立在模板引擎上**——没有统一语法就没法静态扫。
 *
 * ## 定界符为什么是 `${{ }}` 而不是 `{{ }}`
 *
 * 理由很实在：
 * 工具描述和报错信息里**会出现字面的 `{{ }}`**（比如教模型写 Go 的 `interface{}`、
 * 或者转义示例），用普通 Jinja 定界符会被引擎当变量吃掉。
 * 加一个 `$` 前缀，普通 `{{ }}` 就原样透传。
 *
 * ## 语法（只有三样，够用就好）
 *
 *   ${{ a.b.c }}                    变量插值，点路径
 *   ${% if a.b %} … ${% else %} … ${% endif %}    条件块
 *   ${% if not a.b %} … ${% endif %}              取反
 *   ${# 注释，渲染时整块消失 #}
 *
 * 定界符两侧可以加 `-` 裁掉相邻空白：`${%- if x %}`、`${% endif -%}`。
 * 不加会在条件块前后留下空行——中文提示词里那些空行很显眼。
 *
 * ## 🔴 两条硬要求
 *
 * **Fail loud**：路径查不到就抛错，不渲染成空串。
 * 第 52 项①那道守卫测试之所以存在，正是因为常见模板引擎会把未定义变量
 * 渲染成空串——一个漏了 if 守卫的工具名会静默变成空白，提示词里出现
 * "用  读文件"这种句子而没人发现。我们直接在渲染时炸，静态扫描是第二道。
 *
 * **确定性**（第 169 项）：渲染必须是纯函数——同样的模板 + 同样的上下文，
 * 两次渲染逐字节相同。所以这里不碰时间、不遍历无序集合。
 * 理由在第 16 项：我们只能靠隐式前缀缓存省钱，渲染只要有一处不确定，
 * 前缀就随机变化、缓存永远不命中，而且这种 bug 肉眼根本看不出来。
 */

import { ErrorKind, TideError } from "../errors.ts";

/** 上下文是一棵只读的普通对象树，叶子是字符串或布尔。 */
export type PromptValue = string | boolean | number | PromptContextTree;
export interface PromptContextTree {
  readonly [key: string]: PromptValue;
}

// ── 词法：把模板切成节点 ──────────────────────────────────────────────

// tsconfig 开了 erasableSyntaxOnly（Node 直接跑 .ts，enum 不可擦除），所以用对象常量。
const NodeKind = { Text: "text", Var: "var", If: "if" } as const;
type NodeKind = (typeof NodeKind)[keyof typeof NodeKind];

interface TextNode {
  kind: typeof NodeKind.Text;
  text: string;
}
interface VarNode {
  kind: typeof NodeKind.Var;
  path: string;
}
interface IfNode {
  kind: typeof NodeKind.If;
  path: string;
  negated: boolean;
  then: Node[];
  otherwise: Node[];
}
type Node = TextNode | VarNode | IfNode;

/** 一个标记：`${{ … }}` / `${% … %}` / `${# … #}` 三选一。 */
interface Tag {
  /** 标记在模板里的起止，用于切文本。 */
  start: number;
  end: number;
  type: "var" | "block" | "comment";
  /** 去掉定界符和空白裁剪符之后的内容。 */
  body: string;
  /** 左边要不要吃掉相邻空白。 */
  trimLeft: boolean;
  trimRight: boolean;
}

const CLOSERS: Record<string, string> = { "{": "}}", "%": "%}", "#": "#}" };
const TYPES: Record<string, Tag["type"]> = { "{": "var", "%": "block", "#": "comment" };

function scanTags(template: string): Tag[] {
  const tags: Tag[] = [];
  let cursor = 0;

  while (cursor < template.length) {
    const open = template.indexOf("${", cursor);
    if (open === -1) break;

    const marker = template[open + 2];
    if (marker === undefined || CLOSERS[marker] === undefined) {
      // 不是我们的定界符（比如正文里真的写了 `${`），跳过继续找。
      cursor = open + 2;
      continue;
    }

    const closer = CLOSERS[marker];
    const close = template.indexOf(closer, open + 3);
    if (close === -1) {
      throw new TideError(
        ErrorKind.Internal,
        `提示词模板里有没闭合的标记：${template.slice(open, open + 40)}…`,
        { guidance: `缺一个 ${closer}` },
      );
    }

    let body = template.slice(open + 3, close);
    const trimLeft = body.startsWith("-");
    if (trimLeft) body = body.slice(1);
    const trimRight = body.endsWith("-");
    if (trimRight) body = body.slice(0, -1);

    const type = TYPES[marker];
    if (type === undefined) {
      throw new TideError(ErrorKind.Internal, `提示词模板里有认不出的定界符：\${${marker}`);
    }

    tags.push({ start: open, end: close + closer.length, type, body: body.trim(), trimLeft, trimRight });
    cursor = close + closer.length;
  }

  return tags;
}

// ── 语法：标记序列 → 节点树 ────────────────────────────────────────────

interface BlockHead {
  path: string;
  negated: boolean;
}

function parseIfHead(body: string): BlockHead | undefined {
  const match = /^if\s+(not\s+)?([A-Za-z0-9_.]+)$/.exec(body);
  if (!match) return undefined;
  return { path: match[2] as string, negated: match[1] !== undefined };
}

function parse(template: string): Node[] {
  const tags = scanTags(template);

  /** 栈顶永远是"当前正在往里塞节点"的那个列表。 */
  const root: Node[] = [];
  const stack: Array<{ node: IfNode; inElse: boolean }> = [];
  let textFrom = 0;

  const current = (): Node[] => {
    const top = stack[stack.length - 1];
    if (!top) return root;
    return top.inElse ? top.node.otherwise : top.node.then;
  };

  const pushText = (raw: string, trimLeft: boolean, trimRight: boolean): void => {
    let text = raw;
    // 空白裁剪：`-` 吃掉紧挨着标记的空白（含换行）。
    if (trimLeft) text = text.replace(/[ \t]*\r?\n?$/, "");
    if (trimRight) text = text.replace(/^[ \t]*\r?\n?/, "");
    if (text !== "") current().push({ kind: NodeKind.Text, text });
  };

  /** 上一个标记有没有要求"右边裁掉空白"。 */
  let pendingTrimRight = false;

  for (const tag of tags) {
    pushText(template.slice(textFrom, tag.start), tag.trimLeft, pendingTrimRight);
    textFrom = tag.end;
    pendingTrimRight = tag.trimRight;

    if (tag.type === "comment") continue;

    if (tag.type === "var") {
      if (!/^[A-Za-z0-9_.]+$/.test(tag.body)) {
        throw new TideError(ErrorKind.Internal, `提示词模板里的变量名不合法：\${{ ${tag.body} }}`, {
          guidance: "只支持点路径，比如 tools.by_kind.read",
        });
      }
      current().push({ kind: NodeKind.Var, path: tag.body });
      continue;
    }

    // block
    const head = parseIfHead(tag.body);
    if (head) {
      const node: IfNode = {
        kind: NodeKind.If,
        path: head.path,
        negated: head.negated,
        then: [],
        otherwise: [],
      };
      current().push(node);
      stack.push({ node, inElse: false });
      continue;
    }
    if (tag.body === "else") {
      const top = stack[stack.length - 1];
      if (!top) throw new TideError(ErrorKind.Internal, "提示词模板里有没配对的 else");
      top.inElse = true;
      continue;
    }
    if (tag.body === "endif") {
      if (stack.pop() === undefined) {
        throw new TideError(ErrorKind.Internal, "提示词模板里有没配对的 endif");
      }
      continue;
    }
    throw new TideError(ErrorKind.Internal, `提示词模板里有认不出的块语法：\${% ${tag.body} %}`, {
      guidance: "只支持 if / else / endif",
    });
  }

  pushText(template.slice(textFrom), false, pendingTrimRight);

  if (stack.length > 0) {
    throw new TideError(ErrorKind.Internal, "提示词模板里有没闭合的 if（少了 endif）");
  }
  return root;
}

// ── 求值 ────────────────────────────────────────────────────────────

function lookup(ctx: PromptContextTree, path: string): PromptValue {
  let node: PromptValue = ctx;
  for (const key of path.split(".")) {
    if (typeof node !== "object" || node === null || !(key in node)) {
      // 🔴 Fail loud：查不到就炸，绝不渲染成空串（见文件头）。
      throw new TideError(ErrorKind.Internal, `提示词模板引用了不存在的变量：${path}`, {
        guidance: "要么补上下文里的这个字段，要么把它包进 ${% if %} 守卫里。",
      });
    }
    node = node[key] as PromptValue;
  }
  return node;
}

function renderNodes(nodes: readonly Node[], ctx: PromptContextTree, out: string[]): void {
  for (const node of nodes) {
    switch (node.kind) {
      case NodeKind.Text:
        out.push(node.text);
        break;
      case NodeKind.Var: {
        const value = lookup(ctx, node.path);
        if (typeof value === "object") {
          throw new TideError(
            ErrorKind.Internal,
            `提示词模板把一整个对象当变量插了：${node.path}`,
            { guidance: "变量只能是字符串、数字或布尔。" },
          );
        }
        out.push(String(value));
        break;
      }
      case NodeKind.If: {
        const value = lookup(ctx, node.path);
        const truthy = typeof value === "string" ? value !== "" : Boolean(value);
        renderNodes(truthy !== node.negated ? node.then : node.otherwise, ctx, out);
        break;
      }
    }
  }
}

/** 渲染一份模板。纯函数：同模板 + 同上下文 ⇒ 逐字节相同（第 169 项）。 */
export function render(template: string, ctx: PromptContextTree): string {
  const out: string[] = [];
  renderNodes(parse(template), ctx, out);
  return out.join("");
}

/**
 * 递归渲染 JSON Schema 里的每个 `description` 字段 —— 第 51 项那句「含参数描述」。
 *
 * 工具的参数说明里也会提到别的工具名（"别用这个，用 xxx"），
 * 不一起渲染就会漏成半套。嵌套对象／数组／`$defs` 里的也要渲染，一个都不能落下。
 */
export function renderSchemaDescriptions(
  schema: Record<string, unknown>,
  ctx: PromptContextTree,
): Record<string, unknown> {
  return renderAny(schema, ctx) as Record<string, unknown>;
}

function renderAny(value: unknown, ctx: PromptContextTree): unknown {
  if (Array.isArray(value)) return value.map((item) => renderAny(item, ctx));
  if (typeof value !== "object" || value === null) return value;

  const out: Record<string, unknown> = {};
  // 按原插入顺序遍历——第 169 项要求渲染确定性，键序不能变。
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[key] = key === "description" && typeof child === "string" ? render(child, ctx) : renderAny(child, ctx);
  }
  return out;
}

// ── 给第 52 项那套测试用的静态扫描口 ──────────────────────────────────

export interface TemplateReference {
  /** 变量的点路径。 */
  path: string;
  /** 它外面套着的所有 if 守卫（由外到内），取反的记成 `!path`。 */
  guards: readonly string[];
}

/**
 * 静态扫出模板里所有变量引用及其所处的守卫 —— 第 52 项①「守卫不变量」用。
 *
 * 另一条路是为扫描**手写第二个模板解析器**。
 * 我们直接复用上面那个，不再写第二份——两份解析器对不上才是新的 bug 源。
 */
export function collectReferences(template: string): TemplateReference[] {
  const refs: TemplateReference[] = [];
  const walk = (nodes: readonly Node[], guards: readonly string[]): void => {
    for (const node of nodes) {
      if (node.kind === NodeKind.Var) {
        refs.push({ path: node.path, guards });
        continue;
      }
      if (node.kind === NodeKind.If) {
        walk(node.then, [...guards, node.negated ? `!${node.path}` : node.path]);
        walk(node.otherwise, [...guards, node.negated ? node.path : `!${node.path}`]);
      }
    }
  };
  walk(parse(template), []);
  return refs;
}
