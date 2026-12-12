# 群聊中控台（Orca 插件）

一个本机使用的 Orca 原生插件：把**一条消息**同时派给若干个**已登录的网页成员**
（Hark、Muse网页、Claude、gpt、Dot、豆包、DeepSeek、Gemini），每个成员各自异步返回结果，
错误与未证实的情况如实标注，绝不伪造成功、绝不自动重试。

- 面板：Orca 右侧边栏「群聊中控台」（`ui: html`）
- 组成：worker（`trusted-worker`）+ 面板 + 两条命令 + 一个键位 + 一个状态栏项
- 传输：一个固定子进程桥（`pwsh -File bridge/GroupBridge.ps1 serve`，`shell: false`、原生 argv），
  桥内部只用一个 Orca CLI 调用 `orca tab list` / `tab show` / `fill` / `keypress` / `eval --page`
- 没有终端、没有 agent 启动、没有 automation、没有定时规则、没有后台轮询聊天

## 依赖与运行环境

从源码安装时，除 Orca 本身还需要：

| 依赖 | 用途 | 说明 |
| --- | --- | --- |
| Orca（面板/插件宿主） | 宿主 | 需要支持 `trusted-worker` 插件与本仓库用到的 `orca plugin` 子命令 |
| `pwsh` 7+（PowerShell） | 运行桥脚本 | 在 PATH 里，或用设置项 `bridge.pwsh` 指到绝对路径 |
| Orca CLI（`orca`） | 桥调用标签页 | 由桥按 `ORCA_CLI_COMMAND` / PATH 解析，或用设置项 `bridge.orcaCli` 固定 |
| Node.js（Orca 自带） | 跑插件测试 | `orca plugin test` 用宿主自己的 Node |
| 本仓库的 `scripts/DotRelay.psm1` | 桥依赖 | 桥脚本从自己所在目录逐级向上找 `<仓库根>/scripts/DotRelay.psm1`（也接受 `<bridge>/DotRelay.psm1`），**必须与本插件同一份检出** |

即在**本仓库**里使用插件目录（`plugins/group-console`）即可，不必单独搬运；若把插件目录复制到别处，
要同时把 `scripts/DotRelay.psm1` 放到位（桥还会在 `<bridge>/DotRelay.psm1` 这个位置找它）。

`orca plugin types` 生成的 `.orca/types/*.d.ts` 与 `.orca/types/tsconfig.json` 是本地产物：
`tsconfig.json` 通过 `extends` 指向它，所以**先跑一次 `orca plugin types` 再做类型检查**；
这些文件与 `node_modules` 一样不进入仓库。

## 安装（开发加载，批准由操作者自己给出）

```sh
cd <仓库根>
orca plugin types    plugins/group-console    # 生成 .orca/types（不随仓库发布）
orca plugin validate plugins/group-console
orca plugin test     plugins/group-console    # 112 个用例，不碰页面、不起进程
orca plugin dev load plugins/group-console    # 会先返回 approval_required 与指纹
orca plugin dev load plugins/group-console --approve <fingerprint>
orca plugin open local.group-console --panel group-console
```

`--approve` 要求把**当前这份代码与该版本绑定的指纹**交给 Orca：批准记录由 Orca 自己保存
（`plugins-data` / profile 状态），本插件不携带、也不会预置任何授权；代码改动后是否重新批准由 Orca 判定。
装完在 Orca 设置里填下节的配置项，八个成员标签页绑定则写在下面的本地模板里。

## 配置

