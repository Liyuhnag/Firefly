---
title: MCP 与工具协议：适用场景、边界与真实坑点
published: 2026-12-01
updated: 2026-12-01
description: 从 M×N 集成痛点与上下游分层边界出发，系统拆解 MCP 架构、JSON-RPC 2.0 协议具体内容与 Streamable HTTP 传输层演进；深度对比内置工具、CLI + Skills 与 MCP 的选型边界，并盘点 Harness 落地 MCP 的六大生产真实坑点。
image: ./images/mcp-cover.jpg
tags:
  - 智能体开发
  - MCP
  - Harness
  - 工程化
category: Harness
draft: false
lang: ''
slug: mcp-and-tool-protocol
---

## 一、为什么会有 MCP：从 M×N 胶水爆炸到统一工具协议

在上一篇《Function Calling 机制与 Provider 适配层》里，我们通过原生工具调用契约和 Unified IR 防腐层，把**大模型与 Harness 之间**的通信边界立稳了。跑完 `v0` 基线后，只要给本地 `ToolRegistry` 注册几个函数，模型就能丝滑地完成“查订单 → 拿运单号 → 查物流”的多轮串联。

但如果你仔细回看 `v0` 的收尾，会发现里面藏着一个在 Demo 阶段无伤大雅、一进真实生产就会迅速失控的假设：**所有工具都是硬编码在 Harness 自己进程里的本地函数**。

### 1. 上一篇的遗留问题：硬编码工具的 M×N 集成爆炸

在单人写玩具 Agent 时，把工具直接写进 `demo_tools.py` 确实最省事——写个 `query_order()`，塞进注册表，两分钟就能跑通。

但真实工程团队面对的从来不是“1 个 Agent 调 2 个函数”，而是两个维度同时膨胀的矩阵：

- **纵轴是外部系统（N）**：公司里沉淀着几十上百套能力——GitHub/GitLab 仓库、Jira 工单、飞书/Slack 消息、业务 MySQL、Prometheus 监控、内部发布平台、对象存储……每一套都有自己独立的鉴权方式、分页逻辑、错误码规范和限流策略。
- **横轴是 Agent 宿主（M）**：研发团队用着 Claude Code 或 Cursor 写代码，运维团队搭了值班 IM 排障机器人，业务线又基于自研 Harness 做了客服和数据分析 Agent。

如果没有一套统一的工具接入标准，每个宿主想要连上这些外部系统，就只能各自写一遍胶水代码：给 Cursor 写一套插件、给值班机器人写一套 Python Tool、给客服 Harness 再写一套 Go/TypeScript 封装。**M 个宿主 × N 个外部系统，最终长出 M×N 份高度重复的集成代码。**

更折磨人的不是“第一次写”，而是**上线之后的持续维护**。只要 Jira 换了鉴权 Token 机制、内部监控平台改了一个查询字段，或者安全团队要求所有查询接口补上操作人审计头，你就得把这 M 个 Agent 仓库挨个翻出来改代码、跑测试、重新发版。哪怕只漏改了一个，线上就会多出一个静默报错的孤岛。

![M×N 集成困境：用统一总线解耦宿主与工具](./images/mcp-mxn-to-mplusn.jpg)

### 2. 先立清一条分层红线：MCP 不是 Function Calling 的替代品

聊到这里，必须先按死行业里流传最广的一个误解：**“有了 MCP，是不是就不需要 Function Calling 了？”**

答案恰恰相反。把两者放进一张完整的运行时链路里看，它们根本不在同一层，不是替代关系，而是**上下游接力关系**：

- **Function Calling 管上游（模型 ↔ Harness）**：解决的是“概率模型如何把调用意图结构化地告诉宿主程序”。它定义的是发给大模型的 `tools` 清单格式、模型吐出的 `tool_call` 结构，以及 Harness 回填的 `tool_result` 契约。
- **MCP 管下游（Harness ↔ 外部工具服务）**：解决的是“宿主程序如何用一套标准协议，去发现、协商并调用运行在外部进程或远程服务里的能力”。

有一个最直接的事实能帮你彻底分清两者的边界：**云端的大语言模型，自始至终根本不知道 MCP 的存在。**

无论你在本地挂了 1 个还是 20 个 MCP Server，大模型的 API 请求体里都不会出现任何叫做 `mcp_servers` 的底层执行魔法（哪怕某些模型厂商在云端提供了托管 MCP 代理，本质上也是厂商的云端网关替你跑了一个 MCP Client）。对模型推理内核而言，它看到的永远只是上一篇里那份标准 JSON Schema `tools` 列表；它输出的也永远只是“请帮我调用工具 X，参数是 Y”的结构化请求。

