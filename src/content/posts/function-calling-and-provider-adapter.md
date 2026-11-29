---
title: Function Calling 机制与 Provider 适配层
published: 2026-11-28
updated: 2026-11-28
description: 从痛点由来、双端往返运行机制到协议四大构件与生产暗坑，系统拆解 Function Calling；横向对比 OpenAI、Anthropic 与 Gemini 三大厂商协议差异，并设计统一 Provider 适配层与最小 ReAct（v0）。
image: ./images/fc-cover.png
tags:
  - 智能体开发
  - Function Calling
  - Harness
  - 工程化
category: Harness
draft: false
lang: ''
slug: function-calling-and-provider-adapter
---

## 一、为什么会有 Function Calling

如果把大语言模型放回最朴素的软件视角，它本质上是一个被关在玻璃房里的“纯文本函数”：你往里塞一段文本，它吐出一段文本。不管参数规模有多大、推理能力有多强，在没有外部协议接通之前，它既读不到公司内网的数据库、查不到此刻的线上监控，也改不了你电脑里的任何一行代码。

要让模型从“只给建议的对话助手”变成“能查数据、能改代码、能调接口的智能体”，第一个必须解决的工程问题就是：**模型怎么把“我想调用某个外部能力、参数是什么”这件事，准确无误地告诉外层的宿主程序？**

### 1. 早期土办法：靠 Prompt“对暗号”

在主流模型厂商推出原生 Function Calling 之前，早期 Agent（例如初代 ReAct 实践）采用的是最直观的土办法——**在系统提示词里和模型口头约定一套文本格式**，再用正则表达式或字符串切分从模型的自然语言回复里“抠”出调用指令。

典型做法是在 System Prompt 里写满这类规则：“如果你需要查订单，请严格按下面格式输出，不要加任何多余解释”：

```text
Thought: 用户想查订单状态，我需要先查一下数据库。
Action: query_order
Action Input: {"order_id": "ORD-202601", "include_items": true}
```

宿主程序拿到这段文本后，用正则匹配 `Action:` 和 `Action Input:`，把后面的字符串丢进 `JSON.parse()`，拿到函数名和参数再去真正执行。Demo 里跑通三五次时，这套办法看起来轻巧又聪明；但只要放进真实生产环境，它几乎必然在四个地方反复崩盘。

### 2. 文本解析为什么在生产里撑不住

第一个绕不开的痛点是**格式漂移**。语言模型的本质是概率采样，哪怕提示词里加了十个“严禁”，它依然可能顺手在 JSON 外面套一层 Markdown 代码块、在字段值里漏转义双引号或换行符、多说一句“好的，我来帮你查一下”，甚至在长上下文后半段干脆忘了格式约定。外层工程师很快就会陷入一场无休止的补丁战——写越来越丑的容错正则、套 JSON 修复库、解析失败再打回模型重试，系统稳定性彻底建立在流沙之上。

更隐蔽的问题在于**自然语言与控制指令混在同一个通道里**。当文本既承载给人类看的解释，又承载给机器执行的命令时，边界是模糊的。比如模型在向用户说明排查思路时顺口举了个例子：“如果确认异常，后续可能会执行 `Action: cancel_order`”，脆弱的字符串解析器很容易把这句“举例”误判成真实调用请求。

与此同时，纯文本约定几乎无法提供**强类型契约**。把参数说明写在自然语言里，模型经常会把数字写成字符串、把枚举值拼成近义词、漏掉必填字段，或者干脆凭空捏造一个接口里不存在的参数名。到了需要**单轮并行调用多个工具**、或者在多轮交互里把每次调用与返回结果严格配对的场景，靠纯文本“对暗号”就彻底失控了。

![早期土办法为何必崩：Prompt 对暗号的四大痛点](./images/fc-prompt-regex-failures.png)

### 3. 破局思路：把“调用意图”升级为一等协议

工程师逐渐意识到，问题不在于“正则写得不够好”，而在于**让应用层去猜一段自由文本是不是函数调用，这件事本身就是反工程的**。既然模型和宿主程序之间需要高频、精确地交换调用指令，就必须把“请求调用工具”从普通文本里剥离出来，升级为一套**原生的、机器可读的一等协议**——这就是 **Function Calling**（也常被称为 Tool Use）诞生的原因。

它之所以能比手写 Prompt + 正则稳定一个数量级，靠的是模型侧和推理服务侧两层协同发力。

在**模型侧**，厂商通过专门的后训练（Post-training），喂给模型海量包含工具 Schema、多轮工具调用、参数纠错和拒绝无效调用的轨迹，并引入专用的结构化边界 Token。模型不再把工具调用当成普通自然语言去拼凑，而是原生学会了两件事：第一，准确判断当前该直接回复用户，还是该发起工具调用；第二，把调用意图输出到独立于普通回复文本之外的结构化通道里。

在**推理服务侧**，当开启严格 Schema 模式（Strict Mode）时，推理引擎还会进一步叠加**约束解码（Constrained Decoding）**：在逐个采样 Token 的过程中，引擎把你提供的 JSON Schema 编译成语法状态机，动态屏蔽所有会导致语法非法或违背字段类型的候选 Token。这样一来，模型生成的参数不再是“大概率像 JSON”，而是从解码数学上就被锁在合法结构之内。

![原生 Function Calling：双层保障立起一等协议](./images/fc-native-architecture.png)

说到底，Function Calling 解决的并不是“让模型自己跑代码”，而是**在概率模型与确定性宿主程序之间，立起了一道结构化、强契约、与自然语言彻底解耦的通信边界**。应用层从此告别了“靠正则猜模型想干嘛”的脆弱时代。

## 二、Function Calling 的运行机制

理解 Function Calling 最重要的一步，不是背各个厂商的 JSON 字段名，而是先在脑子里建立准确的运行时心智模型：**从头到尾，模型从来没有“执行”过任何工具。**

### 1. 先破除一个最大误区：模型从不执行工具

