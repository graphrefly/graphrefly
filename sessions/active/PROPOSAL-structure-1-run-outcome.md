# 结构方案一：执行器的结果判定收成一处

2026-12-12，Fable。状态：**待用户定，没有执行任何改动**。这是非规范性文档，不改规则、决定或代码，也不授权任何工作。

起因见[方案三](PROPOSAL-structure-3-input-boundary.md)开头。这是三份里的第一份，只涉及 graphrefly-ts 的六个执行器模块，是 TS 包自己的事，不动根规则。

**读了什么。** graphrefly-ts `7ad2ddd0`。六个模块的结果判定代码由一个只读子任务逐个清点，带行号；我自己核对了其中两处（`managed-untrusted-js-compute.ts` 1083–1248、1474–1490，`local-container-postgresql.ts` 1496–1566、1655–1688）。决定 D195、D199 (1)、D201、D203、D230、D236、D238、D240、D242、D243 的原文。

**没读什么。** 其余四个模块的代码我没有自己读，用的是子任务的清点。没有运行任何测试或复现。Rust 和 Python 有没有对应的执行器模块，没有查。WebSocket 会话不在本方案内，见第 7 节。

**标注。** *清点* = 子任务读代码得出，未运行；*已核对* = 我自己读过那几行；*建议* = 需要你定。按“先复现再列缺口”，第 3 节的每一条在立项前都要先各写一个探针，现在都只是读出来的。

---

## 1. 问题

一次运行可能被五件事结束：driver 回答、driver 抛错、运行自己的计时器、用户取消被接受、模块关闭。D199 (1) 的第一句定了原则：“先停下运行的那个原因决定结果”。但这条原则在六个模块里各写了一遍，写法各不相同（*清点*）：

| 模块 | 记“谁先停”的方式 | 可变标记数 | 决定结果种类的代码处 |
|---|---|---|---|
| local-untrusted | 布尔：`cancelled`、`timedOut`、`answered`，加局部的 `stoppedFirst` | 11 | 11 |
| managed-untrusted | 布尔：`cancelRequested`、`cancelled`、`timedOut`，加两个只解一次的 promise | 9，另有 8 个取消路径读的 | 12 |
| postgresql-tool-provider | 枚举 `cancelKind` | 3 | 10 |
| local-container | 布尔：`userCanceled`、`answer.beforeClosing` | 7 | 4 |
| clickhouse | 枚举 `cancelKind` | 3 | 5 |
| HTTP | 布尔：`timedOut` | 3 | 4 |

共用的只有关闭流程 `moduleClosing`，它不决定任何结果。没有一处共用的代码记录“谁先停”。所以 local-untrusted 被五轮复审修过的每一种先后顺序，其他五个模块都要各自再对一遍。

## 2. 现行规则其实只是一张五行的表

把 local-untrusted 上的八条决定合起来读，结果只由“先发生的是什么”和“之后有没有真实结果”决定（*我的归纳，需要你确认每一行*）：

| 先发生的 | 之后 | 结果 | 出处 |
|---|---|---|---|
| driver 的回答通过了校验 | 任何事 | 就是这个回答；此后的取消被拒 | D199 (1)、D243 |
| driver 抛错，或回答没通过校验 | 任何事 | failure；此后的取消被拒 | D242 (1)、D243 |
| 运行自己的计时器 | 任何回答或抛错 | timeout；此后的取消被拒 | D201 (1)、D230 (2)(5) |
| 取消被接受，或关闭开始 | driver 答了真实结果 | result | D199 (1)“真实结果优先”、D240 (2) |
| 取消被接受，或关闭开始 | 其他回答、抛错、界限耗尽仍没回答 | canceled | D199 (1)、D236、D238、D240 (1)、D242 (2) |

只有一处附加说明：driver 自己答的 timeout 算第一行的回答，但要等图的计时器到点或关闭开始时才写出（D230 (3)、D238 (2)）。

八条决定是一个例子一个例子加上去的，所以读起来像八条规则。

## 3. 六个模块和这张表对不上的地方

全部是*清点*，前两条*已核对*，都没有复现。

| 情况 | local-untrusted | 其他模块 |
|---|---|---|
| 取消被接受后 driver 答了真实结果 | 记 result | postgresql、local-container 记 canceled，结果被丢弃。clickhouse 不等回答，记 canceled。managed：kill 送达了记 canceled，没送达按回答记。 |
| 取消被接受后，运行的计时器到点 | 计时器在接受取消时已撤掉，记 canceled | managed 的 kill 路径不撤计时器，计时器回调只检查关闭、不检查取消，会记 timeout（*已核对*）。这正是 D236 在 local-untrusted 上修掉的那一类。 |
| driver 已经回答之后才来取消 | 拒绝（D243） | local-container 在清理期间仍会接受，并把已有的回答改记成 canceled（*已核对*）。有一条测试的标题写的就是这个情况，所以它可能是有意的。 |
| 计时器先到，之后 driver 抛错，清理证据写什么 | 写 failed；但两者之间如果关闭开始了，写 unverifiable | — |
| 宿主在自己的 abort 监听器里给出结算 | — | clickhouse 会记成 result，计时器先到时也是。这是按 promise 的先后推出来的。 |
| canceled 的原因文本 | 取消和关闭用同一个字符串 | local-container、postgresql、clickhouse 区分 `admitted-user-cancellation` 和 `runtime-disposed`；managed 和 local-untrusted 一样不区分。 |

