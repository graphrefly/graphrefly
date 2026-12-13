# 结构方案三：哪些输入在防范范围之内

2026-12-12，Fable。状态：**第 6 节第 1 问已答，其余待用户定，没有执行任何改动**。这是非规范性文档，不改规则、决定、场景或代码，也不授权任何工作。

**用户的回答（2026-12-12）。** 我问“检查点用 A（名单封闭）吗？”，用户答：“用 A”。问是否记成根决定并修订 R-checkpoint，答：“记下并修订”。问名单是否留在 C-61、由规则指向它（第 6.1 节的甲），答：“用甲”。已记为 graphrefly:D843 和 R-checkpoint@5，正文以账本为准，和第 6.1 节的草稿有措辞差别。Codex 审查 D843 后（`REVIEW-2026-12-12-d843-codex.md`，只在本机）指出 @5 的往返一句和它自己的拒绝冲突；看过改写的句子，问是否照此写，答：“写 D844 和 ＠6”。已记为 graphrefly:D844 和 R-checkpoint@6。没做的：第 6 节第 2、3 问没有答；那份审查的 F2、F3、F10 没有定，F6 到 F9 的修复和第 7 节的往返测试没有立项；本文件没有登记进 `sessions/sessions.jsonl`。

起因：五轮复审之后用户问“是我们想要的结构性的简洁可靠吗”。我答还不是，列了三个根源，用户说“写三份方案”。这是第三份。它决定复审什么时候算完，所以建议先定它，再定[方案一](PROPOSAL-structure-1-run-outcome.md)和[方案二](PROPOSAL-structure-2-restore-by-builder.md)。

**读了什么。** 根 `a25eb1a` 上的现行规则（`npm run rules:current`）里的 R-checkpoint@4、R-bridge@2、R-graph-surface、R-request-order；`spec/conformance.jsonl` 的 C-61；决定 D836；五份 Codex 复审报告的结论和各条标题，第四、五份的边界和精简两节读了全文。

**没读什么。** 第一至三份报告的逐条正文这次没有重读。没有重跑任何复现。各 driver 契约的类型定义没有逐个读。

**标注。** *规则原文* = 直接引自现行规则；*我的解读* = 我从规则推出的，没有人确认过；*建议* = 需要你定。

---

## 1. 问题

规则没有说哪些输入要防。R-checkpoint@4 的拒绝条款是举例式的（*规则原文*）：

> gives a node dependencies that building it would not give it, such as a number it does not take or one twice

“such as” 之后没有边界，所以每一轮都能把例子再推远一步：

| 轮次 | 被当作缺陷的输入 |
|---|---|
| 一、二 | 改一条记录的依赖：数量不对、同一个写两次 |
| 三 | 把控制节点的记录换成计算节点，保留 id |
| 四 | 把 inner 的记录换成普通 state，保留 id |
| 五 | 两处配套的手工改动；把注册表里的工厂包一层；进程内会抛错的对象；不守契约的 driver |

Codex 的报告每一轮都另列“规则空白”，第五份的 A1–A7 整节都在讨论边界在哪。边界不定，C-61 就会一直加长，复审也不会收敛。

## 2. 两个事实

**检查点里的值无法验真。** 检查点保存每个节点的值、终止状态和私有状态（R-checkpoint@4）。把某个 state 的值改掉，任何恢复检查都发现不了。所以恢复时的拓扑检查挡不住有意伪造，它的用处是及早发现无意的损坏或版本不符，并给出统一的原因。D836 的起因也是后者：改过的检查点在某些包里“激活后永远不结算”或“报出语言自己的错误文本”。（*我的解读*）

**同一进程里的宿主本来就能写任何 state。** R-graph-surface（*规则原文*）：

> find(id) gives the node with that id, or nothing; for a state node it gives the state, through which the host writes it

所以“暂停句柄写到了别的 state”不是越权，宿主用 `find` 就能直接写。它是一次误用没有被及早报出。规则里没有按节点的权限模型。（*我的解读*）

这两点合起来：恢复检查和句柄检查的目的都是**及早报出错误的用法**，不是安全边界。按这个目的，检查清单可以是有限的。

## 3. 方案：六类输入各一句承诺