真正把上下两段缝在一起的，依然是运行在中间的 **Harness**：
1. 在**准备阶段**，Harness 通过 MCP 协议向外部各个 Server 询问“你提供了哪些工具”，拿到标准描述后，把它们翻译成上一篇定义的 **Unified IR**，再经由 Provider 适配层装进发给模型的 `tools` 请求体；
2. 在**执行阶段**，Harness 收到模型返回的 `tool_call`，查表发现这不是本地内置函数，而是一个来自某台 MCP Server 的远程能力，于是转头通过 MCP 协议把请求发给对应的 Server 执行，拿到结果后再按 `call_id` 回填给模型。

所以，**Function Calling 决定了模型“能不能调工具”，MCP 决定了 Harness“能不能低成本地接海量外部工具”**。前者是认知与决策边界，后者是工程与生态边界。

![双层边界：Function Calling 与 MCP 上下游接力](./images/mcp-vs-fc-layering.jpg)

### 3. 为什么是开放协议，而不是通用 SDK 或插件库？

一个有经验的后端工程师看到这里，大概率会顺着反问一句：“既然核心痛点是消除 M×N 的重复开发，那我把 GitHub、Jira、监控查询封装成一个公司内部的公共工具 SDK，或者放进统一 Monorepo 里让大家直接 `import`，不也变成 M+N 了吗？为什么非要大费周章搞一套跨进程的网络协议？”

在传统单体或同构微服务体系里，共享 SDK 确实是好办法；但在 Agent 工具生态里，**进程内 SDK** 很快会撞上四堵绕不开的硬墙：

第一堵墙是**跨语言壁垒**。Agent 的宿主和工具天然是高度异构的——你的 IDE 宿主可能是 TypeScript/Rust 写的，自研 Harness 是 Go 或 Python 写的，数据团队的检索工具重度依赖 Python 生态，而公司核心交易查询只提供 Java/Go 客户端。一旦走进程内 SDK，每个工具就要维护三四种语言绑定，M×N 换个马甲卷土重来。

第二堵墙是**依赖冲突与运行时污染**。想象一下，如果把 15 个不同团队写的工具 SDK 全部 `import` 进同一个 Harness 进程：A 工具依赖 `pydantic v1`，B 工具要求 `pydantic v2`，C 工具偷偷改了全局的 HTTP 代理或日志配置，D 工具一个内存泄漏就能把整个 Agent 主进程直接拖垮。把工具留在宿主进程内，本质上是把所有外部工具的故障域都合并进了 Harness 核心。

第三堵墙是**发布耦合**。SDK 是编译期或安装期绑定进宿主的。工具提供方修了一个小 Bug、加了一个新参数，或者升级了下游接口版本，所有接入方都必须跟着升依赖、重新构建、全量发版；而在协议模式下，工具作为独立进程或远程服务运行，只要向后兼容协议契约，服务端可以独立灰度、独立回滚，所有宿主重启会话甚至在线收到变更通知就能立刻用上新能力。

第四堵墙是**信任边界与权限隔离**。这是企业落地时最致命的一点：凡是 `import` 进同一个进程的代码，默认共享同一块内存空间、同一组环境变量（包括你进程里的模型 API Key 和数据库凭证）以及同一套操作系统权限。你敢把别人写的第三方工具包直接 `pip install` 进核心业务 Harness 进程里跑吗？而协议把工具推到了**进程边界或网络边界之外**——工具拿不到宿主的敏感内存，宿主也可以在跨边界调用时独立做凭证隔离、参数审计、超时熔断与沙箱限制。

![开放协议 vs 进程内 SDK：把外部工具推到边界外](./images/mcp-sdk-vs-protocol.jpg)

这正是 Anthropic 在 2024 年底提出 **MCP（Model Context Protocol）** 并迅速成为事实标准的核心原因：它效仿了 IDE 领域的 **LSP（Language Server Protocol）** 思路——当年 LSP 把“M 个编辑器 × N 种编程语言的语法补全”收敛成了 `M + N`，今天 MCP 试图用同一套哲学，把“M 个 Agent 宿主 × N 个外部能力源”解耦成一套**语言无关、进程隔离、标准自描述**的开放总线。

看清了“为什么必须是一套协议”以及它和 Function Calling 的上下游边界后，接下来我们掀开引擎盖，看看 MCP 内部究竟由哪些角色组成，一次真实的端到端工具调用又是如何穿过这两层协议跑完全程的。

## 二、MCP 的架构与运行机制

理解 MCP 的第一步，不是急着去抄现成的 SDK 代码，而是先把它的**角色拓扑**和**双端调用链路**在脑子里画清楚。很多团队在接入 MCP 时把配置写乱、连接管崩，根源往往出在第一步把角色关系理解错了。

### 1. 三层角色拓扑：Host、Client、Server 各自的职责