不少初学者在第一次跑通工具调用时，容易产生一种错觉——“我把查询数据库的工具给了大模型，大模型就去查了我的 MySQL”。事实恰恰相反：无论模型部署在云端 API 还是内网推理集群，它都碰不到你的本地文件系统、公司内网数据库或业务接口。跨过网络边界来回传递的，永远只有纯粹的结构化数据。

Function Calling 的本质，是一场**双端协作的请求—回填握手**：模型只扮演“决策者”，根据当前上下文提出一份结构化的调用申请（“请帮我调用 `query_order`，参数是 `order_id = ORD-202601`”）；而真正掌握函数指针、数据库凭证、权限校验和执行权的，始终是运行在你自己进程里的 **Harness**。

### 2. 一次单工具调用的 6 步往返生命周期

拿一个具体场景走一遍，控制权在模型和 Harness 之间的每一次交接就会一目了然。假设用户问：“帮我查一下订单 `ORD-202601` 现在发到哪了？”整个过程实际上跨越了**两次**独立的模型 API 请求，分为六个清晰步骤：

第一步是**声明注入**。Harness 在组装第一次模型请求时，除了放入系统指令和用户问题，还会附带一份当前可用的工具目录清单（每个工具的名称、用途说明和参数 JSON Schema），等于告诉模型：“你手边有这些工具可以申请调用。”

第二步是**模型采样调用意图**。模型读完问题和工具清单，发现靠训练记忆答不出来，于是放弃直接输出最终答案，转而在结构化调用通道里生成一条 `tool_call` 记录——包含本次调用的唯一编号（如 `call_01`）、目标工具名 `query_order` 和结构化参数 `{"order_id": "ORD-202601"}`，同时把本次生成的停止原因标记为 `tool_calls`。

第三步是**交出控制权**。这一刻，第一次模型 API 调用已经彻底结束了。模型回归无状态，不会在云端“挂起等待”；程序的执行控制权完整回到 Harness 手中。

第四步是**Harness 本地路由与真实执行**。Harness 检查响应的停止原因，发现不是普通回答而是工具调用请求，于是按函数名在本地工具注册表里找到对应实现，完成参数校验与权限检查后，真正发起内部数据库或微服务查询，拿到订单状态和物流信息。

第五步是**携带同 ID 回填结果**。Harness 不会只把查询结果单独扔给模型，而是把“用户问题 + 模型刚才发出的 `tool_call` 消息 + 一条标注了**同一个 `call_01`** 的 `tool_result` 执行结果消息”重新拼接成完整上下文，发起**第二次**模型请求。

第六步是**二次推理与收口**。模型在新的上下文中看到了自己刚才的申请和真实的执行结果，判断信息已经足以回答用户，于是生成最终的自然语言回复（停止原因变为 `stop` 或 `end_turn`），这次工具调用才算正式画上句号。

![Function Calling 6 步往返：模型只提请求，Harness 才执行](./images/fc-six-step-sequence.jpg)

### 3. 从单步到真实任务：多轮串联与单轮并行

把上面这套“请求 → 本地执行 → 回填再问”的 6 步往返放进一个循环里，就会自然生长出 Agent 运行时最常见的两种调用形态。

第一种是**多轮串联（Multi-turn Chaining）**，适用于后一步依赖前一步结果的场景。比如查完订单 `ORD-202601` 后，返回值里只有一个顺丰运单号 `SF10086`，模型在第二次推理里发现还不知道快递最新节点，于是不会急着收口，而是顺势再发起一次新的 `query_logistics(tracking_no="SF10086")` 调用；Harness 执行完再回填，直到第三轮模型拿到完整轨迹才给出最终答复。外界看起来像模型在连续思考办事，底层其实是 Harness 一次次把递增的历史喂回同一个无状态函数。

第二种是**单轮并行（Parallel Tool Calling）**，适用于多个子查询彼此独立的场景。比如用户问“顺便对比一下今天北京和上海的天气”，或者工程 Agent 需要同时读取三个不同模块的源码文件。现代支持并行调用的模型不会傻傻地走三轮往返，而是会在**同一次响应**里一次性返回多个带不同唯一编号（`call_01`、`call_02`、`call_03`）的 `tool_call`。Harness 识别到这一批彼此独立的只读请求后，完全可以在本地并发执行，把三个结果按各自的 `call_id` 全部收齐，再打包放进**下一次**模型请求里一次交回——不仅大幅压低了端到端延迟，也省下了多轮重复输入上下文的 Token 账单。

![复杂任务调用形态：多轮串联 vs 单轮并行](./images/fc-serial-vs-parallel.jpg)

### 4. 流式输出（Streaming）下的真实时序

真实生产应用几乎都会开启流式输出（Streaming）来降低首字延迟。一旦切到流式模式，控制流里还会多出一层细腻的时序配合：模型往往会先流式吐出一小段面向用户的过渡文本（比如“我先帮你查一下这个订单的物流状态…”），紧接着在同一条流里按 Token 碎片逐段吐出 `tool_call` 的函数名和 JSON 参数片段。

这时候 Harness 必须把两条流区别对待：普通文本片段可以实时推给前端展示，让用户立刻看到响应；而工具调用的参数片段**绝不能半途解析或抢跑执行**，必须在内存里按索引或 `call_id` 持续缓冲拼接，一直等到流式事件明确给出“调用结束”的终止信号后，才把拼装完整的参数交给本地执行器。关于流式分片拼接与异常截断的具体工程坑点，我们会在第四节专门展开。

![流式输出双轨时序：文本直出，参数缓冲](./images/fc-streaming-dual-track.jpg)

## 三、Function Calling 协议的具体组成

看清了动态的 6 步往返，接下来把网络里来回飞的 JSON 报文摊平在桌上。不管你对接的是 OpenAI、Anthropic 还是 Google Gemini，剥开各家字段命名的方言差异，一套完整的 Function Calling 协议在静态结构上永远由**四个核心构件**组成：**工具声明（Tool Definition）**、**调用控制（Tool Choice）**、**调用请求（Tool Call）** 与 **结果回填（Tool Result）**。

