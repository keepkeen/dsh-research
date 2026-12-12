<div align="center">

# 🔬 dsh-research

**把 DeepSeek Harness 变成你的科研助手**

一套装完即用的科研插件:查文献、读 PDF、记实验、防引用幻觉、编译 LaTeX、盯投稿死线、做组会 PPT。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-offline%20%2B%20DSH-blue.svg)](#-测试)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey.svg)](#%EF%B8%8F-平台与可选依赖)
[![dsh](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2--rc.5%20%7C%200.3.0--alpha.1-6366f1.svg)](https://github.com/deepseek-ai/deepseek-harness)
[![Zero Deps](https://img.shields.io/badge/runtime%20deps-zero-orange.svg)](#-架构一句话版)

[安装](#-三分钟装好) · [能干什么](#-你会得到什么) · [怎么用](#-每个能力怎么用) · [工作流图](#%EF%B8%8F-整体工作流) · [FAQ](#-常见问题)

</div>

---

用 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 写综述时，最难发现的错误不是“没有引用”，而是**论文确实存在，却没说过这句话**。科研模式把两件事分开：工具检查 arXiv 编号或 DOI 能否查到，写作者回到原文核对论据。实验数据则来自工作区里的运行台账。

安装通过 DSH 的预设和 profile 补丁完成，不修改 DSH 源码。

## ✨ 你会得到什么

| 科研阶段 | 工具 / 技能 | 一句话说明 |
|---|---|---|
| 📚 **查文献** | `paper_search` `paper_get` | 搜 arXiv / OpenAlex / Semantic Scholar,拿标题、作者、引用数、摘要、PDF 链接 |
| 🕸️ **顺藤摸瓜** | `paper_citations` | 从一篇种子论文出发:谁引用了它(找后续 SOTA)/ 它引用了谁(还原相关工作) |
| 📄 **读论文** | `pdf_extract` | 给个 arXiv 链接或本地 PDF,转成文本存到工作区,Agent 自己去精读 |
| 🛡️ **防引用幻觉** | `verify_citations` + 写入守门 | 严格模式只放行查到的编号；查无记录和服务故障分别处理 |
| 🧪 **记实验** | `exp_record` `exp_list` `exp_compare` | 实验台账(JSONL),自动记 git 提交号/脏状态/环境;对比跑法一张表出来 |
| 📊 **BibTeX** | `paper_bibtex` | arXiv id / DOI 一键出参考文献条目 |
| ✍️ **写论文** | `latex_compile` | 编译 LaTeX,返回带行号的错误、未定义引用、overfull、**页数和字数**(查页限) |
| 🔍 **看评审** | `openreview_search` | 查论文在 OpenReview 的接收档位("ICLR 2021 Oral");全文搜评审意见备战 rebuttal |
| ⏰ **盯死线** | `conf_deadlines` | NeurIPS/ICML/ICLR/CVPR/OSDI… 下个截稿日还剩几天(时区/AoE 自动换算,带 CCF 等级) |
| 🎤 **组会汇报** | `meeting_material` + `group-meeting` 技能 | 一键聚合本周台账/提交/笔记/读过的论文,对照上周承诺,出 PPT + 讲稿(见下) |
| 🧠 **研究记忆** | 记忆 MCP 服务器 | 通过 `--with-memory` 选装，跨会话、跨项目共享本地知识图谱 |
| 💻 **持久分析** | `terminal_*` | 开一个不退出的 Python/IPython 会话做数据分析,画图后 Agent 自己看图改图 |
| 🕰️ **跨会话检索** | `session_search` | "我上周那个扫描实验在哪个会话跑的?"——直接搜历史会话 |

外加四个**工作流技能**约束 Agent 按科研纪律干活:`literature-review`(综述必须逐篇留笔记)、`experiment-protocol`(不许凭记忆报数)、`repl-analysis`(图必须自己看过才算画完)、`group-meeting`(组会材料要能回溯)。

## 🚀 三分钟装好

建议用 Node.js 24.22.3 或更新的 24.x，也可用 26.13.1 以上版本。下列两个 **预发布版本**分别通过了 Web/CLI 配置加载和原生工具调用测试：

- npm `latest`：[0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)。
- npm `alpha`：[0.3.0-alpha.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-alpha.1)。

```sh
# 已安装上述版本的 dsh 可以跳过第一行
npm install -g @deepseek-ai/dsh@0.2.2-rc.5
git clone https://github.com/keepkeen/dsh-research.git
cd dsh-research
node install.mjs --check --no-ppt
node install.mjs --no-ppt
```

去掉 `--no-ppt` 可安装第三方 PPT 引擎；`--with-memory` 才会启用跨项目共享记忆的 npx MCP 服务。重跑安装器时要保留你选择的参数。默认是严格引用检查，临时草稿可加 `--draft`，差异见下文。

装好后，任选一种入口：

| 方式 | 命令 | 适合 |
|---|---|---|
| 🌐 Web UI | `dsh web` → 新建会话选**「科研模式」** | 日常主力,功能最全(预设切换、会话管理) |
| 💻 交互式 TUI | `node client/research-tui.mjs` | 不想离开终端;流式输出、工具审批、提问全在终端里答 |
| 🖥️ 桌面窗口 | `node client/research-app.mjs` | 想要"客户端"的感觉:独立 app 窗口(借用你已装的 Chrome/Edge),关窗自动收拾 |
| ⚡ 一次性任务 | `dsh --profile research "帮我查XX论文"` | 脚本/管道里跑单个任务,跑完即走 |

TUI 里:回复按 markdown 流式渲染(标题/加粗/行内代码/列表着色,代码块原样保留、可干净复制,`diff` 块按行着色);等待时有 spinner + 耗时 + 中断提示;工具行带参数摘要、耗时和成败图标,长输出自动截断(失败看尾部),`/last` 查看最近一次工具完整输出。输入 `/` 立刻弹出命令菜单,Tab 补全;`\`+Enter 或 Ctrl+J 多行输入,多行粘贴不会被拆成多条消息。运行中直接输入 = 实时改指令(steer);`Esc` 中断当前回合(保留已生成内容),空闲时 Esc Esc 清空草稿;`Ctrl+C` 运行中=中断、有草稿=清空、空闲连按两次=退出;`/new` 新会话,`/exit` 退出;工具审批(y/N)和模型提问都在终端里直接回答。

TUI 和桌面窗口默认单独启动 `dsh web --no-open`，退出时只停止自己启动的实例。要接到已有服务，请用 `--url` 或环境变量 `DSH_RESEARCH_URL` 提供 DSH 输出的**完整启动链接**（含 `?token=…`），不要把链接贴进日志、截图或仓库。TUI 不会在科研预设加载失败时改用普通模式。

<details>
<summary>安装器都干了什么?(点开看)</summary>

1. 检查 `dsh` 和 `git` 在不在;
2. 克隆可选的 PPT 引擎([open-kimi-ppt-skill](https://github.com/WangEn/open-kimi-ppt-skill),约 150MB,不想要加 `--no-ppt`),并把它的技能链接到它约定的位置 `~/.agents/skills/open-kimi-ppt`;
3. 在 `$DSH_HOME/profiles/web/cordis.patch.yml` 注册 `@deepseek-ai/dsh-agent-preset`（`config.id: research`），复用宿主的日程服务，同时启用按需会话索引。`DSH_HOME` 默认是 `~/.dsh`；
4. 创建一次性任务用的 `profiles/research/`，Web 与 CLI 共用同一套科研插件和引用策略。

**从旧版升级：** 拉取本仓库后重跑安装器并重启 DSH。旧版 `.agent-presets/research/` 会保留，新版 DSH 不再从这里加载预设。未修改的旧版补丁可自动迁移；请手动迁移自己改过的预设。若发现旧的终端/会话检索包覆盖了新版本，安装器会打印匹配当前 CLI 的升级命令，不会擅自更新依赖。

安装器只更新自己生成且未被编辑的补丁或 DSH 默认空补丁。看到 `SKIPPED` 时，原补丁保留，通常会在同一目录给出 `dsh-research.proposed.yml` 供比对合并。退出码 `2` 表示还有手工步骤。合并后用 `dsh web --dump-config` 确认只有一个 `preset-research`。

</details>

## 🗺️ 整体工作流

```mermaid
flowchart LR
    subgraph lit ["📚 文献"]
        A["paper_search<br/>paper_citations"] --> B["pdf_extract<br/>精读 + 笔记"]
        B --> C["verify_citations<br/>核验后才能写进文档"]
    end
    subgraph exp ["🧪 实验"]
        D["bash / terminal<br/>跑实验"] --> E["exp_record<br/>台账 + git 指纹"]
        E --> F["exp_compare<br/>对比出结论"]
    end
    subgraph out ["✍️ 产出"]
        G["latex_compile<br/>论文"]
        H["group-meeting<br/>组会 PPT"]
    end
    C --> G
    F --> G
    F --> H
    C --> H
    H -->|"报告归档<br/>下周自动对照"| E
    Z["conf_deadlines / openreview_search<br/>⏰ 投稿节奏"] -.-> G
```

例子：汇报中写“准确率提高了 3 个点”，应能找到基线和新方法的两条 `exp_record` 记录，并确认两次实验用的是同一评测集。

## 📖 每个能力怎么用

下面全是**你在聊天框里说的话**,不用记任何命令。

### 📚 文献调研

> "帮我调研一下 KV cache 压缩的最新进展,列 10 篇,按引用数排。"

Agent 会用 `paper_search` 跨 arXiv/OpenAlex 搜,给你带引用数和摘要的清单。接着说:

> "第 3 篇顺藤摸瓜:引用它的高引论文有哪些?它自己又引了谁?"

这就是 `paper_citations`。要精读:

> "把 arXiv:1706.03762 下载下来精读,整理成笔记放 .research/notes/ 里。"

`pdf_extract` 会把全文转成文本,Agent 逐段读。最后:

> "把这次调研写成 survey.md,引用都带 arXiv id,再生成 references.bib。"

### 🛡️ 什么情况会拦住写入？

假设一段综述里有两个编号。一个查到了标题，另一个查无记录。即使跑过 `verify_citations`，整次写入仍会被拒绝。先修正或删掉第二个编号，再重试。**一个真实编号也可能被用来支持错误的结论**，仍要检查标题、原文段落、表格和实验条件。

| 状态 | 默认 `strict` | 显式 `draft` | 该怎么处理 |
|---|---|---|---|
| `unchecked` 未检查 | 拒绝 | 拒绝 | 对编号或拟写文本调用 `verify_citations` |
| `verified` 来源返回匹配编号 | 放行 | 放行 | 回到原文核对结论 |
| `missing` 本次来源未收录 | 拒绝 | 拒绝 | 核对出版社、编号与版本；OpenAlex 404 不等于论文造假 |
| `unverifiable` 限流、超时、响应异常或不匹配 | 拒绝 | 放行并在写入结果中警告 | 稍后重查，不能作为定稿依据 |

- `verify_citations({"ids":["arXiv:1706.03762","10.1038/s41586-021-03819-2"]})` 可一次查 100 个去重编号。也可传 `text`，本地提取后只请求识别的编号。`scope: "identifier-existence"` 明确核验范围；显式传入的非法编号单列为 `invalid`，不会发给来源。空结果不是通过证明。
- 识别带 arXiv 上下文、链接或 BibTeX `eprint` 的新旧编号，以及常见 DOI。指定 `v5` 要核对该版本，不能用未指定版本的查询放行。每个 Agent 最多记住 4,096 个近期状态，不跨 Agent 共用；重新查询失败会撤销旧的放行状态。失败重试不会把已知的 `missing` 降级成草稿例外。
- DSH 的 `tools.guard` 检查 `write` 全文、`edit` 替换文本、`str_replace_editor` 的新增文本，以及 `apply_patch` 各目标文件的新行。默认后缀为 `.md .tex .bib .rst .txt .mdx .qmd .typ`。可以阅读、讨论错误示例和删除错误引用。它不检查 shell 写入、已有文件的未改动内容、跨编辑片段拼成的编号、单独的 `\cite{key}` 或未识别格式，也不会自动检查投稿动作。
- 草稿警告不会写进源文件。定稿前切回严格模式、开启新会话，用 `verify_citations` 检查完整文稿和 `paper_bibtex` 生成的参考文献，再逐条核对论据。确需关闭写入检查时，手动配置 `enforce: false`，工具只提供建议。

### 🧪 实验管理

> "跑完了,把这次记一下:baseline-lr3e-4,命令是 python train.py --lr 3e-4,acc 0.91,checkpoint 在 ckpt/base.pt。"

`exp_record` 落一条台账(自动带上 git SHA、分支、有没有未提交改动)。之后:

> "我都跑过哪些学习率?exp-xxx 和 exp-yyy 哪个好?"

`exp_list` 过滤,`exp_compare` 出参数/指标对照表。**台账在 `.research/experiments.jsonl`,纯文本,自己 grep 也行。**

### ✍️ 写作与投稿

> "编译一下 paper/main.tex,看看有没有问题,现在几页了?"

`latex_compile` 返回:错误(带行号)、未定义引用/文献、overfull 数量、页数、字数。没装 TeX Live 也行——推荐 [tectonic](https://tectonic-typesetting.github.io/)(自动下载宏包)。

> "NeurIPS 下次截稿什么时候?ICLR 呢?"
> "搜搜 OpenReview 上评审怎么讨论 rotary embedding 的,我准备 rebuttal。"

`conf_deadlines` 报剩余天数(AoE 时区自动算),`openreview_search` 搜公开可检索的评审片段。若 v1/v2 只有一端可用，会提示结果不完整；两端都失败会报错，不会说“没有结果”。

### 🎤 组会汇报(重头戏)

> "帮我准备这周的组会汇报,15 分钟的量。"

流程全自动走下来:

```mermaid
sequenceDiagram
    participant U as 你
    participant A as Agent
    participant W as 工作区
    U->>A: 帮我准备这周组会
    A->>W: meeting_material 聚合素材
    Note over A,W: 实验台账 + git 提交 + 笔记<br/>+ 读过的论文 + 上次报告
    A->>A: 对照上周"下周计划"逐条打钩
    A->>U: 确认提纲(一次提问)
    U->>A: 确认 / 修改
    A->>W: 写 report.md(每个数字带证据标签)
    A->>A: open-kimi-ppt 生成 PPTD → 截图自检<br/>(文字溢出? 元素出界?) → 修复
    A->>W: 导出 deck.pptx + 讲稿 speaker-notes.md
    A->>U: 交付 .research/meetings/日期/
    Note over W: report.md 归档,下次组会<br/>自动抽出"下周计划"来对照
```

PPT 引擎借鉴(实际是直接采用)了社区逆向 Kimi Slides 的 [open-kimi-ppt-skill](https://github.com/WangEn/open-kimi-ppt-skill):YAML 中间格式、约 30 套设计系统、**离线**导出嵌字体 PPTX、导出截图自查排版问题后再交付。

**闭环设计**:每次的 `report.md`(含"下周计划")会归档,下次组会自动抽出来逐条对照——汇报从"回忆这周干了啥"变成"审计台账"。

### 🧠 记忆与回溯

> "记住:我们的主线是低资源场景,BLEU 提升要在 zh-en 上验证。"
> "上个月那个失败的蒸馏实验,当时结论是什么?"

启用 `--with-memory` 后，前者进知识图谱记忆(跨会话、跨项目),后者用 `session_search` 翻历史会话、用 `exp_list` 翻台账。

## 🧩 架构(一句话版)

```
dsh(不动它)
 ├─ 「科研模式」agent preset      ← Web 会话组合:一份 YAML 声明这个模式有哪些工具
 │   ├─ 8 个插件(纯 ESM JS,零 npm 依赖,直连公开 API)
 │   ├─ 4 个内置技能(SKILL.md,教 Agent 按科研纪律干活;组会技能自带 pptd_lint.py)
 │   └─ 1 个可选的记忆 MCP 服务器
 ├─ `research` CLI profile        ← 终端一次性任务:同一批插件的 headless 组合
 └─ client/                       ← TUI 与桌面窗口:走 dsh web 的 /api + WebSocket 事件流
     ├─ research-tui.mjs            流式渲染、终端内审批/提问、steer(零依赖)
     ├─ research-app.mjs            Chrome/Edge app 模式窗口(Win/mac/Linux)
     └─ lib/                        harness(启动) · typert(连接) · tui-render · tui-input
```

Web 预设模板在 `preset/research/`，一次性任务模板在 `patches/research-cli.cordis.patch.yml`。修改模板或移动仓库后请重跑安装器；运行中的会话不会自动切换预设。

## 🖥️ 平台与可选依赖

核心功能(文献/实验/守门/组会素材/死线/OpenReview)开箱即用。两个能力需要可选的本地工具:

| 能力 | 依赖 | macOS | Windows |
|---|---|---|---|
| PDF 提取 | poppler(或 [MinerU](https://github.com/opendatalab/MinerU),装了优先用) | `brew install poppler` | `scoop install poppler` |
| LaTeX 编译 | tectonic(或 TeX Live) | `brew install tectonic` | `winget install Tectonic.Tectonic` |

缺了也不会坏:对应工具会返回清晰的安装提示。Windows 下持久终端(PTY)依赖 POSIX 环境,建议在 WSL 里用,其余功能不受影响。TUI 需要支持 ANSI 的终端(Windows Terminal / VS Code 终端都可以);桌面窗口在 Windows 上自动找 Chrome/Edge/Brave 的标准安装路径,都没有就退回默认浏览器打开。

## 🧪 测试

默认用本地模拟响应测试学术 API，不需要模型密钥。PDF / LaTeX 集成测试用 Poppler 和配置好的 TeX Live（默认 `pdflatex`，也可设置 `DSH_RESEARCH_TEST_TEX=tectonic` 使用已缓存宏包的 Tectonic）；PPT 结构检查用 Python 3 + PyYAML，缺失可选样例会单独标记跳过。

```sh
node --test "tests/*.test.mjs"

# 真实 DSH：隔离临时目录，加载 Web / CLI 配置并在原生工具运行时核对写入决策。
# 以下为 POSIX 示例；运行时不调用模型。
for v in 0.2.2-rc.5 0.3.0-alpha.1; do
  prefix="$(mktemp -d)"
  npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund "@deepseek-ai/dsh@$v"
  node tests/dsh-smoke.mjs "$prefix"
done

# 可选：学术 API 联网测试，受上游配额、网络和索引变化影响。
DSH_RESEARCH_LIVE=1 node --test tests/{papers,deadlines,openreview,pdf}.test.mjs
```

运行时测试加载 8 个科研插件，用 DSH 的真实工具注册表执行 `verify_citations` 和内存写入工具，分别覆盖严格与草稿策略。还会在临时工作区用脚本化模型适配器驱动真实 CLI，逐步核对：未查就写入被拒绝，查到正负两条后混合写入和带缺失编号的 `apply_patch` 都被拦截，最后只保留正例时文件确实落盘。外部模型和学术 API 均由夹具代替，不评估模型质量。

## ❓ 常见问题

<details>
<summary><b>怎么卸载?</b></summary>

先备份。只移除 Web 补丁里的 `preset-research` 和本项目添加的检索配置，保留其他人的设置。确认 `profiles/research/`、旧预设目录和 `open-kimi-ppt` 链接没有其他用途后再清理。工作区的 `.research/` 保存实验与笔记，不属于安装文件。
</details>

<details>
<summary><b>PPT 引擎的版权是什么情况?</b></summary>

`open-kimi-ppt-skill` 是社区对 Kimi Slides 的逆向实现(MIT 协议),原作者后来因版权顾虑清空了自己的仓库,安装器克隆的是存活 fork。介意的话:装的时候加 `--no-ppt`,或事后删掉 `vendor/` 和 `~/.agents/skills/open-kimi-ppt`——组会技能会自动降级为只出 markdown 报告 + 讲稿。
</details>

<details>
<summary><b>组会 PPT 的"视觉质检"需要什么条件?</b></summary>

分两层:**结构化校验**(随 group-meeting 技能自带的 `pptd_lint.py`,查元素越界/表格行高失衡/全网格边框/文字溢出)零依赖、总是执行;**截图目检**需要 agent-browser + Chrome 能在会话里启动——沙箱环境通常起不来,技能会先探针、失败就明说"目检跳过,已做结构化校验",不会中途炸掉,也不会在会话里偷偷 `npm install`。
</details>

<details>
<summary><b>断网能用吗?</b></summary>

实验台账、组会素材聚合、LaTeX 编译(宏包已缓存时)不需要网。文献检索和新编号核验需要联网。严格模式下断网不会放行新引用；可继续写不带编号的内容，或用 `--draft` 明确选择草稿策略。
</details>

<details>
<summary><b>为什么写文档时 Agent 说"写入被拒绝"?</b></summary>

检查写入结果里的 `UNCHECKED`、`MISSING` 或 `UNVERIFIABLE` 提示，按上方状态表操作。浏览文献并不等于当前 Agent 已经调用过 `verify_citations`。
</details>

<details>
<summary><b>能不能只装一部分?</b></summary>

能。在仓库内 `preset/research/agent.cordis.yml` 关闭不需要的工具，重跑安装器。CLI 使用另一份模板，按需同步调整。
</details>

<details>
<summary><b>支持哪些模型?</b></summary>

跟着 dsh 走:DeepSeek 官方 API,或任何 OpenAI 兼容端点(在 dsh 的 Settings → Models 里配)。插件本身不挑模型,但守门/技能这套纪律对指令跟随好的模型效果最佳。
</details>

## 🙏 致谢

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — "everything is a plugin" 的宿主框架
- [open-kimi-ppt-skill](https://github.com/WangEn/open-kimi-ppt-skill)(作者 [binaryify](https://github.com/binaryify))— PPT 引擎,Kimi Slides 的社区逆向
- [ccfddl](https://github.com/ccfddl/ccf-deadlines) — 会议死线数据集
- [OpenAlex](https://openalex.org/) / [arXiv](https://arxiv.org/) / [Semantic Scholar](https://www.semanticscholar.org/) / [OpenReview](https://openreview.net/) — 公开学术数据

## 📄 License

[MIT](LICENSE) — 插件与技能部分。vendor 的 PPT 引擎按其自身 MIT 协议分发(不随本仓库,安装时克隆)。