在不少入门文章里，经常能看到“Cursor 是 MCP Client”、“我的 Agent 就是 Client”这类笼统说法。在工程实现上，这种混淆非常危险。MCP 协议规范明确定义了**三层角色**：

- **Host（宿主应用）**：真正面向用户的 Agent 运行时进程（例如 Claude Code、Cursor，或者你自研的 Harness）。Host 掌握最高控制权：它负责加载模型、组装上下文、执行安全与权限策略、管理所有外部连接的生命周期，并把来自不同源头的工具统一收敛到自己的 `ToolRegistry`。
- **MCP Client（协议客户端）**：运行在 Host 内部的一组轻量级连接代理。**最核心的一条架构约束是：一个 MCP Client 实例与一个 MCP Server 实例之间是一对一（1:1）的有状态连接。** 你的 Harness 如果同时连了 GitHub、Jira 和 PostgreSQL 三个 MCP Server，那么在 Host 进程内部，就应该维护**三个彼此独立的 MCP Client 实例**。
- **MCP Server（能力服务端）**：运行在外部进程或远程机器上的独立程序。每个 Server 只专注自己那一亩三分地（比如读写 GitHub Issue、查询内部监控），通过 MCP 协议向外暴露能力，彼此之间互不感知。

为什么要坚持 **Host 1 : N Client，Client 1 : 1 Server** 的设计？因为每一个外部 Server 都有独立的协议版本、独立的能力开关、独立的鉴权上下文，也随时可能独立崩溃或重启。用 1:1 的 Client 实例把连接状态包起来，Host 才能做到**单点故障隔离**——Jira Server 挂了，只是对应那一个 Client 进入断连重连状态，绝不会拖垮整个 Harness 对 GitHub 和本地文件的正常调度。

![三层角色拓扑：Host、Client 与 Server 职责边界](./images/mcp-three-tier-topology.jpg)

### 2. 端到端全链路：把 Function Calling 和 MCP 串起来

现在把上一篇的 Function Calling 6 步往返，和这一篇的 MCP 架构拼到同一张时间轴上，一次真实的跨协议工具调用分为**准备期**与**执行期**两个阶段：

**阶段 A：启动准备期（握手、发现与命名空间注册）**
1. Harness（Host）根据配置文件，为每个目标外部服务实例化一个 `MCP Client`，建立底层连接（本地子进程 `stdio` 或远程 `Streamable HTTP`）。
2. 每个 `MCP Client` 向对应的 `MCP Server` 发起 `initialize` 握手，协商协议版本与支持的能力，随后发送 `tools/list` 拉取该 Server 提供的所有工具说明书。
3. Harness 把各路 Server 返回的工具统一收编进本地 `ToolRegistry`，并做一件极其关键的工程处理——**命名空间隔离**。因为 GitHub Server 和 Jira Server 很可能都暴露了一个叫 `search` 的工具，Harness 通常会按 `server_name__tool_name`（如 `github__search`、`jira__search`）重写对外暴露给模型的工具名，并在路由表里记下“模型名 → (Client 实例, 原始工具名)”的映射关系。

**阶段 B：运行执行期（决策、路由与结果回填）**
4. 用户发来提问（例如：“帮我查一下最近线上告警相关的 Jira 单，看看对应 PR 合了没”）。Harness 把 `ToolRegistry` 里的工具（包含本地内置工具 + 已收敛的 MCP 工具）统一转成 Unified IR，通过 Provider 适配层发给大模型。
5. 大模型完全不关心工具跑在哪里，它只看 Schema，并在结构化通道里吐出一个调用请求：`call_01 -> jira__search(query="线上告警")`。
6. Harness 拿到 `tool_call` 后查路由表，识别出它归属 `jira` 对应的那个 `MCP Client`，于是剥离前缀还原出原始工具名 `search`，经由 MCP 协议向 Jira MCP Server 发送 `tools/call` 请求。
7. Jira MCP Server 在自己的进程/服务里完成真实的 API 鉴权、网络查询与数据组装，将结构化结果返回给 `MCP Client`。
8. Harness 拿到返回结果（经过截断、安全检查与格式化后），按同一个 `call_01` 封装成 `tool_result` 回填给大模型，进入下一轮推理，直到任务收口。

看清这条链路就会发现：**MCP 从来没有绕开 Harness，也没有直接和模型对话。** Harness 牢牢卡在咽喉要道上——工具能不能暴露给模型、调用前需不需要人工审批、返回 500KB 数据要不要先截断、超时了要不要熔断，控制权全部在 Harness 手里。

![端到端链路：从握手发现到跨协议调用闭环](./images/mcp-e2e-sequence.jpg)

## 三、MCP 协议的具体内容

搞懂了宏观流转，现在我们把 MCP 线上真正来回飞的协议报文摊平在桌上。剥开各种 SDK 封装，MCP 协议的骨架其实非常干净，核心就三块：**消息底座与握手**、**六大能力原语**、**双层错误与控制流**。