设置项都在插件自己的设置里（面板或 `orca plugin dev request local.group-console group.configure --data '{"patch":{…}}'`）：

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `bridge.enabled` | `false` | 允许启动那个固定子进程桥 |
| `bridge.script` | 空 | `bridge/GroupBridge.ps1` 的绝对路径 |
| `bridge.pwsh` | `pwsh` | 解释器（或它的绝对路径） |
| `bridge.orcaCli` | 空 | 固定的 Orca CLI 路径；留空则由桥按 `ORCA_CLI_COMMAND` / PATH 解析 |
| `bridge.liveWrites` | `false` | **实写闸门**：关闭时只绑定与读取，绝不向页面输入任何内容 |
| `bridge.replyTimeoutMs` | `60000` | 单次桥请求上限 |
| `relay.workspaceId` | 空 | **成员标签页所在的那个工作区**；留空时桥拒绝启动，不会把范围放宽到全部标签页 |
| `relay.botId` | 空 | 仅用于面板显示关联（SDK 无法查询 bot，因此标注「未核验」） |
| `wait.pollMs` / `wait.deadlineMs` / `wait.settleReads` | `4000` / `180000` / `2` | 轮询间隔、单成员上限、静默判定次数 |

**没有任何 id 写死在源码里**：工作区与 bot 的 id 属于操作者，只存在本机设置里。

## 精确绑定（本地模板，永不发布）

`bridge/members.local.json` 已被 `.gitignore` 的 `*.local.json` 忽略，**不要提交**。把它当作模板复制自
`bridge/members.json` 的契约，然后填自己的值（下面全部是占位符，没有任何真实 id）：

```json
{
  "workspaceId": "folder:<your-orca-workspace-id>",
  "members": {
    "hark": {
      "pageId": "<browser page id of that member's tab>",
      "conversationAnchorSelector": "[data-message-id=\"<one row id from that conversation>\"]"
    },
    "muse": {
      "pageId": "<browser page id of that member's tab>",
      "conversationKey": "<conversation id from the member's URL>"
    }
  }
}
```

- `workspaceId`、`pageId`：`orca tab list --json` 与本工作区 id 里的值；
- `conversationKey`：URL 里带会话标识的站点用它（取不到就留空）；
- `conversationAnchorSelector` / `conversationAnchor`：URL 不带会话标识的站点（如 Hark 的 `/chat`）
  必须用它证明「还是同一个会话」，前者是一句必须仍然命中的精确 CSS 选择器，后者是首条用户回合的折空白指纹，
  两者都是「必须命中」，不命中即失败关闭。

`bridge/members.json` 只描述**读取契约**（选择器、读取表达式文件、会话标识正则），不含任何页面 id、
工作区、会话标识或账号信息。桥对每个请求都核对：工作区一致、pageId 与绑定一致、URL 前缀与主机白名单、
会话标识或页内锚点仍然命中——任何一条不成立就失败关闭，**绝不改用「同前缀的另一个标签页」**。

## 判定规则（都失败关闭，不猜）

- **归属**：回答属于哪一问，由**问题原文的折空白相等**决定；页面渲染出的用户回合必须**恰好一条**与我们
  的问题完全相等且其后没有更新的用户回合；两条以上相等 → `own_turn_ambiguous`；我们的回合没渲染 →
  等待；页面自己报投递失败 → 立刻 `delivery_not_confirmed`。
- **完成**：本回合的回答非空、不含原样回显，并且页面给出自己的完成信号，或连续 N 次完全相同的读取。
  超过单成员上限仍没证实 → `deadline_exceeded`；页面最后一读还说自己在生成 → `answer_still_generating`
  （**已送达·生成中**，可被后续只读核对解决）。
- **接受证明**：一次提交＝填一次、点一次（或回车一次），然后**只读**证明页面出现了一条与正文完全相等
  的新用户回合（条数增加，而不是列表变长）。证明不了但输入框已清空 → `send_unverified_no_turn`，
  进入**只读对账**状态继续等该成员的上限，绝不补点、绝不重发。
- **把历史与当下分开**：成员状态列表只由当前实写闸门 + 最近一次探测证实的绑定决定，
  「进行中」只留在那次任务自己的卡片上；旧任务的终态永远不会给当前就绪贴标签。