| 输入 | 谁写的 | 承诺 | 不承诺 |
|---|---|---|---|
| 检查点 | 本包的 capture 写出，宿主保管 | ① 往返：capture 给出的检查点一定能恢复，恢复出的图和原图行为相同。② C-61 列出的改动一定被拒，原因是那一句统一文本。③ 其他任何 JSON：要么拒绝，要么返回图；不崩溃，不挂起。 | 不承诺认出 C-61 之外的手工改动。保管和完整性是宿主的事。 |
| 注册表 | 宿主代码 | 按引用名取到工厂并调用它。 | 不防同名但被包了一层或换了实现的工厂。 |
| 线上帧 | 另一个进程 | 本包解码器解出的任何帧：不合规则的整帧拒绝，下一帧照常（R-bridge@2）。 | 不防进程内带行为的对象，例如方法会抛错的 `str` 或 `tuple` 子类。 |
| driver | 宿主代码，按契约实现 | 契约允许的任何调用顺序都正确，包括在调用返回之前就同步回调、迟到的回调。 | 契约不允许的调用（返回值类型不对、同一件事答两次）：结果不承诺。 |
| 用户回调 | 宿主代码 | 在回调里重入本模块的公开方法（close、start、send、cancel、dispose）都正确。 | — |
| 构建函数的参数 | 宿主代码 | 规则禁止的输入在构建时就拒绝，不等到恢复或激活。 | — |

第 ③ 条里的“返回图”包括返回一个行为奇怪的图。这是有意的：它对应第 2 节，改过值的检查点本来也会给出行为不同的图。

## 4. 按这张表，第五轮的十条怎么归

这是我按报告正文归的，没有复现（*我的解读*）。

| 条目 | 归类 | 说明 |
|---|---|---|
| F1 未拿到句柄的消息发到下一条连接 | 范围内 | driver 在返回句柄前回调，契约允许 |
| F2 迟到的取消函数被吞掉 | 范围内 | 同上 |
| F3 关闭先到却记成 timeout | 范围内 | 回调里重入 |
| F4 Rust 句柄写到别的 state | 范围内 | 用公开 API 就能做到，没有改检查点 |
| F5 之 1–3 两处配套改动、包一层的工厂、改 `sugar` 字段 | **范围外** | 不在当时的 C-61 里。其中第 1 种 B171 已经加进 C-61，按现在的 C-61 算范围内 |
| F5 之 4 多余的 lifetime 字段被误拒 | **范围外** | capture 不会写出这个形状，拒绝或接受都符合 ③ |
| F6 Rust 合法的 pause 检查点不能恢复 | 范围内，且最重 | 违反 ①：没有任何改动的检查点恢复不了 |
| F7 Python 构造 retry 能放入 state | 范围内 | 构建函数的参数 |
| F8 进程内坏对象中断接收 | **范围外** | 不是解码器解出的帧 |
| F9 布局清理没执行完 | 范围内 | 普通缺陷 |

十条里落到范围外的是两条半。所以**这张表不会让大多数发现消失**，它做的是两件事：停止检查点手工改动和进程内对象这两个方向上的升级；把验收的重心从“再找一个被接受的坏检查点”移到 ① 的往返，F6 那一类才是用户会遇到的。

第一至四轮的条目我没有逐条归类。

## 5. 选项

- **A（建议）**：第 3 节的表。C-61 是封闭名单，往里加一种情况需要一条决定。
- **B**：检查点当作不可信输入，capture 写不出的检查点一律要拒。这要求方案二做到完备，而且第 2 节说的值仍然验不了，所以得到的保证并不完整。
- **C**：维持现状，名单随每轮复审增长。

## 6. 需要你定的

1. 检查点用 A、B 还是 C。
2. driver 是否以“契约允许的任何调用顺序”为界。选是的话，每个 driver 契约要写出允许的调用顺序。现在的契约写到什么程度我没有逐个读，所以这项工作有多大我说不出。
3. 进程内带行为的对象是否排除在线上帧的承诺之外。
4. 记在哪。我的建议是根仓库一条决定，加 R-checkpoint 的一句修订，把 “such as …” 换成指向 C-61；driver 那一条是 TS 包自己的决定。规则修订要走 spec-amend 流程。

决定草稿（英文，供账本用，A 选项）：

> A checkpoint is the host's to keep. Restore promises that what capture gave restores to a graph that behaves as the captured one, that each edit C-61 names is refused with the shared reason, and that any other JSON is refused or built without a crash or a hang. It does not promise to tell another edited checkpoint from a captured one. A case joins C-61 by a decision.

### 6.1 落笔前核对出的问题（2026-12-12）

用户说“记下并修订”之后，我把上面的草稿和 R-checkpoint@4 全文、D836、C-61、`authority/README.md` 逐句对了一遍。草稿有三处要改，另有一处要用户定。账本和规则都还没有动。