前两个构件装在 Harness 发往模型的**请求侧**，负责告诉模型“你有什么武器、这一轮允许怎么用”；后两个构件贯穿模型的**响应侧**与 Harness 的**反馈侧**，靠唯一的 `call_id` 像拉链一样咬合，把多次无状态的 API 请求缝成一条完整的因果链。

![Function Calling 协议组成：四大核心构件全景](./images/fc-protocol-four-parts-v2.png)

### 1. 工具声明（Tool Definition）：给模型看的接口说明书

工具声明是模型认识外部世界的唯一窗口。每一次发起模型请求时，Harness 都会把当前可用工具的声明数组塞进请求的 `tools` 字段里。下面是一份典型的 `query_order` 工具声明：

```json
{
  "type": "function",
  "function": {
    "name": "query_order",
    "description": "根据订单号查询订单基础状态、支付金额与物流单号。仅用于只读查询，不能修改订单。",
    "strict": true,
    "parameters": {
      "type": "object",
      "properties": {
        "order_id": {
          "type": "string",
          "description": "订单编号，例如 ORD-202601"
        },
        "include_items": {
          "type": "boolean",
          "description": "是否同时返回商品明细列表"
        }
      },
      "required": ["order_id", "include_items"],
      "additionalProperties": false
    }
  }
}
```

这份声明里的四个部分各司其职，缺一不可。`name` 既是模型选中工具时的第一视觉锚点，也是 Harness 在本地路由表里查找真实执行函数的唯一键；`description` 是决定模型“什么时候该调、什么时候不该调”的语义触发器——它不是写给人看的注释，而是直接参与模型决策的提示词。

`parameters` 则是一份标准的 **JSON Schema**，用 `type`、`properties`、`enum`、`required` 和字段级 `description` 精确约定入参契约；而 `strict: true`（以及 `additionalProperties: false`）则是发给推理引擎的开关信号——告诉它在采样参数时启用**约束解码**，把输出严格锁在给定 Schema 范围内，杜绝字段幻觉和语法残缺。

### 2. 调用控制（Tool Choice 与并行开关）：把决策阀门握在系统手里

很多时候，Harness 并不希望完全放任模型“想调就调”。协议为此提供了 `tool_choice` 与并行控制开关，让外层确定性代码可以在不同阶段精准拧紧阀门。

默认模式是 `auto`：模型自己权衡当前信息是否足够，决定直接用自然语言作答，还是发起一次或多次工具调用。但在特定节点上，另外三种模式非常关键。

当任务已经达到最大步数、或者只需要模型基于已有上下文做最终总结时，可以把模式设为 `none`——**保留 `tools` 声明不动，但禁止模型本轮发起调用**。之所以用 `tool_choice: "none"` 而不是直接删掉 `tools` 数组，是为了保住输入前缀的稳定，避免临门一脚击穿 **Prompt Cache**。

反过来，当业务流程明确要求模型必须先采集外部证据、绝不能凭记忆瞎猜时，可以把模式设为 `required`（在部分厂商协议里叫 `any`），强制模型本轮至少调用一个工具；而在某些确定性极强的子环节（例如要求模型必须调用 `extract_invoice` 完成结构化信息抽取），甚至可以直接指定目标工具名，强迫模型走完这一步再把控制权交回。

除了“调不调”，协议还通常提供 `parallel_tool_calls` 开关来控制**单轮能不能同时下发多个调用**。对于查天气、读文件这类纯只读探索，开启并行能大幅提速；但对于写数据库、改配置、发外部请求这类存在先后依赖或副作用冲突的场景，显式关闭并行开关往往能提前避开一大半并发脏状态。

![Tool Choice 调用阀门：四种模式与并行开关](./images/fc-tool-choice-modes.jpg)

### 3. 调用请求（Tool Call）：模型交出的机器可读申请单

当模型决定调用工具时，它返回给 Harness 的核心载荷不再只是一段纯文本，而是一条带有明确终止信号的结构化调用数组：

```json
{
  "finish_reason": "tool_calls",
  "message": {
    "role": "assistant",
    "content": "我先帮你查一下订单 ORD-202601 的当前状态。",
    "tool_calls": [
      {
        "id": "call_01",
        "type": "function",
        "function": {
          "name": "query_order",
          "arguments": "{\"order_id\":\"ORD-202601\",\"include_items\":false}"
        }
      }
    ]
  }
}
```

看这份报文，有四个字段决定了 Harness 下一步的分支走向。最关键的控制信号是 `finish_reason`：只有它等于 `tool_calls`（或对应厂商的 `tool_use`）时，才代表模型完整交出了工具调用申请；如果它等于 `stop`，说明模型已经直接收口答复；而如果它等于 `length`，则意味着输出触及了 `max_tokens` 上限，此刻哪怕报文里出现了半截 `tool_calls`，参数也已经被截断损坏，绝不能直接拿去执行。

在具体的 `tool_calls` 列表里，每一项都由三要素构成：`id` 是本轮生成的唯一调用标识，后续回填结果全靠它对号入座；`name` 指向要触发的本地函数；`arguments` 则是模型按 Schema 填好的入参载荷（注意：在 OpenAI Chat Completions 协议里它是一个**转义后的 JSON 字符串**，而在 Anthropic / Gemini 协议里它直接是已解析的 JSON 对象）。另外，模型有时还会顺带在 `content` 里附上一句过渡文本，它只是给用户看的提示，不影响机器执行。

### 4. 结果回填（Tool Result）：把无状态多轮缝合起来的“拉链”

Harness 在本地执行完 `query_order` 后，需要把真实结果包装成一条 `Tool Result` 消息，紧跟在刚才那条 `assistant` 消息之后，一并送回下一次模型请求：

```json
{
  "role": "tool",
  "tool_call_id": "call_01",
  "content": "{\"order_id\":\"ORD-202601\",\"status\":\"shipped\",\"tracking_no\":\"SF10086\"}"
}
```

