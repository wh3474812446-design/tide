/**
 * 网页抓取的 SSRF 防护 —— 第 187 项
 *
 * ## 为什么这个文件必须存在
 *
 * 另一条路是抓取前先问一次服务端的域名信誉接口，拿一份域名黑名单回来。
 * **那要有一个自己的服务撑着，我们没有。**
 * 所以第 187 项定的是**在本地做完整的 SSRF 防护**。
 *
 * ## 防的是什么
 *
 * 模型能决定抓哪个网址。如果不拦，一句「帮我看看 http://169.254.169.254/latest/meta-data/」
 * 就能让它去读云主机的元数据接口（那里放着临时凭证）；换成 `http://127.0.0.1:8080/`
 * 就能去读本机上任何一个没做鉴权的内网服务。**网页正文还会回到模型上下文里**，
 * 等于把内网内容读出来了。这类攻击叫 SSRF。
 *
 * ## 🔴 双闸（这是整份实现最要紧的一点，别简化掉）
 *
 * 就算开了"允许访问本地"，也**只有显式写 `localhost` / 回环字面量**才放行。
 * 一个公网域名解析到回环地址**仍然拦**。
 * 不这么做的话，攻击者只要把 `evil.example.com` 的 DNS 指向 `127.0.0.1`，
 * 「允许本地」这个开关就等于把整个内网开给了任意域名——这招叫 DNS 重绑定。
 */

import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { ErrorKind, TideError } from "../errors.ts";

/**
 * 允许在"开了本地访问"时通向回环的主机名／IP 字面量。
 *
 * 🔴 **公网域名解析到回环的情况不在此列**——那正是上面说的 DNS 重绑定。
 */
export function isExplicitLocalHost(host: string): boolean {
  let h = host.trim().replace(/\.$/, "").toLowerCase();
  // IPv6 字面量在 URL 里带方括号（`[::1]`）。
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  // 去掉 IPv6 的 zone id（`fe80::1%lo0`）。
  const percent = h.indexOf("%");
  if (percent !== -1) h = h.slice(0, percent);

  if (h === "localhost") return true;
  return isIP(h) !== 0 && isLoopbackAddress(h);
}

/** 把点分十进制转成 32 位整数，便于做网段判断。 */
function ipv4ToInt(ip: string): number | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  let out = 0;
  for (const part of parts) {
    // 不用 parseInt：它会把 "1abc" 当 1，那样 "1abc.2.3.4" 会被当成合法地址。
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const n = Number(part);
    if (n > 255) return undefined;
    out = out * 256 + n;
  }
  return out;
}

function inCidr(ipInt: number, base: string, prefix: number): boolean {
  const baseInt = ipv4ToInt(base);
  if (baseInt === undefined) return false;
  // 移位在 prefix=0 时行为特殊（JS 里 x << 32 等于 x），单独处理。
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return ((ipInt & mask) >>> 0) === ((baseInt & mask) >>> 0);
}

/**
 * IPv4 是否**不可全球路由**。
 * 依据：IANA IPv4 Special-Purpose Address Registry。
 */
function isNonPublicIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === undefined) return true; // 认不出的一律当不安全（保守）。
  return (
    inCidr(n, "0.0.0.0", 8) || // 本网络（RFC 1122）。含 0.0.0.0 未指定地址
    inCidr(n, "10.0.0.0", 8) || // 私网（RFC 1918）
    inCidr(n, "127.0.0.0", 8) || // 回环
    inCidr(n, "169.254.0.0", 16) || // 链路本地。**云元数据 169.254.169.254 在这段里**
    inCidr(n, "172.16.0.0", 12) || // 私网（RFC 1918）
    inCidr(n, "192.168.0.0", 16) || // 私网（RFC 1918）
    inCidr(n, "100.64.0.0", 10) || // CGNAT（RFC 6598），也常被云厂商用作元数据网段
    inCidr(n, "192.0.0.0", 24) || // IETF 协议专用（RFC 6890）
    inCidr(n, "192.0.2.0", 24) || // TEST-NET-1（RFC 5737）
    inCidr(n, "198.18.0.0", 15) || // 压测专用（RFC 2544）
    inCidr(n, "198.51.100.0", 24) || // TEST-NET-2
    inCidr(n, "203.0.113.0", 24) || // TEST-NET-3
    inCidr(n, "224.0.0.0", 4) || // 组播
    inCidr(n, "240.0.0.0", 4) // 保留（RFC 6890），含 255.255.255.255 广播
  );
}

/**
 * IPv6 里嵌的 IPv4（`::ffff:127.0.0.1`）。
 *
 * ⚠️ 这个形式是**双栈机器上 `localhost` 的常见解析结果**，
 * 漏掉它等于整条防线在双栈环境下失效。
 */
