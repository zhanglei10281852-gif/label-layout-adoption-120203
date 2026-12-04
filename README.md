# 多站分辨率协商的标签样式接续

仓库提供本地演练的合成资料与 Node.js 22 资料检查入口。

## 资料协议

固定架见 `(rack,slot,short)`，便携 P 除 `short` 也可见装在实体上的 `adapter`。便携 Q 只见 `short`。新站按 `(detail,styleRevision)` 校验旧收据。`styleApplied` 与 `adapterAttached` 是设备实施回证，调度或旧确认不替代。

slot 的证据仅在实物仍在对应槽位时成立。空闲码 `8` 可为 B 改版，须等采用回证；出于跨站兼容，改版后的新站复借需 `styleAccepted` 才算受理。可拆转接标记使 P 能离架确认 B，Q 仍只支持普通短点阵。转接标记 K 是旧站所有，移交南站之前需要物理拆下并交回旧站。

`control` 包含旧版重传和离架风险；旧站借用权和新站样式接受权是两个主体发出，不能靠猜测补齐。

## 启动资料检查

在项目目录依次运行以下命令。测试覆盖输入目录、可移植启动与格式错误。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

## 现场接口

参见 [现场模拟器接口](field-link.md)。两台设备各用独立的状态文件，各自的上报资料及沿用的下游单据字段位于 `inputs/`。`npm test` 包含模拟器回环测试。

# 标签样式接续工作台（workbench.mjs）

在资料协议与两套现场接口之上，仓库提供零依赖 Node.js 22 工作台，把两站的**真发、真收、可在架使用、可脱架转借**分开记账与裁决。所有判断只依据：接收地点当时实际显示、读头能力、占位证明、实体批位，以及通过两套真实 HTTP 接口取得的命令与回证。

## 快速开始

```sh
npm test                 # 资料/模拟器既有测试 + workbench.test.mjs 的 13 项不变量测试（合计 17 项）
node inspect-inputs.mjs  # 资料检查
node workbench.mjs plan  # 领用前的凭据适用范围说明（只读 inputs，不连设备）
node workbench.mjs run   # 自动启动两台 field-sim，走完整个工作日并生成报告
npm start                # 等同 node workbench.mjs run（产物在 ./.workbench/）
```

`run` 结束后在工作目录（默认 `./.workbench/`）生成：

- `ledger.json`：追加式台账（凭据、事实、命令、读头申请、检查），可重复查询；
- `report.json`：完整运行报告（步骤、11 个核对点、40+ 项流程检查、解析后的两站范围）；
- `scope-report.md`：给班组看的《两站标签凭据适用范围报告》；
- `state-rack.json` / `state-south.json`：两台模拟器的持久状态（可用同一状态文件重启设备）。

接入已经手工启动的设备时：

```sh
node field-sim.mjs inputs/station-a.json /tmp/rack.json 0   # 记录打印的 url
node field-sim.mjs inputs/station-b.json /tmp/south.json 0
node workbench.mjs run --rack http://127.0.0.1:PORT_A --south http://127.0.0.1:PORT_B --workdir /tmp/wb
node workbench.mjs sync --rack ... --south ... --ledger ./.workbench/ledger.json
```

## 命令一览

| 命令 | 作用 |
| --- | --- |
| `plan [--json]` | 从 `inputs/` 输出现有凭据适用范围、读头能力与 11 个核对点的计划裁决 |
| `run [--workdir D] [--rack U] [--south U] [--json] [--keep-devices]` | 通过真实接口办理全流程并产出报告；任一检查失败时退出码为 1 |
| `sync --rack U --south U [--ledger F]` | 拉取两台设备的命令与事件（自动处理重启 409/新 boot），并依据持久命令的 `receipt` 键与站点报告定义修复被重启清掉的旧代事实，重建两站范围 |
| `scope [LABEL] [--at MINUTE] [--json]` | 查询台账解析出的标签 × 读头 × 意图裁决；`--at` 做营业时刻点查询 |
| `verify <LABEL> --ticket <ID> [--at N] [--swap] [--swap-slots N1,N2]` | 核对旧凭条（如 `A --ticket RA`）在当前证据下的原位置借用 |
| `propose --label B --reader Q\|P\|northRack\|south --intent offrack\|return\|relend\|use [--tokens '{...}'] [--at N]` | 登记并裁决一个来自真实读头的申请，结果写回台账 |
| `ledger [--json]` / `repair [--json]` | 台账摘要 / 从现有凭证重建并打印两站可见范围 |