结果回填看似只有两个字段，实则藏着整套协议里最硬的一条结构铁律：**一一配对与紧邻顺序**。如果上一条 `assistant` 消息里发出了三个 `tool_calls`（`call_01`、`call_02`、`call_03`），那么紧接着的历史消息里就必须集齐对应的三条 `tool_result`，一个都不能少，且 `tool_call_id` 必须严格一致——哪怕其中某一个工具执行超时、报错或者被权限引擎拦截拒绝了，Harness 也必须老老实实构造一条带着相同 `call_id` 的错误回填结果（许多协议还原生提供 `is_error: true` 标记），把失败原因告诉模型，而不是悄悄把这条调用删掉或跳过。

正是这根由 `call_id` 串起的“拉链”，让完全无状态的大语言模型在下一轮请求里准确知道“哪一份数据对应我刚才发起的哪一次申请”，从而支撑起跨几十轮的复杂工具调用链。

## 四、生产环境里的典型暗坑

协议本身看着干净利落，但真正把 Function Calling 接入生产流量、扛住并发、中断、弱模型和长对话之后，几乎每个团队都会在下面五个底层细节上栽跟头。

### 1. `tool_call_id` 孤儿与会话污染：为何一取消或裁剪就报 400

前面提到，协议要求每一条 `tool_call` 都必须紧跟着对应的 `tool_result`。但在真实系统里，这条铁律极其容易被三种日常操作悄悄破坏：工具执行到一半用户点击了“停止生成”；某个工具抛了未捕获异常直接跳出了循环；或者上下文治理模块按消息条数做滑动窗口裁剪时，一刀切在了 `assistant(tool_calls)` 和 `tool_result` 中间。

只要对话历史里留下哪怕一个没有配对回执的“孤儿 `tool_call`”，或者多出一条找不到源头的“悬空 `tool_result`”，下一次请求发给模型 API 时就会立刻返回 `HTTP 400`，整条会话从此彻底瘫痪，用户发什么都报错。

工程上的根治办法只有一条：**在状态存储和上下文裁剪眼里，必须把一条 `assistant(tool_calls)` 连同它对应的全部 `tool_result` 视为不可拆分的原子事务块。** 写历史时成组提交；遇到用户中断、权限拒绝或执行超时，Harness 必须自动补齐一条携带相同 `call_id` 的合成回执（例如 `{"status": "cancelled_by_user"}`）；做历史驱逐时，也只能整组一起保留或整组一起丢弃，绝不允许拦腰截断。

![tool_call_id 孤儿陷阱：必须按原子事务块治理](./images/fc-tool-call-atomic-pair.png)

### 2. 流式分片拼接的隐藏陷阱：按索引重组、空参数与半截截断

开启 Streaming 之后，新手最容易写出“把收到的 `arguments` 字符串直接拼起来再 `JSON.parse()`”的脆弱代码，一上线就会撞上三个经典边界条件。

第一是**并行调用的增量交织**。单轮返回多个并行 `tool_calls` 时，流式分片并不保证先把第一个调用吐完再吐第二个，而且像 OpenAI 等协议往往只在每个调用的首个分片里带上 `id` 和 `name`，后续参数分片只携带数组下标 `index` 和增量片段。解析器必须维护一张以 `index` 为键的拼接缓冲表，分别累计各自的 `id`、`name` 与 `arguments`，而不能把所有分片揉进同一个字符串变量。

第二是**无参工具的空字符串陷阱**。调用诸如 `get_current_time()` 这类不需要参数的工具时，不同模型或网关有的返回 `"{}"`，有的干脆吐出空字符串 `""` 或纯空白。解析前如果直接调用 `JSON.parse("")`，本地进程立刻抛异常；稳妥的做法是对空串统一归一化为空对象 `{}`。

第三是**触顶 `max_tokens` 导致的半截 JSON**。当单轮输出达到最大长度上限（`finish_reason` 为 `length` / `max_tokens`）时，流里拼出来的参数往往停在 `{"order_id": "ORD-20` 这种半截残片上。Harness 必须先检查终止原因，一旦确认是截断而非正常 `tool_calls`，直接走截断恢复策略，绝不把残片送进执行器。

### 3. Strict Mode 并非银弹：JSON Schema 方言坑与畸形参数兜底

很多人以为给工具加上 `strict: true` 就高枕无忧了，但跨模型落地很快会发现：**几乎每家厂商只支持 JSON Schema 的某一个“私有子集”。**

比如 OpenAI 的 Strict Mode 要求 `properties` 里的每一个字段都必须写进 `required`（可选参数只能写成 `["string", "null"]` 联合类型），且每一层嵌套对象都必须显式声明 `additionalProperties: false`，同时拒绝 `minimum`、`maxLength` 等部分校验关键字；Google Gemini 对 `$ref`、`additionalProperties` 以及复杂 `oneOf` 的支持限制更严；而当你切换到开源模型或关闭 Strict Mode 时，模型偶发输出尾逗号、未转义换行符，甚至把数组参数错塞成转义字符串（`"ids": "[1, 2, 3]"`）的情况依然屡见不鲜。

因此，生产级 Harness 必须守住一条安全底线：**永远把模型吐出来的工具参数当成不可信的外部用户输入。** 在真正调用业务函数之前，本地必须先过一道严格的类型反序列化与业务校验（如 Zod / Pydantic）；更关键的是，解析或校验失败时**不要让整个任务崩溃**，而是把“具体哪个字段缺了、期望什么类型”包装成一条带原 `call_id` 的错误 `tool_result` 送回模型——现代模型拿到清晰的字段报错后，绝大多数时候下一轮就能自己把参数改对。

### 4. 推理模型（Thinking Block）的跨轮原样回传铁律

进入推理模型时代（例如 Claude Extended Thinking、OpenAI 推理系列的加密 reasoning item、Gemini 的 thought signature），工具调用多出了一项极易被老代码忽略的新协议约束。

在推理模型开启思考模式后，一次发起工具调用的助手响应里往往同时包含两类块：一块是带着不透明校验签名（`signature`）的 `thinking` 思考块，另一块才是 `tool_call` 调用块。如果旧版 Harness 沿用“只存纯文本 + `tool_calls`，把不认识的思考块随手丢掉”的做法，在把 `tool_result` 送回下一轮请求时，轻则导致模型在任务中途丢失推理上下文、出现明显的逻辑退化，重则直接触发厂商接口的签名校验失败报错。