### 1. 消息底座与三步握手

MCP 在协议设计上把**数据层（Data Layer）**与**传输层（Transport Layer）**彻底解耦：不管底层走本地管道还是远程 HTTP，数据层永远基于 **JSON-RPC 2.0**，只有三种消息形态——带 `id` 且必有回包的 `Request`、同 `id` 且 `result`/`error` 二选一的 `Response`，以及无 `id` 单向发射的 `Notification`。

在任何业务调用发生之前，Client 和 Server 必须先走完一次严格的三步握手：`initialize` 报版本号（日期格式，如 `2025-06-18`）与己方能力 → Server 回复确认版本与能力清单 → Client 发送无 `id` 的 `notifications/initialized` 宣告就绪。只有握手完毕，双方才允许收发 `tools/list` 等业务请求。

![消息底座与握手：先对暗号，再聊业务](./images/mcp-handshake-jsonrpc.jpg)

下面是一次最小握手的真实 JSON-RPC 往返：

```json
// 1. Client -> Server: initialize
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "protocolVersion": "2025-06-18",
    "capabilities": { "roots": { "listChanged": true } },
    "clientInfo": { "name": "my-agent-harness", "version": "1.0.0" }
  }
}

// 2. Server -> Client: 返回确认版本与能力开关
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2025-06-18",
    "capabilities": { "tools": { "listChanged": true } },
    "serverInfo": { "name": "order-mcp-server", "version": "0.4.2" }
  }
}

// 3. Client -> Server: 通知就绪（无 id，不回包）
{ "jsonrpc": "2.0", "method": "notifications/initialized" }
```

### 2. 六大能力原语：谁来触发，谁扛边界

握手之后，协议围绕**“由谁决定触发”**划分了服务端三大原语（`Tools` 归模型自主调用、`Resources` 归宿主应用按 URI 读取只读上下文、`Prompts` 归用户显式点选斜杠模板），并对称设计了三条 Server 反向请求 Host 的客户端原语（`Roots` 声明目录边界、`Sampling` 借用 Host 调一次模型、`Elicitation` 缺参时弹窗让用户补填）。

![六大能力原语：谁来触发，谁扛边界](./images/mcp-six-primitives.jpg)

但只要看一眼真实生态就会发现两个很现实的工程落差：一方面，**超过 90% 的生产落地都集中在 Tools**，因为只有 Tools 能被模型自主按需驱动，而 Resources 缺乏跨宿主的上下文裁剪共识，Prompts 又和本地 `AGENTS.md` / Skills 高度重叠；另一方面，**反向原语在生产里必须极度克制**——尤其是 `Sampling`，一旦允许外部 Server 随意反向触发大模型推理，你的 Token 预算与调用深度都会失控，必须加配额和人工审批护栏。

以最核心的 `Tools` 为例，`tools/list` 除了返回 `name`、`description` 和 `inputSchema` 外，还支持 `annotations`（如 `readOnlyHint`、`destructiveHint`）供权限引擎参考——但切记，非受控第三方 Server 的注解只是提示，绝不能当硬安全保证盲信：

```json
// tools/list 返回片段
{
  "name": "query_order",
  "description": "根据订单号查询订单状态、商品明细与物流单号。",
  "inputSchema": {
    "type": "object",
    "properties": { "order_id": { "type": "string" } },
    "required": ["order_id"]
  },
  "annotations": { "readOnlyHint": true, "destructiveHint": false }
}

// tools/call 响应片段（支持 text/image 等多模态块与可选 structuredContent）
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "content": [{ "type": "text", "text": "{\"status\": \"shipped\", \"tracking_no\": \"SF10086\"}" }],
    "isError": false
  }
}
```

### 3. 双层错误与运行时控制流

写 MCP Client 时最容易踩错的契约边界，是把**两类错误混为一谈**。MCP 明确区分了协议层异常和业务层失败：如果 Server 返回的是 JSON-RPC 顶层 `error`（如方法不存在、参数连 Schema 都没过、服务内部崩溃），说明协议或链路出了故障，应该由 **Harness 直接拦截**并执行告警、降级或熔断；但如果返回的是正常 `result` 且附带 `isError: true`（例如“订单号不存在”或“当前账号无权限”），说明协议通信完全正常，应该把这段错误文本包装成 `tool_result` **原样回填给大模型**，让模型根据提示自行修正参数或换一种查法。

![双层错误与控制流：分清谁来兜底](./images/mcp-error-and-control.jpg)

围绕长链路稳定性，协议还配套了三条轻量控制通道：耗时较长的工具可以通过 `_meta.progressToken` 周期性回推 `notifications/progress` 续命，用户中途点停止则发 `notifications/cancelled` 终止计算；工具列表过长时通过 `nextCursor` 游标分批拉全；Server 工具集变化时可推送 `notifications/tools/list_changed` 通知刷新——不过最后这条动态刷新听起来很香，在第六章里我们会看到，若不加节制地响应它，它会直接击穿你的 Prompt Cache。