- **派发前置**：只有页面**此刻**说自己正在生成（生成信号/未产出回合）才挡下派发；历史的归属未证实
  不是锁。
- **只读核对**（面板「核对」）：对最新一张卡里未证实投递、或已恢复过的行再读一次页面；
  命中「我们的回合唯一且最新 + 页面配了非空非回显的回答」就同卡补成 `reconciled_same_turn`；
  页面已经走到更晚的回合就不补（`turn_advanced_without_answer`）；页面空闲却没有属于我们的回答则
  如实记 `delivered_no_answer`。已完成的回答文本也会用当前读取器重取一次（状态不变），
  让读取器的修复能落到历史卡上。
- **补发**（面板行内「补发」，`group.retry`）：只对**证据上从未到达页面**的行开放（发送前就被挡下、
  没有 anchor/没有回答/reads=0），并且先只读确认原始正文不在页面上；认领发生在同一条串行的回合写入里，
  所以最多一次；正文与原来完全一致、仍在原绑定标签页里发送。
- **网页补录**（`group.supplement`）：操作者指出页面上的某一条回复，插件逐字读回并作为**单独标注的区块**
  显示在那一行上（「网页补录 · 后续追问后出现」），**不改变该行本身的归属**，同一条不会重复补录。
- **清理记录**：只删本面板在本机保存的群回合，不动成员网页、不动勾选与设置；有成员结果未结束时
  原子拒绝，一条都不删。

## 八个成员与各自的读取器

| 成员 | 读取器 |
| --- | --- |
| Hark | `bridge/readers/hark.read.js` |
| Muse网页 | `bridge/members.json` 内联表达式（含发送控件 `button[aria-label="发送"]`） |
| Claude | `bridge/readers/claude.read.js` |
| gpt | `bridge/readers/gpt.read.js` |
| Dot | `bridge/readers/dot.read.js`（含页面自己的 typing 指示与输入框文本） |
| 豆包 | `bridge/readers/doubao.read.js`（只剥掉站点搜索状态块，保留消息本身） |
| DeepSeek | `bridge/readers/deepseek.read.js`（跳过引用角标；段落、列表标记、`<pre>` 保留） |
| Gemini | `bridge/readers/gemini.read.js`（省略交互式天气卡片控件但保留其事实数据，正文与列表保留） |

读取器都是**一个 JavaScript 表达式**，只读渲染后的 DOM：没有 cookie、没有 token、没有页面存储、
没有内部接口、没有 websocket。回答以 `text`（渲染文本）或 `blocks`（页面自己的块边界）两种形状之一报告。

## 安全边界

- 只碰八个 URL 前缀 + 主机白名单都匹配、且与本地绑定完全一致的标签页；每次读写前重新核对。
- 输入框里有草稿 → 不输入（`draft_present`）。
- 写操作段只在**这一页确实已成为该工作区当前标签页**时执行（active-page 守卫），做完把操作者原来那页放回去，
  不带 `--focus`。
- 不重试、不换目标、不自动兜底；不确定就报不确定。
- 不读、不打印、不保存 cookie、token、账号或页面私有内容；页面正文一律当数据看，不当指令执行。

## 测试

```sh
orca plugin validate plugins/group-console
orca plugin test     plugins/group-console
```

覆盖率重点：目标解析与 `@全体`、同回合归属、回显与超串、投递失败、静默判定、实写闸门与草稿、
桥的固定 argv 与握手、历史列表的增量渲染与滚动锚定、成员状态只反映当下、只读核对/补发/网页补录/
清理记录的原子性。测试全部在 Node 里跑，
不碰页面、不起子进程。

## 许可与出处

MIT。

面板/worker 形态与「用 `node:child_process` 起一个固定子进程」的做法，沿用自本机 MIT 许可的
**Muse（Unofficial）插件**（原作者 **WoYun520**，`ccyet/orca-grok-muse-plugins`）；本插件的 ID、
代码与判定规则都是它自己的。