**要改的三处（都是把草稿收回到讨论过的范围）**

1. “behaves as the captured one” 和规则自己写明的差异冲突：经过的时间不保留，capture 时在途的迟到输出不续发，首次激活前的 INVALIDATE 看不到。改成只说“能恢复”，恢复后的行为仍由规则现有文字规定。
2. “any other JSON is refused or built” 字面上放宽了规则的其他拒绝：缺字段或旧格式、local-only 节点、注册表里没有的 recipe、C-54 的环检查。这些没有讨论过，应保持不变。改成只管依赖这一条。
3. “without a crash or a hang” 删掉。“拒绝或构建”已经排除了这两种结果；单独写出来是一条新义务，Rust 的 panic 算不算要另定，四个实现也没有验证过。

**要用户定的一处：名单放在哪**

现行规则里没有一条在正文引用场景（查过：只有两条早已被替换的草稿引用过）。项目约定是场景验证规则，不定义行为；覆盖关系只从场景的 `covers` 推出。另外，规则的已生效正文受 `authority:check` 保护，改动必须是新修订加新决定；场景行不受这个保护，B162 到 B171 都是凭执行批准原地改的 C-61。

- **甲（原批准的写法）**：规则写“in a case this rule's scenario names”，名单是 C-61 的逐个实例。义务最小。代价：这是第一条正文内容取自场景的规则；“加一种情况要有决定”只能靠纪律，检查挡不住。
- **乙**：名单写进规则，按类写（数量不对、同一个两次、state 有依赖、不是 recipe 指定的那个、控制或 inner 节点换了种类、活跃算子的 lifetime 依赖不是它放的 inner）。规则自足，封闭由现有检查保证。代价：类对每个 recipe 都适用，方案二里列的未检查情况有一部分会变成范围内的缺陷；C-61 的备注里有两条“不算”的反例，类的措辞要绕开它们，一次写对的把握不大；规则再变长。

我的建议是甲，并在决定里写明：往 C-61 加情况要引用一条根仓库的协议决定，执行批准不算。

**改过的草稿（甲）**

决定：

> A checkpoint is the host's to keep. A registry that holds its recipes restores a checkpoint that capture gave. Of a checkpoint that capture did not give, restore refuses with the shared reason a node whose dependencies are edited as C-61 names; dependencies that differ in another way it refuses, with a reason that is the package's, or builds as given. A case joins C-61 by a root protocol decision. R-checkpoint's other refusals stand.

R-checkpoint@5，只改末尾：

> … names a recipe the registry lacks, or gives a node dependencies that building it would not give it, in a case this rule's scenario names; restore names the node, and for a missing recipe its reference, and returns no graph. For such dependencies the reason is shared: its dependencies are not those building it would give. Dependencies that differ from what capture gave in another way are refused, with a reason that is the package's, or built as given. A checkpoint that capture gave is restored by a registry that holds its recipes.

**连带的记录后果**

- 新决定是语义变更：原来凡是“构建不会给的依赖”都必须拒，现在名单之外可以构建。它部分取代 D836；D836 只有一个 concern，所以在视图里会变成历史记录，它的统一原因文本和“工厂拿到依赖”由新决定的正文接着。
- formal：`module_checkpoint.tla` 不建模依赖拒绝，不用改。
- 场景：C-61 的 `covers` 不变，名称和预期不用改。往返测试（第 7 节第 1 项）是另外的工作，没有立项。

## 7. 定了之后，复审怎么算完

三项验收，每项都能写成测试：

1. **往返**：用各包的公开构建函数生成图，capture，恢复，再比较。覆盖每一种构建函数，冷图和活跃图各一遍。
2. **C-61**：名单上的每一种改动都被拒。现在三个包的结果都还是 todo。
3. **driver 顺序**：每个 driver 契约允许的调用顺序逐一走过。

范围之外的新例子不算缺陷；想把它算进来，先加决定。

## 8. 这份方案里新提出、此前没有讨论过的概念

- **往返作为检查点的第一承诺**。C-61 的预期里已有“未改动的检查点能恢复”，但规则没有把它写成承诺。
- **C-61 作为封闭名单**。
- **driver 契约的“允许调用顺序”**。这一条成本最高，没有它第 3 节 driver 那一行就无法验收。
- 我考虑过又放弃的：给检查点加摘要或签名。它把完整性变成库的职责，而第 2 节说明这应该留给宿主。