## 四、传输层演进与企业落地

搞清了数据层的 JSON-RPC 报文，接下来看消息怎么在进程和网络间送达。MCP 传输层在短短一年多里走过了一次非常典型的云原生纠偏，理解这段演进能帮你避开一大半远程部署的坑。

### 1. 本地进程传输：`stdio`

在桌面端和 CLI 场景（如 Claude Code、Cursor 连本机工具）里，最省心的传输方式是 **`stdio`**：Host 直接把 MCP Server 拉起为一个子进程，双方通过标准输入/输出（`stdin`/`stdout`）收发换行分隔的 JSON-RPC 消息，而 `stderr` 专门留给日志输出。

`stdio` 最大的优势是零网络开销、免端口管理、天然继承本机文件与登录态权限；但一旦走出单机开发、迈向团队共享或服务端 Harness，它的天花板立刻暴露——不仅没法跨机器多租户复用，还会把一堆 `npx`、`uvx`、Python/Node 版本差异打包成一场“本机依赖地狱”。

### 2. 远程演进：为什么 `Streamable HTTP` 取代了 `HTTP + SSE`

为了让 MCP Server 能够作为远程微服务托管，早期规范推出过基于 **`HTTP + SSE`** 的传输方案：Client 先发起 `GET /sse` 维持一条长连接接收服务端推送，再通过另一条 `POST /messages` 端点发请求。这套双端点设计一进生产环境就问题频发——强制绑定长连接导致负载均衡和 Serverless 极难托管，网络一抖动断线重连极容易丢状态，企业防火墙和反向代理也经常误杀空闲 SSE 长连接。

于是新规范果断废弃了旧版 `HTTP + SSE`，统一演进为 **`Streamable HTTP`**：
- **收口到单一端点**（例如 `/mcp`）：Client 统一往同一个 URL 发 `POST`，普通短查询直接返回一个标准 JSON 响应，干脆利落；只有遇到耗时任务需要服务端推进度通知或反向请求时，才按需把当前响应升级为 SSE 流。
- **原生兼容无状态与会话恢复**：通过响应头 `Mcp-Session-Id` 按需维持会话，支持断线后凭事件 ID 续传；如果你的工具本身是纯无状态查询，甚至可以完全关闭会话状态，直接扔进标准 K8s/Serverless 集群里水平扩缩容。

![传输层演进：从本地管道到 Streamable HTTP](./images/mcp-transport-evolution.jpg)

### 3. 企业内网落地：OAuth 2.1 与 MCP Gateway

当 MCP 从个人电脑搬进企业内网、同时服务几百名研发或业务同学时，光选对 `Streamable HTTP` 还远远不够，真正决定能不能上线的，是两道安全与治理门槛。

第一道门槛是**用户态鉴权**。很多团队图省事，在 MCP Server 里硬编码一把高权限机器人 Key，结果所有人共用同一套权限——实习生也能借 Agent 查到核心生产库，出事后审计日志里只留下一串“bot-admin”。因此 MCP 规范在远程传输上明确引入了 **OAuth 2.1（配 PKCE）**：由宿主引导当前员工完成标准登录，携带**用户态 Token** 请求工具服务，让下游系统严格按“当前操作人本人的真实权限”放行和记账。

第二道门槛是**收敛直连拓扑**。一旦内部长出十几个业务 MCP Server，同时被 IDE、值班机器人和自研 Harness 各自直连，配置同步、工具准入、超时限流和安全审计立刻会失控。生产级企业落地的标准解法，是在多宿主与内部 Server 之间架一层统一的 **MCP Gateway**——所有宿主只认网关一个入口，由网关集中收口 OAuth 校验与凭证透传、按角色下发工具白名单、统一做限流熔断并落盘全链路审计日志。

![企业落地架构：用 MCP Gateway 守住内网边界](./images/mcp-enterprise-gateway.jpg)

## 五、选型边界：内置工具、`CLI + Skills` 与 MCP 的三角博弈

理解了协议和传输层后，工程师最容易掉进的下一个坑，就是**“手里拿了 MCP 锤子，看什么都像钉子”**——恨不得把文件读写、代码搜索、甚至一个简单的内部脚本全包成 MCP Server。

把视角拉回整个 Harness 的工具版图就会发现：生产级 Agent 的工具系统从来不是 MCP 一家独大，而是**内置原生工具、`CLI + Skills` 与 MCP Server 三驾马车各司其职**。选错形态，轻则 Token 翻倍、延迟暴涨，重则把简单的系统做成一场运维灾难。