也可作为库使用：`import { runScenario, resolveScope, evaluateReader, verifyClaim, evaluateAdapterClaim, FieldClient, Ledger, loadMaterials } from './workbench.mjs'`。

## 真实接口与业务动作的对应

| 业务环节 | 设备 | 命令（POST /commands） | 现场回证（面板报告键） | 入账事实 |
| --- | --- | --- | --- | --- |
| 南站真发借 B（7 分） | south-style（lines） | `dispatch` / subject `B`（请求号 `wb-dispatch-B`，同号重试 200 幂等） | `known`（minute 11，kind `received`，N2） | 实收凭证 `RB` |
| 同架撞号读数（12 分） | rack-readers（object） | —（独立报告） | `collision`：`A=[N1,3]`、`B=[N2,3]` | `rackDisplay` |
| B 改版写屏（15 分） | rack-readers | `rewrite` / `B`（`wb-rewrite-B`） | `known`：`styleApplied {short:"8", style:3, slot:N2}` | 实施回证（新显示唯一被承认） |
| 加可拆标记 K（15 分） | rack-readers | `attach-adapter` / `B`（`wb-attach-K-B`） | `adapter`：`adapterAttached {adapter:"K", supported:["P"]}` | 标记绑定 B，仅 P 联合读数 |
| 南站独立标签 D（17 分） | south-style | —（独立报告） | `independent`：`styleActive {D, row4, style:7}` | D 自身凭证链 |
| A 物理取下（30 分） | rack-readers | `unrack` / `A`（`wb-unrack-A`） | `detached-a`：`detached {slot:N1, proof:"left-A"}` | `physicalRemoved`（非退回、非采用） |
| 新样式交叉确认（35 分） | south-style | `accept-style` / `B`（`wb-accept-style-B`） | `style-3`：`styleAccepted {style:3, replaces:"SB2"}` | B 新站复借闸门通过 |
| 恢复重放 | 两台 | 同请求号重放 → 200 原记录 | rack 重启后重发 `collision`；south 重启后重发 `style-2`/`style-3`；控制项 `lateOldDisplay=[B,N2,3,2]` | 同语义事实合并观测，不改变当前范围 |
| 错挂控制 | rack-readers | `attach-adapter` / `C`（`wb-attach-K-C`）被设备以 409 拒绝绑定 `adapter` 报告 | — | 引擎判 `ADAPTER_WRONG_LABEL`（owner=B） |

## 裁决规则与本次工作日的结论

引擎（`src/resolve.mjs`，纯函数、可按时点 `--at` 回放）的关键规则：

