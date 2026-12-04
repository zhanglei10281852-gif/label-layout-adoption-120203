# 两站标签凭据适用范围报告

- 生成时刻：2026-12-04T01:54:14.070Z
- 场景营业时钟截止：minute 全量
- 设备 rack：source=rack-readers boot=2 wire=object url=http://127.0.0.1:36801
- 设备 south：source=south-style boot=2 wire=lines url=http://127.0.0.1:41405

## 一、结论速览（下一次实际领用前必须知道）

| 标签 | 实体批位 | 当前显示 | 占位 | 固定架 northRack | 便携 P(short+adapter) | 便携 Q(short) | 南站 (detail,style) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | row1 / rev1 | 3 | northRack/N1·已取下 | 拒绝 #3（PHYSICALLY_REMOVED） | 拒绝 #3（PHYSICALLY_REMOVED） | 拒绝 #3（PHYSICALLY_REMOVED） | 拒绝（STYLE_NOT_CROSS_CONFIRMED） |
| B | row2 / rev2 | 8✓实施 | northRack/N2 | 放行 #8（SLOT_BINDING_OK） | 放行 #8（OFFRACK_PROPOSAL_OK） | 放行 #8（OFFRACK_PROPOSAL_OK） | 放行（SOUTH_STYLE_ACCEPTED） |
| C | row3 / rev1 | 4 | northRack/N3 | 放行 #4（SLOT_BINDING_OK） | 放行 #4（OFFRACK_PROPOSAL_OK） | 放行 #4（OFFRACK_PROPOSAL_OK） | 拒绝（STYLE_NOT_CROSS_CONFIRMED） |
| D | row4 / rev7 | 5 | southRack/S4 | 拒绝 #5（LOCATION_OUT_OF_READER_SCOPE） | 拒绝 #5（LOCATION_OUT_OF_READER_SCOPE） | 拒绝 #5（LOCATION_OUT_OF_READER_SCOPE） | 放行（INDEPENDENT_CREDENTIAL） |

> 放行/拒绝/撞号待辨均由接收地点当时实际显示、读头能力、占位证明与实体批位共同决定；短码本身不是身份。

## 二、逐标签凭据与适用范围

### 标签 A

- 范围说明：A：当前显示短码 3（style 1，字典/读数），占位 northRack / N1（removed）；固定架在架：不可用（PHYSICALLY_REMOVED）；P 脱架：blocked（3）；Q 脱架：blocked（3）；南站：blocked（STYLE_NOT_CROSS_CONFIRMED）
- 凭据链：
  - ticket RA minute=1
  - physicalRemoved f0011 minute=30

### 标签 B

- 范围说明：B：当前显示短码 8（style 3，已有实施回证），占位 northRack / N2（confirmed）；固定架在架：可按槽位使用；P 脱架：allowed（8；条件:ADAPTER_RETURN_REQUIRED_BEFORE_SOUTH）；Q 脱架：allowed（8）；南站：allowed（SOUTH_STYLE_ACCEPTED）；转接标记 K 在身，仅 P 可联合读数
- 凭据链：
  - approval SB2 minute=2
  - receipt RB minute=11
  - scopeApplication RELEND-B-v1 minute=17 status=held-pending-cross-confirmation
  - styleAccepted XCF-B-3 minute=35 replaces=SB2
  - scopeApplication RELEND-B-v2 minute=35 status=accepted replaces=SB2
- 转接标记：K 已附着，支持读头 P；Q 等旧终端不可读；移交南站前须拆下交回旧站。

### 标签 C

- 范围说明：C：当前显示短码 4（style 1，字典/读数），占位 northRack / N3（dictionary）；固定架在架：可按槽位使用；P 脱架：allowed（4）；Q 脱架：allowed（4）；南站：blocked（STYLE_NOT_CROSS_CONFIRMED）
- 凭据链：
  - （无独立凭证记录，按资料字典旧字段在位使用）

### 标签 D

- 范围说明：D：当前显示短码 5（style 7，字典/读数），占位 southRack / S4（dictionary）；固定架在架：不可用（LOCATION_OUT_OF_READER_SCOPE）；P 脱架：blocked（5）；Q 脱架：blocked（5）；南站：allowed（INDEPENDENT_CREDENTIAL）
- 凭据链：
  - styleActive ACTIVE-D-7 minute=17

## 三、关键核对点（按营业时刻）

| 时刻 | 核对点 | 期望 | 实际 | 结果 |
| --- | --- | --- | --- | --- |
| 13 | P 在改版/挂标记前为 B 请求脱架 | ambiguous | ambiguous:SHORT_COLLISION | ✅ |
| 15 | B 写屏后立即复核 A 的 RA 原位置借用 | valid | valid | ✅ |
| 15 | 改版 + K 之后 P 联合读数为 B 提脱架 | allowed | allowed:OFFRACK_PROPOSAL_OK | ✅ |
| 16 | Q（只读短码）为 B 提脱架 | allowed | allowed:OFFRACK_PROPOSAL_OK | ✅ |
| 16 | Q 为 B 提回借/回架 | allowed | allowed:RETURN_PROPOSAL_OK | ✅ |
| 17 | 南站在交叉确认前受理 B 重新申请范围 | blocked | blocked:STYLE_NOT_CROSS_CONFIRMED | ✅ |
| 21 | 现场按旧凭条 RA 核对 A（verifyRackClaim） | valid | valid | ✅ |
| 24 | N1↔N2 换槽控制后重新核对 A 的原位置 | stale-position | stale-position | ✅ |
| 30 | A 物理取下（unrack 回证 left-A） | removed | removed | ✅ |
| 35 | 拿到交叉确认后南站复借成立 | allowed | allowed:SOUTH_STYLE_ACCEPTED | ✅ |
| 12 | 旧网关恢复重报同一短码/旧样式控制 | stale-ignored | stale-ignored | ✅ |