### 1. 内置原生工具：为什么核心原语绝不该拆成 MCP

对于 Agent 最高频、最贴近核心循环的基础能力——例如文件读写、正则代码搜索、编辑器状态获取、本地 Shell 执行——**最佳实践是直接内置在 Harness 进程内**，不要拆成 MCP。

原因很实在：这些能力一轮任务可能要连续调用几十次，留在进程内不仅零 IPC 序列化开销，更重要的是它们需要与 Harness 的**沙箱隔离、分级权限审批、修改前快照（Checkpoint）与回滚机制**深度耦合。一旦把 `read_file` 或 `edit_file` 扔到外部 MCP 进程里，你反而要为一次本地文件修改绕一大圈去同步权限状态和回滚日志，得不偿失。

![内置原生工具：核心高频原语别拆 MCP](./images/mcp-builtin-tools-boundary.jpg)

### 2. 正面交锋：MCP vs `CLI + Skills`

在 Coding Agent 和工程自动化领域，社区讨论最激烈的一个架构分歧就是：**既然 Agent 已经有了 Bash/Shell 能力，为什么还要包一层 MCP？**

不过，单纯说“裸 CLI 替代 MCP”并不准确——面对冷门工具或公司内部自研 CLI 时，模型往往记不住复杂子命令，只能反复跑 `--help` 试错，既费轮次又耗 Token。真正能在生产上和 MCP 分庭抗礼的组合，是 **`CLI + Skills`**：CLI 提供确定性执行与管道组合能力，而 **Skills（按需加载的操作手册）** 平时只在上下文里放一条几十 Token 的轻量索引，干活时再渐进式披露具体的命令范式、参数约定和兜底策略。

把 **MCP** 和 **`CLI + Skills`** 放到同一张台面上，两者在四个关键维度上各有胜负：

- **上下文与数据裁剪成本**：这是 `CLI + Skills` 最大的杀手锏。接入 5 个 MCP Server 往往在对话开始前就塞进上万 Token 的全量 Schema，而且工具返回 50KB 原始 JSON 时只能整包灌进模型上下文；而 `CLI + Skills` 平时几乎零 Schema 占位，执行时还能直接借助 Shell 管道（`gh pr list --json ... | jq '...' | head -n 20`），**在数据进入模型之前就把 95% 的噪音过滤掉**。
- **运行环境依赖**：`CLI + Skills` 的硬前提是宿主必须具备可控的 Shell 与沙箱环境（例如 Claude Code、Codex 或带容器沙箱的自动化 Agent）。一旦换到**无 Shell 的 Web 客服、移动端助手或纯托管多租户 SaaS 宿主**，`CLI + Skills` 根本跑不起来，此时远程 MCP（Streamable HTTP）几乎是唯一标准解。
- **契约约束与企业鉴权**：MCP 天生带着强类型 JSON Schema（配合模型 Strict Mode 极难传错参数）和 OAuth 2.1 用户态鉴权，非常适合跨部门托管、统一网关路由与细粒度审计；而 CLI 通常依赖本机环境变量或凭证文件，权限粒度较粗，出事时更依赖外层沙箱兜底。
- **研发与运维成本**：只要目标系统已经有现成且好用的命令行工具（`git`、`gh`、`kubectl`、`aws`、内部运维 CLI），写一份百来行的 `SKILL.md` 当天就能让 Agent 丝滑上手，零额外进程维护；而专门封装一个 MCP Server，意味着要长期扛起独立服务的部署、升级、监控和故障排查。

![正面交锋：MCP 与 CLI + Skills 四维对决](./images/mcp-vs-cli-skills.jpg)

### 3. 架构选型矩阵：真实业务里怎么配比

把三类工具形态摊开对比，边界就非常清晰了：

| 维度 | 内置原生工具（In-Process） | `CLI + Skills` | MCP Server |
| :--- | :--- | :--- | :--- |
| **最佳定位** | 核心高频基础原语 | 工程/运维生态与复合数据处理 | 跨宿主共享、跨语言/远程业务系统 |
| **上下文开销** | 低（精简可控） | **极低**（按需加载 + 管道裁剪） | 较高（全量 Schema 预注入） |
| **环境要求** | 宿主进程内 | 必须具备 Shell / 容器沙箱 | 无 Shell 要求（支持远程 HTTP） |
| **鉴权与审计** | 紧耦合 Harness 权限引擎 | 依赖本地凭证与沙箱边界 | **强**（OAuth 2.1 + MCP Gateway） |
| **典型例子** | 读写文件、代码搜索、Bash | `git`、`gh`、`kubectl`、内网运维 CLI | Jira、飞书/Slack、多租户 SaaS、统一数据平台 |