正确的处理规则是：**在同一个任务回合的多轮工具往返期间，必须把模型返回的 `thinking` 块及其签名作为受保护的一等结构块原样保留并按原序回传**；只有在开启全新的独立用户对话、或跨会话持久化归档时，才按对应厂商的规范决定是否剥离。

### 5. `tool_choice: "required"` 错配在循环里引发的死循环

最后一个坑非常低级，却在线上复现率极高：工程师为了确保 Agent 第一步必须先查库而不瞎猜，在调用封装里把 `tool_choice: "required"` 写进了循环的公共请求参数里。

结果第一轮模型乖乖查完数据库，Harness 把准确结果回填进第二轮请求——但因为第二轮请求里依然带着 `tool_choice: "required"`，模型被协议强行剥夺了“直接回答用户”的权利，只好被迫再调一次一模一样的查询接口，如此周而复始，直到撞上最大步数上限把预算烧光。

记住这条简单却保命的工程约定：**`required` 或指定工具名永远只能作为单步门控使用**——一旦目标工具执行完成，循环必须立刻把下一轮的 `tool_choice` 自动重置回 `auto`（并在接近步数上限的最后一轮切为 `none` 强制收口）。

![Function Calling 生产排雷：五大高频暗坑与兜底](./images/fc-production-pitfalls-map.png)

## 五、为什么需要 Provider 适配层：三大协议横评

看完了标准协议和底层暗坑，很多团队在写第一个 Agent 时依然会做一件看起来最省事的决定：直接 `import openai` 或 `import anthropic`，把厂商 SDK 返回的原始消息对象一路透传进主循环、上下文管理器甚至数据库检查点里。

这种做法在 Demo 阶段确实快，但只要系统真正进入生产演进，你会发现这笔债还起来极其昂贵。

### 1. 直连单家 SDK 的真实代价：当核心运行时长满厂商方言

第一个立刻撞上的天花板是**模型路由与故障降级被锁死**。真实业务几乎不可能永远只调一家厂商的一个模型——复杂规划需要强推理模型，高频抽取和摘要适合切便宜快速的小模型，上游遇到 429 限流或区域故障时需要秒级降级到备选供应商。如果业务循环直接读写某一家 SDK 的专有字段，每新增一个模型，循环代码、流式解析和上下文裁剪就要多长出一套 `if provider == ...` 的胶水分支。

更深远的内伤在于**持久化状态与观测资产被单家格式绑架**。长任务引擎存进数据库的 Checkpoint 快照、可观测系统落盘的 Trace 轨迹、离线评测集里的多轮回归样本，如果直接存的是某一家 API 的原始报文（比如 OpenAI Chat Completions），未来哪怕只是同厂商升级到新版 Responses API，或者切到 Anthropic / Gemini，历史会话全部无法直接恢复与回放。

甚至很多人以为“现在大家都提供 OpenAI 兼容接口（OpenAI-compatible），直接全走它就行了”，但在真实工程里，所谓的“兼容接口”往往只是**表层字段兼容**：到了 `strict` 模式校验、`developer` 与 `system` 角色、并行 `tool_calls`、流式末包的 `usage` 统计、推理模型的 `reasoning_content` / `thinking` 块以及 Prompt Cache 命中指标上，各家依然充满方言差异。不把这层差异关进独立的适配层，核心代码早晚会被无数特判彻底腐蚀。

### 2. 三大主流协议的六维横向拆解

为了看清适配层到底要消化哪些差异，我们把当前生产里最主流的四套协议——**OpenAI Chat Completions**、**OpenAI Responses API**、**Anthropic Messages API** 和 **Google Gemini API**——放在同一张对照表里逐维拆开：

| 协议维度 | OpenAI Chat Completions | OpenAI Responses API | Anthropic Messages API | Google Gemini API |
| :--- | :--- | :--- | :--- | :--- |
| **工具声明结构** | `tools[].function.parameters` | 扁平化 `tools[].parameters` | `tools[].input_schema` | `tools[].functionDeclarations[].parameters` |
| **调用请求形态** | `assistant.tool_calls[]`（`arguments` 为 JSON 字符串） | 顶层 `output[]` 中的 `function_call` 项（`arguments` 为字符串） | `content[]` 中的 `tool_use` 块（`input` 为已解析对象） | `parts[]` 中的 `functionCall`（`args` 为已解析对象） |
| **结果回填位置** | 独立消息 `role: "tool"` + `tool_call_id` | 独立输入项 `type: "function_call_output"` + `call_id` | 挂在 `role: "user"` 的 `content[]` 内（`tool_result` + `tool_use_id`） | 挂在 `role: "user"` 的 `parts[]` 内（`functionResponse` + `name` / `id`） |
| **错误语义字段** | 无独立字段，靠 `content` 内容表达 | 同左 | 原生一等字段 `is_error: true` | 在 `response` 对象内约定错误结构 |
| **流式事件模型** | `choices[].delta.tool_calls[]` 按 `index` 增量拼串 | 强语义事件流（`response.function_call_arguments.delta` / `.done`） | 内容块事件流（`content_block_start` / `input_json_delta` / `stop`） | 增量 `candidates[].content.parts[]` |
| **缓存与推理块** | 自动前缀缓存；兼容扩展字段 | 自动前缀缓存 + 加密 `reasoning` 项与 `previous_response_id` | 显式 `cache_control: { type: "ephemeral" }` 断点 + 带 `signature` 的 `thinking` 块 | Context Caching 资源对象 + `thoughtSignature` |

![三大厂商协议横评：OpenAI vs Anthropic vs Gemini](./images/fc-three-providers-diff.png)

### 3. 最容易把直连代码写崩的三处语义鸿沟

对照上面这张表，有三个差异不只是“改个字段名”那么简单，而是直接影响上层状态机和上下文结构的设计。