## 四、控制事件与风险处置

- [warn] **SLOT_EVIDENCE_STALE**：换槽控制 ["N1","N2"]：受影响槽位的占位绑定需固定读头重新确认；A 的 RA 原位置核对见 verifyClaim
- [error] **ADAPTER_WRONG_LABEL**：错挂标记控制：标记 K 不属于 C；已拒绝该绑定
- [warn] **REMOVAL_WITHOUT_RETURN**：A 物理取下已有回证（proof=left-A），但没有借方退回凭证；三者不得互相替代，旧借用仍挂账
- [info] **OLD_STYLE_SUPERSEDED**：旧版审批 SB2（style 2）已被 XCF-B-3（style 3）交叉确认取代；旧凭条仍可查询，但不得再作为新样式当前授权
- [warn] **STALE_REPLAY_IGNORED**：晚到/重放的旧显示 {"label":"B","slot":"N2","short":"3","style":2} 只作历史证据，不改变当前显示与授权

## 五、不变量核对

- noDuplicateOffrackNumber: 满足
- bNeverOffrackUnderOld3: 满足
- oldStyleNotReactivated: 满足

## 六、本次流程检查

- ✅ **devices-online** 两台设备 source 与资料一致 — {"rack":"rack-readers","south":"south-style"}
- ✅ **dispatch-accepted** — id=wb-dispatch-B phase=accepted
- ✅ **b-received-rb** — kind=receipt id=RB slot=N2
- ✅ **dispatch-command-idempotent** — retry status=200 phase=observed
- ✅ **collision-evidence** — {"rack":"northRack","A":["N1","3"],"B":["N2","3"]}
- ✅ **cp-p-13** P 在改版/挂标记前为 B 请求脱架 — ambiguous:SHORT_COLLISION
- ✅ **rewrite-command-accepted** — phase=accepted
- ✅ **rewrite-style-applied** — {"short":"8","style":3,"slot":"N2"}
- ✅ **cp-rewrite-a-15** B 写屏后立即复核 A 的 RA 原位置借用 — valid
- ✅ **attach-command-accepted** — phase=accepted
- ✅ **adapter-attached-k** — {"adapter":"K","supported":["P"]}
- ✅ **cp-p-15b** 改版 + K 之后 P 联合读数为 B 提脱架 — allowed:OFFRACK_PROPOSAL_OK
- ✅ **cp-q-16** Q（只读短码）为 B 提脱架 — allowed:OFFRACK_PROPOSAL_OK
- ✅ **cp-q-16-return** Q 为 B 提回借/回架 — allowed:RETURN_PROPOSAL_OK
- ✅ **d-independent-style-active** — {"label":"D","style":7}
- ✅ **cp-south-17** 南站在交叉确认前受理 B 重新申请范围 — blocked:STYLE_NOT_CROSS_CONFIRMED
- ✅ **d-south-own-credential** — allowed:INDEPENDENT_CREDENTIAL
- ✅ **cp-verify-a-21** 现场按旧凭条 RA 核对 A（verifyRackClaim） — valid
- ✅ **cp-swap-a** N1↔N2 换槽控制后重新核对 A 的原位置 — stale-position
- ✅ **wrong-adapter-c-engine-denied** — blocked:ADAPTER_WRONG_LABEL owner=B
- ✅ **wrong-adapter-c-device-409** — device status=409
- ✅ **wrong-adapter-c-not-observed** — phase=accepted receipt=null
- ✅ **unrack-a-accepted** — phase=accepted
- ✅ **a-physical-detached** — {"proof":"left-A","slot":"N1"}
- ✅ **cp-detach-a-30** A 物理取下（unrack 回证 left-A） — removed
- ✅ **a-removal-not-return** — 取下回证存在但无借方退回凭证，RA 旧借用继续挂账可查
- ✅ **accept-style-accepted** — phase=accepted
- ✅ **b-style-cross-accepted** — {"style":3,"replaces":"SB2"}
- ✅ **cp-south-35** 拿到交叉确认后南站复借成立 — allowed:SOUTH_STYLE_ACCEPTED
- ✅ **rack-reboot-409-old-boot** — 旧 boot=1 请求返回 409 并给出新 boot=2
- ✅ **old-gateway-replay-merged** — duplicated=true observations=2
- ✅ **south-prior-applications-replay** — dispatch=200 accept=200/observed
- ✅ **b-final-display-8** — B 最终显示=8/style3
- ✅ **sb2-not-reactivated** — SB2 保留=true 取代告警=true B复借=allowed/SOUTH_STYLE_ACCEPTED grant取代=SB2
- ✅ **invariant-no-duplicate-number** — conflicts=0, B-under-3=true
- ✅ **late-old-display-ignored** — lateOldDisplay 被标记为陈旧重放，不改变当前范围
- ✅ **cp-late-replay** 旧网关恢复重报同一短码/旧样式控制 — stale-ignored
- ✅ **d-independent-final** — allowed:INDEPENDENT_CREDENTIAL
- ✅ **a-final-removed-state** — blocked:PHYSICALLY_REMOVED
- ✅ **a-portable-offrack-blocked-after-detach** — blocked:PHYSICALLY_REMOVED
- ✅ **d-not-visible-on-north-rack** — blocked:LOCATION_OUT_OF_READER_SCOPE
- ✅ **wrong-adapter-c-final** — blocked:ADAPTER_WRONG_LABEL
- ✅ **all-checkpoints-match-plan** — 11 个核对点全部符合计划