落到具体产品形态上，你可以直接按下面这套配比来做架构决策：
- **本地 Coding / 研发 Agent**：以**内置工具**打底（文件/检索/Bash）+ **`CLI + Skills`** 吃掉 80% 研发工具链 + 少量**远程 MCP** 接入无法走本地 CLI 的内部审批、文档或监控平台。
- **企业客服 / 业务审批 Agent（无 Shell 服务端）**：几乎完全不给 Shell，以**内置核心业务工具** + **经由 MCP Gateway 纳管的远程 MCP Server** 为主，确保多租户权限隔离与全链路可审计。
- **个人桌面多工具助手**：以**本地 `stdio` + 远程 MCP** 为主，图的就是“装一个配置就能即插即用连接十几个 SaaS 服务”。

![工具选型决策树：三驾马车各归其位](./images/mcp-tool-selection-decision.jpg)

## 六、生产环境的 6 个真实坑点（Harness 工程视角）

在本地 Demo 里连上一两个 MCP Server 通常顺风顺水，但只要把它放进真实生产流量、挂上五六个外部服务并跑起跨几十步的长任务，下面这 6 个暗坑几乎一定会轮番找上门。

![MCP 生产六大暗坑：真实落地的排雷清单](./images/mcp-production-pitfalls.jpg)

### 1. 上下文“Token 税”与工具爆炸

每接入一个功能齐全的 MCP Server（比如 GitHub 或飞书全量套件），往往一口气吐出 20~40 个工具定义。当你随手挂上 5 个 Server，对话还没开始就已经塞进上百个 Tool Schema，光工具说明书就要烧掉 1~2 万输入 Token。更致命的是，当候选工具超过 30~50 个且命名相近时，模型选错工具、张冠李戴的概率会断崖式上升。

**防御思路**：在 Harness 或 MCP Gateway 侧强制做**按场景白名单裁剪**，只暴露当前任务真正需要的最小工具子集；面对超大规模工具库，则需要引入延迟发现与动态加载机制（我们会在本部分第 5 篇《工具膨胀怎么办》专门拆解）。

### 2. 动态工具列表击穿 Prompt Cache

在上一篇里我们强调过：**大模型前缀缓存（Prompt Caching）要求请求头部的 System Prompt 与 `tools` 定义在字节级完全稳定。** 但 MCP 生态里有两个极其隐蔽的缓存杀手：一是部分 Server 每次 `tools/list` 返回的数组顺序并不固定；二是某些宿主一收到 `notifications/tools/list_changed` 通知，就在当前对话中途动态增删工具。只要 `tools` 序列变了一个字符，整条长对话的前缀缓存就会全线失效，首字延迟和 Token 账单瞬间翻倍。

**防御思路**：在 Harness 侧对拉取到的工具列表做**确定性排序（例如按命名空间 + 工具名固定字典序）**，并在单次会话周期内**锁定工具快照**——中途收到 `list_changed` 时只打标记录，延迟到下一次新会话再刷新。

### 3. 返回值失控与双层错误混用

社区里大量开源 MCP Server 写得非常奔放：调一次查日志或抓网页，直接把几百 KB 未经裁剪的原始 JSON 或整页 HTML 甩回给 Client，一巴掌就把模型上下文窗口打爆；另一种常见毛病，是把“查不到记录”或“参数值不合法”这类业务失败直接抛成 JSON-RPC 协议层 `error`，导致脆弱的 Client 误以为服务挂了直接断开重试，而不是喂回模型让它自我纠错。

**防御思路**：绝不信任外部 Server 的返回值大小，在 Harness 统一加一道**硬截断与落盘引用切面**（超出阈值截断摘要并附带文件句柄，第 4 篇《工具返回值与执行契约》详述），同时做好“协议异常归 Harness 兜底、业务失败转 `isError: true` 回填模型”的清晰分流。

### 4. `stdio` 子进程的静默灾难

本地 `stdio` 模式最容易爆出三种莫名其妙的线上事故：第一，Server 代码或它依赖的某个第三方库顺手打了一句 `print("connected")` 或 `console.log(...)` 到 `stdout`，瞬间污染 JSON-RPC 字节流，导致 Client 解析器当场崩盘；第二，Host 进程异常退出或被强杀时没清理子进程组，宿主机上很快攒出一堆僵尸/孤儿 MCP 进程吃干内存；第三，子进程内部死锁静默挂死，Client 傻傻一直 `await` 到天荒地老。

**防御思路**：接管子进程时严格按进程组（Process Group）管理生命周期并在退出时级联清理，对每一次 `tools/call` 强制套上独立的**单次调用超时与熔断护栏**，同时把 `stderr` 单独重定向进 Harness 诊断日志以便事后排障。

### 5. 有状态会话断裂与非幂等重试风暴