第一处是**字符串载荷与对象载荷的差异**。OpenAI 协议把 `arguments` 设计成转义后的 JSON 字符串，方便在流式传输里逐字节追加，但也意味着它在反序列化前允许携带语法残缺的脏串；而 Anthropic 和 Gemini 在非流式响应里直接给出已解析好的 JSON 对象，但在流式阶段 Anthropic 又通过 `input_json_delta` 吐出字符串碎片。适配层如果不把入参统一收束成规范结构（同时保留原始字符串用于排障回放），上层执行器就得写两套解析逻辑。

第二处是**消息角色与连续消息的约束差异**。在 OpenAI Chat Completions 里，`tool` 是一个独立的一等角色，你可以把三条并行工具结果作为三条连续的 `role: "tool"` 消息依次追加；但在 Anthropic Messages API 里，工具结果必须作为 `tool_result` 内容块放进 `role: "user"` 消息的 `content` 数组中，并且协议严格要求 `user` 和 `assistant` 必须交替出现——如果业务层习惯性连续推入两条 `user` 消息，或者把三条 `tool_result` 拆成三条独立的 `user` 消息发过去，Anthropic 会直接报错拒收。

第三处是**隐式自动缓存与显式缓存断点的差异**。OpenAI 对超过阈值且前缀一致的输入自动触发 Prompt Cache；但 Anthropic 需要调用方在系统提示词末尾、最后一个工具声明或历史检查点上显式打上 `cache_control` 断点标记，否则长上下文缓存完全不会生效。换句话说，如果你的内部消息结构里连“缓存断点意图”的抽象都没有，切到 Anthropic 时账单和延迟就会瞬间暴涨。

![跨厂商三处语义鸿沟：不只是换个字段名](./images/fc-semantic-gaps.png)

## 六、Provider 适配层的架构设计

看清了跨厂商的方言差异与三处语义鸿沟，解法在软件架构里其实非常经典：**在核心运行时（Loop、Context、State、Observability）与外部模型 API 之间立起一道防腐层（Anti-Corruption Layer）。**

这道防腐层的核心原则只有一句话——**系统内部永远只讲一套干净的统一中间表示（Unified IR），一切厂商方言全部止步于最外层的适配器。**

### 1. 统一内部中间表示（Unified IR）：核心系统只讲一种语言

设计 Unified IR 时，最关键的一个取舍是**放弃 OpenAI 早期那种“`content: string` 外挂一个可选 `tool_calls` 数组”的扁平消息模型，改用“一条消息 = 一组带类型的 `ContentBlock`”的块模型**。原因很现实：在多模态、思考块（Thinking）和并行工具调用并存的时代，块模型天然是所有主流厂商协议的最大超集，向任何一家翻译都不会丢语义。

一套生产够用又不臃肿的 Unified IR 通常包含四个核心结构：

第一是**消息内容块（`ContentBlock`）**，明确划分四种一等块：`TextBlock` 承载给用户看的自然语言；`ThinkingBlock` 承载推理模型的思考内容，并预留不透明字段原样透传厂商签名（如 `signature` / `provider_meta`）；`ToolCallBlock` 同时保留 `id`、`name`、反序列化后的 `args` 对象以及原始 `raw_arguments` 字符串（便于故障回放与非法 JSON 诊断）；`ToolResultBlock` 则承载配对的 `call_id`、`content` 以及一等的 `is_error` 布尔标记。

第二是**统一请求契约（`ModelRequest` 与 `ToolDefinition`）**。除了 `system`、`messages`、`tools`、`tool_choice`、`parallel_tool_calls` 和采样参数外，应在结构里显式预留可选的**缓存断点意图（`cache_breakpoint`）**——由调用方声明“这里希望作为缓存前缀边界”，至于具体怎么落地，交给各家适配器自己处理。

第三是**统一响应与用量（`ModelResponse`）**。把各家五花八门的停止状态（`stop`、`end_turn`、`STOP`、`tool_calls`、`tool_use`、`length`、`max_tokens`）全部收束成有限的几个内部枚举值（`end_turn`、`tool_calls`、`max_tokens`、`refusal`）；把账单与性能统计统一归一化为 `input_tokens`、`output_tokens`、`cache_read_tokens` 和 `cache_write_tokens`，让上层成本监控与 Prompt Cache 看板彻底与厂商脱钩。

第四是**统一流式事件（`StreamEvent`）**。不管是 OpenAI 按下标推的增量 JSON 串，还是 Anthropic 的 `content_block_start / delta / stop`，进入核心运行时前全部收敛成一条强语义事件流：`text_delta`、`thinking_delta`、`tool_call_start`、`tool_call_delta`、`tool_call_done`、`message_done` 与 `error`。上层 Loop 从此只需要写一套流式消费状态机。

### 2. `ModelProvider` 接口与双向翻译管道

有了 Unified IR，所有具体厂商实现（`OpenAIProvider`、`AnthropicProvider`、`GeminiProvider` 等）都收敛在极简的 `ModelProvider` 接口后面（通常只需提供同步 `complete(req)` 与流式 `stream(req)` 两个方法，以及一份声明自身支持特性的 `capabilities` 元数据）。

每个具体适配器内部都由两条对称的翻译管道组成：

**出站翻译管道（Outbound Translator）** 负责把统一 `ModelRequest` 翻译成目标厂商的原生报文。它在这里默默消化掉所有脏活：改写工具 Schema 的外层键名；遇到 Anthropic 时把连续的 `ToolResultBlock` 自动合并进同一条 `user` 消息并保证 `user / assistant` 严格交替；按 `cache_breakpoint` 意图挂载 `cache_control` 标记（而 OpenAI 适配器直接忽略它走自动前缀缓存）；如果目标模型不支持某些 Strict Schema 关键字，则在出站前按能力表做声明式降级。

**入站归一化管道（Inbound Normalizer）** 负责把厂商返回的原始响应或 SSE 碎片流重新清洗回 Unified IR。它会在这里按 `index` 重组流式参数、把 OpenAI 的转义 JSON 字符串安全反序列化（保留原串，遇到畸形 JSON 标明解析错误而不是直接抛异常炸掉主循环）、原样封存 `thinking` 块与校验签名，并把各家不同的 HTTP 错误码统一归类为**标准错误类型**——明确区分“可退避重试的 429/503”“应触发降级路由的配额耗尽”“需上下文裁剪的窗口超长”以及“不可重试的 400/401 配置错误”。