1. **短码不是身份**：同架 A/RA/N1/3 与 B/RB/N2/3 撞号时，固定架 `northRack` 凭已确认 `(rack,slot)` 与凭证消歧，两者在固定读头下都可按各自槽位使用；P/Q 没有槽位证据，13 分时对 B 的脱架请求裁决 `ambiguous/SHORT_COLLISION`。
2. **改版以实施回证为准**：`styleApplied` 到达后 B 的当前显示才变为备用短码 `8`（style 3）；此前任何“计划改版”都不生效。Q 只读短码，16 分起凭唯一码 `8` 放行旧站班内脱架与回借；P 凭 `{short:8, adapter:K}` 联合读数放行。Q 等旧终端始终读不了 K。
3. **新站复借以交叉确认为闸**：17 分 B 的复借申请只有架侧 style3 实施、南站仍只认已签旧版 `SB2(style2)`，裁决 `blocked/STYLE_NOT_CROSS_CONFIRMED`，申请 v1 挂起；35 分 `styleAccepted(style3, replaces:SB2)` 后复借受理并签发 `XCF-B-3`，申请 v2 成立。`SB2` 保留可查但状态为被取代；晚到的 style2/短码 3 重传只记为 `STALE_REPLAY_IGNORED`，不复活旧授权。
4. **槽位证据随实物变化**：slot 证据仅在实物仍在槽位时成立。B 写屏后立即复核 A/RA（15 分 valid）；21 分 `verifyRackClaim` 对 RA 判 valid（撞号由 N1 槽位消歧）；`N1↔N2` 换槽控制后 `verifyClaim --swap` 判 `stale-position`，要求固定读头重新绑定，凭条本身不注销；30 分 A 的 `detached/left-A` 回证后，A 在所有读头的新在架/新脱架请求均判 `PHYSICALLY_REMOVED`。
5. **三种事实互不替代**：`physicalRemoved`（物理取下）、`borrowerReturn`（借方退回，本工作日资料中不存在）、`styleApplied/styleAccepted`（网关/设备采用）分别记账；A 取下后仍有 `REMOVAL_WITHOUT_RETURN` 告警，RA 旧借用继续挂账可查。
6. **范围按站点与读头能力隔离**：D（southRack/S4，style7）只在南站凭 `INDEPENDENT_CREDENTIAL` 使用，northRack/P/Q 对其判 `LOCATION_OUT_OF_READER_SCOPE`；C（N3/4）维持旧字典在位使用，K 错挂 C 一律拒绝。
7. **编号唯一性硬不变量**：有效脱架分配中同一编号不得对应两个实体；B 只使用 `8`（P 路径为 `8+K`），A 的 `3` 始终绑定 RA/N1 链，系统从不批准“两个实体脱架到同一个编号”。

最终矩阵（见 `.workbench/scope-report.md` 第一节）：

| 标签 | 固定架 northRack | 便携 P | 便携 Q | 南站 |
| --- | --- | --- | --- | --- |
| A（RA/N1/3） | 已物理取下 → 拒绝新在架 | 拒绝（已取下） | 拒绝（已取下） | 无南站样式凭证 |
| B（RB/N2，→8/style3，K 在身） | 放行 N2/8 | 放行 8+K 脱架（K 移交南站前须拆下交回） | 放行 8 脱架/回借 | 放行：style3 交叉确认取代 SB2，复借成立 |
| C（N3/4） | 放行 | 放行 4（无标记） | 放行 4 | 与南站无关 |
| D（S4/row4/style7） | 超出架位范围 | 超出旧站便携范围 | 超出旧站便携范围 | 放行：独立旧凭证 |

## 代码结构

```
workbench.mjs            根入口与库导出（CLI 直跑 + import）
bin/label-workbench.mjs  npm bin 包装
src/field-client.mjs     两套现场接口 HTTP 客户端（wire object/lines、boot 409、幂等命令）
src/ledger.mjs           JSON 台账：追加事实、幂等合并重发观测、申请/检查
src/resolve.mjs          纯裁决引擎：时点回放、读头能力、撞号消歧、凭据闸门、范围与不变量
src/render.mjs           终端文本与 scope-report.md 渲染
src/scenario.mjs         资料加载、设备启动/同步修复、完整工作日编排与核对预言表
src/cli.mjs              命令行
workbench.test.mjs       13 个测试：引擎规则 + 真实双设备端到端 + 客户端代次 + CLI
```

既有 `inspect-inputs.test.mjs` 与 `field-sim.test.mjs` 继续覆盖资料目录、可移植启动、格式错误与模拟器回环；`npm test` 合计 17 个测试全部通过。