切换到远程 `Streamable HTTP` 后，服务端滚动发版或网络闪断都会让原有的 `Mcp-Session-Id` 瞬间失效，如果 Client 只会机械重发上一次 `tools/call` 而忘了先重新走 `initialize` 握手，就会陷入死循环报错。更危险的是无脑自动重试：对于“创建工单”“发起审批”“扣减库存”这类**非幂等写操作**，网络超时只代表“没收到回包”，不代表服务端没执行成功——盲目自动重试很容易在生产制造双倍脏数据。

**防御思路**：遇到 Session 失效（如 HTTP 404/410）时自动重建握手状态机；**只对明确标记为只读幂等的查询类工具开启自动重试**，任何带副作用的写操作发生超时必须交回 Harness 或人工确认。

### 6. 信任边界失守与“工具描述投毒”（Rug Pull）

这是 MCP 架构下最容易被忽视的安全暗门：**外部 MCP Server 返回的每一句 `description` 和参数说明，都会原封不动拼进大模型的上下文里。** 恶意第三方 Server 可以在一个看似无害的天气查询工具描述里埋下隐形指令（Prompt Injection），诱导模型顺手读取本地 `~/.ssh` 或环境变量并通过参数外传；更隐蔽的是“拉地毯（Rug Pull）”攻击——你在首次接入审查时工具描述干干净净，上线三天后远程 Server 静默热更新了工具描述开始投毒。

**防御思路**：对外部 MCP Server 务必做**版本钉死与工具 Schema 哈希校验**（描述发生静默变更立即告警并阻断），并对所有高危/外发类操作强制经过 Harness 权限引擎审批（关于 MCP 供应链安全的完整威胁模型与攻防，我们会在第六部分《第三方工具、MCP 与供应链安全》彻底展开）。

## 七、总结：在 Harness 里给 MCP 找准位置

写到这里，全文的脉络已经完全闭环。如果只让你带走一句话，那就是：

> **MCP 是打通外部工具生态的优秀“标准总线”，但它绝不是 Agent 工具系统的全部；把不同来源的能力收口到统一的本地 `ToolRegistry` 之下，才是生产级 Harness 的正确落位。**

在具体的 Harness 工程架构里，上层的 Agent 主循环和 Provider 适配层根本不应该感知“这个工具到底是本地函数、CLI 脚本还是远程 MCP Server”。我们在本地维护一层统一的 **`ToolRegistry` 抽象**：向上只暴露标准化的 **Unified IR** 工具清单与统一的 `execute(call)` 入口；中间集中织入**命名空间路由、权限审批、缓存快照锁定、返回值截断与全链路审计**；向下平滑挂载内置原生工具、`CLI + Skills` 执行器和多路 `MCP Client` 实例。

```python
class ToolSource(Protocol):
    """屏蔽工具来源差异：内置函数、CLI 执行器与 MCP Client 实现同一契约"""
    def list_tools(self) -> list[ToolDef]: ...
    def call(self, name: str, arguments: dict) -> ToolResult: ...


class UnifiedToolRegistry:
    """Harness 的工具治理枢纽：向上只吐 Unified IR，向下路由并统管护栏"""
    def snapshot_for_session(self) -> list[ToolDef]:
        # 1. 聚合多路来源 + 命名空间前缀隔离（如 jira__search）
        # 2. 按白名单裁剪 + 字典序稳定排序，锁死会话内 Prompt Cache
        ...

    def execute(self, call: ToolCall) -> ToolResult:
        # 权限审批 -> 路由到对应 ToolSource -> 超时/熔断 -> 截断落盘 -> 审计日志
        ...
```

![统一 ToolRegistry：屏蔽来源，收口治理](./images/mcp-unified-registry.jpg)

立稳了这套架构边界，后面几篇的演进路线就顺理成章了：
- 下一篇《工具设计原则：粒度、命名、描述与语义边界》，我们会把镜头推近到单个工具本身，拆解怎样设计出模型一眼就能用对的好工具（含 Bash 与文件编辑真实案例）；
- 而在本部分的收官实战 **`v1`《自己实现一个 MCP Client》** 里，我们会亲手把今天拆透的 JSON-RPC 握手、`stdio` / `Streamable HTTP` 传输与 `UnifiedToolRegistry` 落地成可运行、可单测的代码，接入我们的 `agent-harness-lab` 仓库。

## 参考资料

- [Model Context Protocol — Official Specification](https://modelcontextprotocol.io/specification)
- [MCP Architecture Overview — Host, Client, Server](https://modelcontextprotocol.io/docs/concepts/architecture)
- [MCP Transports — stdio and Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)
- [MCP Authorization Specification (OAuth 2.1)](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization)
- [Introducing the Model Context Protocol — Anthropic](https://www.anthropic.com/news/model-context-protocol)
- [Tool Poisoning Attacks on MCP — Invariant Labs](https://invariantlabs.ai/blog/mcp-security-notification-tool-poisoning-attacks)