![Provider 适配层架构：Unified IR + 双向翻译管道](./images/fc-provider-adapter-arch.png)

### 3. 适配层的职责红线与四大反模式

Provider 适配层写得好不好，很大程度上取决于工程师**克不克制**——能不能坚决守住“只做协议边界，绝不越权管业务”的红线。

适配层**只负责四件事**：Unified IR 与厂商方言的双向翻译、流式分片到语义事件的归一化、模型能力声明（是否支持并行/Strict/Thinking/缓存）、以及底层异常与错误码分类。而多轮工具执行循环、业务权限校验、上下文压缩裁剪、写操作幂等与模型路由决策，全部属于 **Loop / Safety / Context** 的地盘，绝不能塞进适配器。

实战中最常把适配层写烂的四种反模式，上线前可以直接对照排雷：

| 反模式 | 典型写法 | 真实后果 | 修正方式 |
| :--- | :--- | :--- | :--- |
| **泄漏抽象** | 接口直接返回某家 SDK 原生对象，或把原生 `tool_calls` 存进数据库 | 换一家模型或升级 API，主循环、缓存与历史回放全盘崩塌 | 内部全链路只流通自有 Unified IR，SDK 类型严禁跨出适配器目录 |
| **流式拼接外泄** | 直接把各家原始 SSE chunk 透传给 Loop，由业务层自己拼参数 | 每多接一家厂商，主循环就多一套流式状态机，bug 成倍扩散 | 在适配器入站管道内完成分片重组，对外只吐统一 `StreamEvent` |
| **过度简化丢元信息** | 为了接口“看着清爽”，丢掉 `thinking` 签名、缓存 Token 和原始参数串 | 接推理模型必报签名错，Prompt Cache 命中率变成黑箱，脏参无法复盘 | Unified IR 必须把 `ThinkingBlock`、`cache_*_tokens` 和 `raw_arguments` 设为一等字段 |
| **胖适配器** | 在 Adapter 里塞进工具执行循环、自动裁剪历史或业务权限判断 | 破坏 Loop 作为唯一控制流中枢的边界，单元测试与回放极难编写 | 适配层保持无状态、单次调用粒度，所有控制流全部交还 Loop |

![适配层职责红线：只管协议翻译，绝不越权](./images/fc-adapter-boundaries.png)

## 七、实战 v0：手写最小 ReAct 与双 Provider 适配层

聊透了机制、协议、暗坑和防腐架构，最后把前六节的所有设计原则落成一份**不依赖任何黑盒 Agent 框架、也不藏在厚重厂商 SDK 后面**的可运行 Python 基线 `v0`。