function ipv4Mapped(ip: string): string | undefined {
  return embeddedIpv4(ip, "::ffff:");
}

/** 一对 16 位十六进制段 → 点分十进制。`7f00:1` → `127.0.0.1`。 */
function hexPairToDotted(hi: string, lo: string): string {
  const h = Number.parseInt(hi, 16);
  const l = Number.parseInt(lo, 16);
  return `${(h >> 8) & 0xff}.${h & 0xff}.${(l >> 8) & 0xff}.${l & 0xff}`;
}

/** 按给定前缀抠出内嵌的 IPv4，两种写法都认（点分 / 十六进制）。 */
function embeddedIpv4(ip: string, prefix: string): string | undefined {
  if (!ip.startsWith(prefix)) return undefined;
  const rest = ip.slice(prefix.length);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(rest)) return rest;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
  if (hex?.[1] === undefined || hex[2] === undefined) return undefined;
  return hexPairToDotted(hex[1], hex[2]);
}

/**
 * 🔴 **IPv6 里内嵌 IPv4 的其它三种写法**（审查 P0-8）。
 *
 * `::ffff:` 那一种早就认了，但同样能指向 127.0.0.1 / 169.254.169.254 的还有：
 *
 * | 写法 | 例子 | 说明 |
 * |---|---|---|
 * | `::a.b.c.d` | `::127.0.0.1` | IPv4-compatible（已废弃，但解析器照样认） |
 * | `64:ff9b::/96` | `64:ff9b::169.254.169.254` | NAT64 众所周知前缀（RFC 6052） |
 * | `2002::/16` | `2002:7f00:1::` | 6to4，前缀后面 32 位就是 IPv4（RFC 3056） |
 *
 * 漏一种就等于给云元数据端点（`169.254.169.254`）留了一条路。
 */
function anyEmbeddedIpv4(lower: string): string | undefined {
  const mapped = embeddedIpv4(lower, "::ffff:");
  if (mapped !== undefined) return mapped;
  // NAT64：RFC 6052 的众所周知前缀。
  const nat64 = embeddedIpv4(lower, "64:ff9b::");
  if (nat64 !== undefined) return nat64;
  // 6to4：`2002:HHHH:LLLL::…`，前缀之后那 32 位就是 IPv4。
  const sixToFour = /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4})(?::|$)/i.exec(lower);
  if (sixToFour?.[1] !== undefined && sixToFour[2] !== undefined) {
    return hexPairToDotted(sixToFour[1], sixToFour[2]);
  }
  // IPv4-compatible：`::a.b.c.d`。放最后，免得把 `::1`、`::ffff:…` 抢了。
  if (lower !== "::1" && lower !== "::") {
    const compat = embeddedIpv4(lower, "::");
    if (compat !== undefined) return compat;
  }
  return undefined;
}

function isNonPublicIpv6(ip: string): boolean {
  const lower = ip.toLowerCase().split("%")[0] ?? "";
  const mapped = anyEmbeddedIpv4(lower);
  if (mapped !== undefined) return isNonPublicIpv4(mapped);

  if (lower === "::" || lower === "::1") return true; // 未指定 / 回环
  if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true; // 唯一本地地址 fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(lower)) return true; // 链路本地 fe80::/10
  if (/^ff[0-9a-f]{2}:/.test(lower)) return true; // 组播 ff00::/8
  return false;
}

/** 这个地址是否不可全球路由（该按内网／本机对待）。 */
export function isNonPublicIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return isNonPublicIpv4(ip);
  if (kind === 6) return isNonPublicIpv6(ip);
  return true; // 压根不是 IP：保守当不安全。
}

/** 回环，含 IPv4-mapped 形式（`::ffff:127.0.0.1`）。 */
function isLoopbackAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return inCidr(ipv4ToInt(ip) ?? 0, "127.0.0.0", 8);
  if (kind !== 6) return false;
  const lower = ip.toLowerCase().split("%")[0] ?? "";
  if (lower === "::1") return true;
  const mapped = ipv4Mapped(lower);
  return mapped !== undefined && inCidr(ipv4ToInt(mapped) ?? 0, "127.0.0.0", 8);
}

/**
 * 🔴 **双闸**：这个地址在这个主机名下是否该拦。
 *
 * 就算 `allowLocal` 开着，也只有**显式本地主机名**才能走回环；
 * 私网、链路本地（云元数据）**永不因这个开关放行**。
 */
export function isBlockedForHost(ip: string, host: string, allowLocal: boolean): boolean {
  if (!isNonPublicIp(ip)) return false;
  if (allowLocal && isLoopbackAddress(ip) && isExplicitLocalHost(host)) return false;
  return true;
}