第一行是规则本身在模块之间不一致，要你定。其余几行更像是没有人对着同一张表核对过。

## 4. 方案

**一处记录，一张表。**

- 每次运行有一个“先停原因”，取值是回答、抛错、计时器、取消、关闭之一。它只能被写一次，写的那一步是同步的。
- 五个入口（收到回答、捕获抛错、计时器回调、接受取消、关闭开始）都先尝试写它。写成功的才是先停原因，其余入口按第 2 节的表行事。
- 结果种类由一个纯函数给出：输入是先停原因和“之后有没有真实结果”，输出是表里的那一格。
- 六个模块都用这一处。各模块现在自己的 `cancelled`、`timedOut`、`answered`、`stoppedFirst`、`cancelKind`、`userCanceled` 这些标记去掉。

大致的形状，只为说明大小：

```ts
type RunStop = "answer" | "error" | "timeout" | "cancel" | "close";
// 每次运行一个；stop(by) 只在第一次调用时返回 true。
interface RunEnd { readonly first: RunStop | undefined; stop(by: RunStop): boolean }
// 第 2 节的表。
function outcomeKind(first: RunStop, laterResult: boolean): "answer" | "failure" | "timeout" | "result" | "canceled";
```

**各模块仍然不同、应当保留的**，作为显式参数而不是标记：

- 有哪些事件：HTTP 不接受取消，local-container 没有计时器。
- 停下之后等不等 driver：clickhouse 和 managed 不等（D199 (1) 已写明）。
- canceled 的原因文本和清理证据怎么取。

## 5. 选项

- **A（建议）**：按第 4 节做，分两步。第一步不改任何行为：第 3 节的每一处差异都保留成那个模块的一个显式参数，现有测试原样通过就是验收。第二步你逐条定第 3 节的差异要不要统一，每统一一条删一个参数。
- **B**：只改 local-untrusted。改动小，但其他五个模块仍是五种写法，第 3 节的差异看不见。
- **C**：不动代码。只把第 2 节的表记成一条决定，再写一组测试，让每个模块把五种事件的各种先后顺序逐一走一遍，和表对照。成本最低，能找出差异，但代码不会变简单。

A 的第一步和 C 的那组测试可以一起做，测试正好是第一步的验收。

## 6. 需要你定的

1. 第 2 节的五行表是否就是你要的规则。有一行不对，后面都要改。
2. 选 A、B 还是 C。
3. 取消被接受后 driver 答了真实结果，记 result 还是 canceled。现在 local-untrusted 记 result（D240 (2)），postgresql 和 local-container 记 canceled。我的建议是都记 result，这样取消和关闭是表里的同一行；代价是这两个模块的行为会变。
4. 第 3 节其余几行，是否先各写一个探针确认，再决定修不修。

决定草稿（英文，供账本用；它会接替上面八条决定里关于结果的句子）：

> A run ends by the first of five things its module sees: its driver's checked answer, its driver's error, its own timer, an accepted cancellation, the close. The module records which in one synchronous step, and nothing later changes it. An answer first is the outcome; an error first is a failure; the timer first is a timeout. A cancellation or the close first ends the run canceled, unless its driver then answers a result, which is kept. After any of the five, a cancellation is refused.

## 7. 不在本方案内

**WebSocket 会话和出站适配器。** 五轮里每一轮都有它们的条目，性质相近：状态改到一半时发出通知，回调里又进来改状态。我没有研究它的结构，只看到它的通知是通过图的节点发出的。内核对同类问题有一条现成的规则（R-request-order：一个波在传递时收到的请求，等这个波结束再按顺序执行），能不能照搬我不知道。需要的话另写一份。

## 8. 这份方案里新提出、此前没有讨论过的概念

- **“先停原因”作为一个只写一次的值**。D199 (1) 的第一句已经是这个意思，这里是把它变成代码里的一个东西。
- **用一张表代替八条决定里的结果句子**。
- **各种先后顺序逐一走一遍的测试**。第五轮 Codex 手工做了 36 组，这里是把它固定下来。
- 我考虑过又放弃的：把这一处并进 `moduleClosing`。关闭流程管的是步骤和界限，结果判定在不关闭时也要用，合在一起会让两者都更难读。也放弃了引入通用的状态机库，五个取值不需要。
