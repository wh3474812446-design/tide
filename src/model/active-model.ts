/**
 * 当前生效的模型 —— 第 230 项（2026-08-01 拍板：`/model` 进程内切换）
 *
 * ## 它解决的问题
 *
 * 模型的几样东西被**装配时按值捕获**散在各处：接口窗口大小（压缩线、`/context`）、
 * 能不能看图（读文件工具）、模型名（状态栏、系统提示词）、以及 provider 本身
 * （主循环、验收流水线）。**换模型时得一处一处去改，漏一处就是一个静默错位**——
 * 比如压缩线还按 1M 算而实际模型只有 128K，你会在毫无预警的情况下撞穿窗口。
 *
 * 拍板定的是「把按值捕获改成惰性取值」，不是「补齐那几处」——
 * 后者正是这个项目一直在修的中间态：**这次补齐了，下次加一处又漏**。
 *
 * ## 为什么它自己实现 `ModelProvider`
 *
 * 🔴 **透明代理**：`AgentLoop`、`VerificationPipeline` 这些拿 `ModelProvider` 的地方
 * **一个签名都不用改**，拿到的就是这个对象；换模型之后它们下一次读
 * `provider.config.contextWindow` 自动就是新的（那几处本来就是实时读的）。
 *
 * 不这么做的话，要么给每个持有者加一个 `setProvider()`（于是同一件事有 N 份状态，
 * 换的时候漏一个就错位），要么把它们的签名全改成收 getter（改动面大且传染）。
 *
 * ## 🔴 这是「当前是哪个模型」的唯一一份状态
 *
 * 别在别处再存一份 provider 引用——存了就有两份，而这两份的分歧
 * **表现为"界面说在用 A、请求实际发给 B"**，是最难查的一类。
 */

import type { ResolvedModel } from "../config/settings.ts";
import type { ModelProvider, ModelRequest, StreamEvent } from "./provider.ts";

export class ActiveModel implements ModelProvider {
  private current: ModelProvider;

  constructor(initial: ModelProvider) {
    this.current = initial;
  }

  /**
   * ⚠️ 这里原来有个 `get inner()`，JSDoc 写着「只给需要判断身份的地方用」——
   * 2026-08-01 全量 review 查实**没有那样一个地方**：全项目唯一的读者是它自己的
   * 单测。装配点一律走 `active.config.*` / `active.alias`，
   * 唯一的 `instanceof` 判断（`RecordingProvider`）发生在装配时、拿的是局部变量。
   *
   * 删掉是因为它**邀请别人破坏这个类存在的理由**：拿到里面那个真 provider
   * 存下来，换模型时那份引用就不会跟着变——正是第 230 项要根治的形状。
   */
  get alias(): string {
    return this.current.alias;
  }

  get config(): ResolvedModel {
    return this.current.config;
  }

  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
    return this.current.stream(request, signal);
  }

  /**
   * 换到另一个模型。
   *
   * 🔴 **只换这一份引用，别的什么都不做**——窗口大小、能不能看图、状态栏上的名字
   * 都是从这个对象上实时读的，自动就跟上了。
   *
   * ⚠️ **系统提示词里那句「你正跑在模型 X 上」不在此列**：它是一条已经躺在对话里的
   * 消息，只能由调用方去重写（见 `commands/model.ts`）。
   * 这也是换模型**唯一**一处非惰性的连带修改，所以它被单独测着。
   */
  switchTo(next: ModelProvider): void {
    this.current = next;
  }
}