/** 一个已经过闸的地址。`family` 是 4 或 6。 */
export interface VerifiedAddress {
  address: string;
  family: number;
}

/**
 * 解析主机名并确认所有解析结果都不在被拦网段里，**并把校验过的地址交出来**。
 *
 * `allowLocal` 由**配置**传进来，不从环境变量读——
 * 否则模型只要能写环境变量就能自己把这道闸放开。
 *
 * 🔴 **返回值不是给调用方看着玩的**：第 194 项要求拿这批地址去 `pinnedLookup`
 * 钉住真正建连时用的 IP。只校验不钉，就还留着 DNS 重绑定的窗口。
 */
export async function checkSsrf(url: URL, allowLocal: boolean): Promise<VerifiedAddress[]> {
  const host = url.hostname;
  if (host === "") {
    throw new TideError(ErrorKind.InvalidArgument, "网址里没有主机名");
  }

  // URL 里的 IPv6 字面量带方括号，`isIP` 不认，先剥掉。
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

  // 本身就是 IP 字面量：直接判，不用查 DNS。
  if (isIP(bare) !== 0) {
    if (isBlockedForHost(bare, host, allowLocal)) throw blocked(host, bare);
    return [{ address: bare, family: isIP(bare) }];
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(bare, { all: true });
  } catch (err) {
    throw new TideError(ErrorKind.Upstream, `解析不了域名 ${host}`, {
      cause: err,
      guidance: "确认域名拼对了、本机能上网。",
    });
  }

  if (addresses.length === 0) {
    throw new TideError(ErrorKind.Upstream, `域名 ${host} 解析不到任何地址`);
  }

  // 🔴 **任何一个**解析结果落在被拦网段就整个拒掉。
  // 不能"挑一个公网的用"——攻击者可以让域名同时解析到公网和内网地址。
  const bad = addresses.find((a) => isBlockedForHost(a.address, host, allowLocal));
  if (bad !== undefined) throw blocked(host, bad.address);

  return addresses.map((a) => ({ address: a.address, family: a.family }));
}

/**
 * 🔴 第 194 项：把**已经过闸的那批 IP** 钉给这一次连接。
 *
 * ## 这一步在防什么
 *
 * 光"先查 DNS、确认不是内网、再发请求"是不够的：发请求时底层会**再查一次 DNS**，
 * 而两次之间攻击者可以把域名改指到内网（这叫 DNS 重绑定）。校验过的是第一次的结果，
 * 真正连上去的是第二次的结果——闸就白设了。
 *
 * 办法是把这一步接管过来：`node:https` 允许调用方自己提供"域名怎么变成 IP"这个函数，
 * 我们直接返回刚校验过的那批地址，**根本不再查第二次**，窗口为零。
 *
 * ## 为什么这一步算领先项
 *
 * 常见的做法有两种，都没走到"钉住 IP"这一步：
 * - 一种是防护本身写得很完整，却**只接在 HTTP 钩子上，网页抓取那条路没接**，
 *   靠服务端的域名预检兜底——那是我们没有的资源。
 * - 一种是只做到**部分的 TOCTOU 缓解**，因为所用的 HTTP 客户端拿不到连接上的对端 IP。
 *
 * ⚠️ 回调有两种形态，都要认：要一个（给字符串 + family）和要全部（给数组）。
 */
export function pinnedLookup(verified: readonly VerifiedAddress[]): LookupFunction {
  return (hostname, options, callback) => {
    if (verified.length === 0) {
      // 到不了：`checkSsrf` 空结果会先抛。真到了就得响，不能默默放行去查真 DNS。
      callback(
        new TideError(ErrorKind.ExecutionFailed, `没有可用的已校验地址可钉给 ${hostname}`),
        "",
        4,
      );
      return;
    }
    if (typeof options === "object" && options !== null && options.all === true) {
      callback(
        null,
        verified.map((v) => ({ address: v.address, family: v.family })),
      );
      return;
    }
    const first = verified[0] as VerifiedAddress;
    callback(null, first.address, first.family);
  };
}

function blocked(host: string, ip: string): TideError {
  return new TideError(
    ErrorKind.PermissionDenied,
    `不抓 ${host}：它指向的 ${ip} 是本机或内网地址`,
    {
      // 这句是给模型看的，要让它别换个写法再试一次。
      guidance:
        "网页抓取只能抓公网地址，本机和内网一律不抓（防的是读到内网服务和云元数据里的凭证）。" +
        "确实要读本机服务，请用「跑命令」调 curl，那条路会走权限弹窗由用户过目。",
      context: { host, ip },
    },
  );
}