整套实战代码已经托管在独立仓库 [**Liyuhnag/agent-harness-lab**](https://github.com/Liyuhnag/agent-harness-lab)（采用单套代码演进 + Git Tag 模式，本节对应标签 **`v0`**）。你只需 `httpx` 和 `pydantic` 两个轻量依赖，就能亲眼看到每一份 JSON 报文是如何在 Unified IR 与 OpenAI / Anthropic 原生协议之间双向翻译的。

### 1. `v0` 的四模块骨架

整个 `v0` 刻意克制在四个职责单一的模块里，保证每一层都能独立做单元测试：

```text
src/harness_lab/
├── ir.py                         # Unified IR（ContentBlock / Message / Usage / 标准错误码）
├── providers/
│   ├── base.py                   # ModelProvider 协议接口与能力声明
│   ├── openai_adapter.py         # OpenAI Chat Completions 双向适配器
│   └── anthropic_adapter.py      # Anthropic Messages 双向适配器
├── tools/
│   ├── registry.py               # ToolRegistry 与 Pydantic 参数强校验
│   └── demo_tools.py             # 订单查询 / 物流追踪示例工具
└── loop.py                       # v0 最小 ReAct 循环
```

![实战 v0 架构：四模块跑通最小 ReAct 基线](./images/fc-v0-minimal-architecture.png)

### 2. 关键实现走读：把前面讲的每一条原则写进代码

#### 用块模型定义 Unified IR（`ir.py`）

内部消息放弃扁平字符串，统一建模为 `ContentBlock` 联合类型；`ThinkingBlock` 显式保留 `signature`，`ToolCallBlock` 同时保留反序列化后的 `args`、原始 `raw_arguments` 和 `parse_error`，`ToolResultBlock` 自带一等 `is_error` 标记：

```python
@dataclass(frozen=True)
class ThinkingBlock:
    thinking: str
    signature: str | None = None
    provider_meta: dict[str, Any] = field(default_factory=dict)

@dataclass(frozen=True)
class ToolCallBlock:
    id: str
    name: str
    args: dict[str, Any]
    raw_arguments: str = ""
    parse_error: str | None = None

@dataclass(frozen=True)
class ToolResultBlock:
    call_id: str
    content: str
    is_error: bool = False

ContentBlock = TextBlock | ThinkingBlock | ToolCallBlock | ToolResultBlock
```

#### 在适配器里消化掉语义鸿沟（`anthropic_adapter.py` & `openai_adapter.py`）

以 Anthropic 适配器的出站翻译为例，上层循环完全不需要关心“工具结果要塞进 `user` 消息”或者“不能连续发送两条 `user` 消息”这些方言约束——适配器在 `build_payload` 里自动合并相邻同角色消息、把 `cache_breakpoint` 意图转成 `cache_control: {"type": "ephemeral"}`，并原样回传 `ThinkingBlock` 的 `signature`：

```python
for msg in request.messages:
    wire_role = "assistant" if msg.role == "assistant" else "user"
    wire_blocks = self._translate_blocks(msg.content)
    if msg.cache_breakpoint and wire_blocks:
        wire_blocks[-1]["cache_control"] = {"type": "ephemeral"}

    # 自动合并相邻同角色消息，满足 Anthropic 的严格交替约束
    if wire_messages and wire_messages[-1]["role"] == wire_role:
        wire_messages[-1]["content"].extend(wire_blocks)
    else:
        wire_messages.append({"role": wire_role, "content": wire_blocks})
```

而在 OpenAI 适配器的入站管道里，面对无参工具的空字符串 `""` 或偶发畸形 JSON 参数，`_safe_parse_json_args` 绝不直接让进程抛异常崩溃，而是把空串归一化为 `{}`、把语法错误记录在 `ToolCallBlock.parse_error` 上，交由工具层包装成带原 `call_id` 的错误回执返回给模型自修。

#### 本地强校验 + 错误回执不崩循环（`tools/registry.py`）

`ToolRegistry.execute` 把模型传来的入参当成不可信输入，先过一道 Pydantic 校验；无论是 JSON 语法损坏、工具名不存在、字段类型错误还是执行期异常，都统一转化成携带同一个 `call_id` 且 `is_error=True` 的 `ToolResultBlock`：

```python
try:
    validated = tool.args_model.model_validate(call.args)
except ValidationError as exc:
    return ToolResultBlock(
        call_id=call.id,
        content=json.dumps(
            {
                "error": "invalid_arguments",
                "message": "参数校验未通过，请按提示修正后重试。",
                "details": exc.errors(include_url=False),
            },
            ensure_ascii=False,
        ),
        is_error=True,
    )
```

#### 带硬护栏的最小 ReAct 循环（`loop.py`）

主循环只依赖抽象的 `ModelProvider`，代码里找不到任何 `openai` 或 `anthropic` 字样，却已经把第四节总结的四条生产护栏全部落地：首步强制 `required` 次轮自动复位 `auto`、末步用 `tool_choice="none"` 收口同时保留 `tools` 保缓存、遇到 `StopReason.MAX_TOKENS` 拒绝执行半截参数、以及把 `assistant(tool_calls)` 和全部 `tool_result` 作为原子块成对写入历史：

```python
for step in range(1, max_steps + 1):
    if step == max_steps and max_steps > 1:
        choice = ToolChoice.none()
    elif step == 1 and first_step_tool_choice is not None:
        choice = first_step_tool_choice
    else:
        choice = ToolChoice.auto()

    response = provider.complete(
        ModelRequest(
            system=system_prompt,
            messages=list(messages),
            tools=tools,
            tool_choice=choice,
            parallel_tool_calls=parallel_tool_calls,
            system_cache_breakpoint=provider.capabilities.explicit_cache_control,
        )
    )

    if response.stop_reason == StopReason.MAX_TOKENS:
        messages.append(response.message)
        return AgentResult(..., stop_reason=StopReason.MAX_TOKENS)

    tool_calls = response.message.tool_calls()
    if response.stop_reason != StopReason.TOOL_CALLS or not tool_calls:
        messages.append(response.message)
        return AgentResult(final_text=response.message.text(), ...)

    results = [registry.execute(call) for call in tool_calls]
    messages.extend([response.message, Message.tool_results(results)])
```

### 3. 本地一键运行与单元测试验证

拉取仓库并切到 `v0` 标签后，即使暂时没有 API Key，也可以直接用内置的离线 Mock Provider 跑通第二、三节里的“查订单 → 拿运单号 → 查物流”多轮串联全流程：

```bash
git clone https://github.com/Liyuhnag/agent-harness-lab.git
cd agent-harness-lab
git checkout v0

# 安装依赖并跑通全部 9 项边界单元测试（覆盖双适配器、畸形 JSON、原子块与阀门护栏）
uv sync
uv run pytest -v

# 离线体验完整多轮 ReAct 串联
uv run python examples/run_v0.py --provider mock

# 配置密钥后一行切换真实 OpenAI 或 Anthropic（主循环代码零修改）
export OPENAI_API_KEY="sk-..."
uv run python examples/run_v0.py --provider openai
```

### 4. 客观盘点：`v0` 刻意留白的工程边界

`v0` 已经把 **Function Calling 底层协议契约 + 多厂商 Provider 防腐适配层 + 最小 ReAct 循环** 这块地基打牢了，但离真正的生产级智能体运行时还有很长的路。为了保持基线纯粹，我们在 `v0` 里刻意留白了四块核心能力：

- **外部协议与动态发现**：目前工具全部硬编码在本地 `demo_tools.py`，还没有接入 MCP 协议，也没有面对几十上百个工具时的按需加载机制；
- **并发调度、流式输出与中断恢复**：当前循环采用同步串行执行，尚未支持只读工具并发、SSE 流式渲染、中途取消与持久化检查点续跑；
- **上下文治理**：历史消息只增不减，还没引入超长工具结果截断落盘、历史驱逐与摘要压缩；
- **安全与可观测闭环**：尚未加入沙箱隔离、分级权限审批、全链路 Trace 落盘与离线 Eval 回归。

这正是把复杂系统做对的正确节奏——先把最底层的协议边界和防腐层立得稳稳当当，后面每叠一层能力，代码都不会乱成一团。

---

回顾全文，从早期脆弱的 Prompt 正则解析，到原生双层保障的 Function Calling 协议与 6 步往返机制，再到生产五大暗坑、三大厂商的语义鸿沟、Unified IR 防腐架构，最后亲手跑通了 `v0` 基线。

牢记这一篇最核心的一句话：

> **模型只负责在结构化通道里提出调用请求；把多厂商方言关进适配层、把执行权与容错权牢牢握在本地，才是整个 Tool 工具系统稳健运转的第一块基石。**

## 参考资料

- [Function calling — OpenAI API Documentation](https://platform.openai.com/docs/guides/function-calling)
- [Tool use with Claude — Anthropic Documentation](https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/overview)
- [Prompt caching — Anthropic Documentation](https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching)
- [Function calling with the Gemini API — Google AI for Developers](https://ai.google.dev/gemini-api/docs/function-calling)
- [ReAct: Synergizing Reasoning and Acting in Language Models (Yao et al., 2022)](https://arxiv.org/abs/2210.03629)
- [配套代码仓库：Liyuhnag/agent-harness-lab (tag: v0)](https://github.com/Liyuhnag/agent-harness-lab/tree/v0)

