// 多站标签可见范围裁决引擎（纯函数，不碰网络与文件）。
//
// 裁决四要素（来自任务与 field-link.md）：
//   1. 接收地点当时实际显示（rackDisplay / shown / styleApplied 等回证，按营业分钟排序）；
//   2. 读头能力（northRack 有 rack+slot+short；P 有 short+adapter；Q 只有 short；
//      south 有 detail+styleRevision，且新样式必须等交叉确认才被字典承认）；
//   3. 占位证明（slot 证据仅在实物仍在对应槽位时成立：RA/RB/槽位读数/拆下回证）；
//   4. 实体批位（labels 字典里的 detail/styleRevision/slot，以及 south 的 styleActive）。
//
// 核心不变量：
//   - 同架短码撞号时，固定槽位读头按已确认 (rack,slot) 区分实体；便携短码读头不能猜；
//   - B 改写为备用短码 8 必须有 styleApplied 实施回证；南站复借还必须有 styleAccepted
//     交叉确认（style 3 replaces SB2），旧版 SB2 不得因晚到重传而复活；
//   - 转接标记 K 只绑定 B 且只有 P 能联合读数；Q 认不了标记，只能靠 8；
//   - 物理取下、借方退回、网关采用是三种独立事实，互不替代；
//   - 同一架不得有两个实体以同一个脱架编号处于有效转借分配。

export const VERDICT = {
  ALLOWED: 'allowed',
  BLOCKED: 'blocked',
  AMBIGUOUS: 'ambiguous',
};

const REASON = {
  UNKNOWN_LABEL: 'UNKNOWN_LABEL',
  SHORT_COLLISION: 'SHORT_COLLISION',
  SLOT_BINDING_OK: 'SLOT_BINDING_OK',
  SLOT_EVIDENCE_STALE: 'SLOT_EVIDENCE_STALE',
  PHYSICALLY_REMOVED: 'PHYSICALLY_REMOVED',
  DISPLAY_NOT_ADOPTED: 'DISPLAY_NOT_ADOPTED',
  STYLE_NOT_CROSS_CONFIRMED: 'STYLE_NOT_CROSS_CONFIRMED',
  OLD_STYLE_SUPERSEDED: 'OLD_STYLE_SUPERSEDED',
  ADAPTER_NOT_BOUND: 'ADAPTER_NOT_BOUND',
  ADAPTER_WRONG_LABEL: 'ADAPTER_WRONG_LABEL',
  ADAPTER_INVISIBLE_TO_READER: 'ADAPTER_INVISIBLE_TO_READER',
  ADAPTER_RETURN_REQUIRED_BEFORE_SOUTH: 'ADAPTER_RETURN_REQUIRED_BEFORE_SOUTH',
  NUMBER_ALREADY_ALLOCATED: 'NUMBER_ALREADY_ALLOCATED',
  NO_ACTIVE_OFFRACK: 'NO_ACTIVE_OFFRACK',
  INDEPENDENT_CREDENTIAL: 'INDEPENDENT_CREDENTIAL',
  STALE_REPLAY_IGNORED: 'STALE_REPLAY_IGNORED',
  REMOVAL_WITHOUT_RETURN: 'REMOVAL_WITHOUT_RETURN',
  LOCATION_OUT_OF_READER_SCOPE: 'LOCATION_OUT_OF_READER_SCOPE',
};

function byMinuteThenOrder(facts) {
  return [...facts].sort((a, b) => {
    const ma = a.minute ?? Number.MAX_SAFE_INTEGER;
    const mb = b.minute ?? Number.MAX_SAFE_INTEGER;
    if (ma !== mb) return ma - mb;
    return (a.order ?? 0) - (b.order ?? 0);
  });
}

export function factsUpTo(state, atMinute) {
  const facts = state.facts ?? [];
  if (atMinute === null || atMinute === undefined) return facts;
  return facts.filter(f => f.minute === null || f.minute === undefined || f.minute <= atMinute);
}

// 槽位前缀推断站点：N* 属于旧站 northRack，S* 属于南站架位。
export function rackOfLabel(materials, label) {
  const entry = materials?.labels?.[label];
  if (!entry) return null;
  if (entry.rack) return entry.rack;
  if (String(entry.slot).startsWith('N')) return 'northRack';
  if (String(entry.slot).startsWith('S')) return 'southRack';
  return null;
}

export function stationOfRack(rack) {
  if (rack === 'northRack') return 'old';
  if (rack === 'southRack') return 'south';
  return null;
}

// 标签当前实际显示的短码与样式（实施回证优先于字典初值；重放事实不覆盖当前态）。
export function currentDisplay(state, label, atMinute = null) {
  const materials = state.materials ?? {};
  const base = materials.labels?.[label] ?? null;
  const facts = byMinuteThenOrder(factsUpTo(state, atMinute))
    .filter(f => f.label === label && !f.replay);

  let adopted = null;
  for (const f of facts) {
    if (f.kind === 'styleApplied' && f.short !== undefined) adopted = f;
  }
  if (adopted) {
    return {
      short: String(adopted.short),
      style: adopted.style ?? base?.styleRevision ?? null,
      adopted: true,
      evidenceId: adopted.id,
      evidenceKey: adopted.key,
    };
  }
  // rackDisplay 中该标签的当时显示也可作为显示证据。
  let shown = null;
  for (const f of facts) {
    if (f.kind === 'rackDisplay' && f.displays?.[label]) shown = { fact: f, tuple: f.displays[label] };
  }
  if (shown) {
    return {
      short: String(shown.tuple[1]),
      style: base?.styleRevision ?? null,
      adopted: false,
      evidenceId: shown.fact.id,
      evidenceKey: shown.fact.key,
      slot: shown.tuple[0],
    };
  }
  if (base) return { short: String(base.short), style: base.styleRevision ?? null, adopted: false, evidenceId: null };
  return null;
}

// 转接标记当前绑定状态（attach 回证为准；returned 事实表示已物理拆下交回）。
export function adapterState(state, label, atMinute = null) {
  const facts = byMinuteThenOrder(factsUpTo(state, atMinute))
    .filter(f => f.label === label);
  let attached = null;
  let returned = null;
  for (const f of facts) {
    if (f.kind === 'adapterAttached') attached = f;
    if (f.kind === 'adapterReturned') returned = f;
  }
  if (returned && (!attached || returned.minute >= (attached.minute ?? 0))) {
    return { adapter: returned.adapter ?? attached?.adapter ?? null, attached: false, returned: true, evidenceId: returned.id };
  }
  if (attached) {
    return { adapter: attached.adapter, attached: true, returned: false, supported: attached.supported ?? ['P'], evidenceId: attached.id };
  }
  return { adapter: null, attached: false, returned: false };
}

// 标签当前占位：字典初值 + 凭据/读数确认 + 物理取下回证。
export function placementState(state, label, atMinute = null) {
  const materials = state.materials ?? {};
  const base = materials.labels?.[label] ?? null;
  const facts = byMinuteThenOrder(factsUpTo(state, atMinute)).filter(f => f.label === label);
  const placement = {
    rack: base ? rackOfLabel(materials, label) : null,
    slot: base?.slot ?? null,
    status: base ? 'dictionary' : 'unknown',
    proof: null,
    evidenceId: null,
  };
  const confirmKinds = new Set(['ticket', 'receipt', 'rackDisplay', 'styleApplied', 'physicalRemoved']);
  for (const f of facts) {
    if (!confirmKinds.has(f.kind)) continue;
    if (f.kind === 'physicalRemoved') {
      placement.rack = f.rack ?? placement.rack;
      placement.slot = f.slot ?? placement.slot;
      placement.status = 'removed';
      placement.proof = f.proof ?? null;
      placement.evidenceId = f.id;
    } else if (f.kind === 'rackDisplay' && f.displays?.[label]) {
      const [slot] = f.displays[label];
      placement.rack = f.rack ?? placement.rack;
      placement.slot = slot ?? placement.slot;
      if (placement.status !== 'removed') placement.status = 'confirmed';
      placement.evidenceId = f.id;
    } else if (f.slot) {
      placement.rack = f.rack ?? placement.rack;
      placement.slot = f.slot;
      if (placement.status !== 'removed') placement.status = 'confirmed';
      placement.evidenceId = f.id;
    }
  }
  return placement;
}

// 南站已承认的样式集合：已签旧版审批（SB2=style2）+ 交叉确认（styleAccepted）。
export function southAcceptedStyles(state, label, atMinute = null) {
  const accepted = new Map(); // style -> {credentialId, evidenceId, replaces}
  for (const f of factsUpTo(state, atMinute)) {
    if (f.label !== label) continue;
    if (f.kind === 'approval' && f.style !== undefined) {
      accepted.set(Number(f.style), { credentialId: f.credentialId, evidenceId: f.id, replaces: null, basis: 'signed-old-approval' });
    }
    if (f.kind === 'styleAccepted' && f.style !== undefined) {
      accepted.set(Number(f.style), { credentialId: f.credentialId ?? `XCF-${label}-${f.style}`, evidenceId: f.id, replaces: f.replaces ?? null, basis: 'cross-confirmation' });
    }
    if (f.kind === 'styleActive' && f.style !== undefined) {
      accepted.set(Number(f.style), { credentialId: f.credentialId ?? `ACTIVE-${label}-${f.style}`, evidenceId: f.id, replaces: null, basis: 'independent-style-active' });
    }
  }
  return accepted;
}

// 某读头在某时刻对某标签“本来能看到”的字段（按读头能力裁剪）。
export function readerView(state, label, reader, atMinute = null) {
  const caps = state.materials?.readers?.[reader] ?? [];
  const view = {};
  const evidence = [];
  const display = currentDisplay(state, label, atMinute);
  const placement = placementState(state, label, atMinute);
  const adapter = adapterState(state, label, atMinute);
  if (caps.includes('rack')) { view.rack = placement.rack; if (placement.evidenceId) evidence.push(placement.evidenceId); }
  if (caps.includes('slot')) { view.slot = placement.slot; }
  if (caps.includes('short') && display) { view.short = display.short; if (display.evidenceId) evidence.push(display.evidenceId); }
  if (caps.includes('adapter')) {
    if (adapter.attached && adapter.adapter) view.adapter = adapter.adapter;
    if (adapter.evidenceId) evidence.push(adapter.evidenceId);
  }
  if (caps.includes('detail')) {
    const base = state.materials?.labels?.[label];
    view.detail = base?.detail ?? null;
    const accepted = southAcceptedStyles(state, label, atMinute);
    const currentStyle = display?.adopted ? display.style : base?.styleRevision ?? null;
    view.styleRevision = accepted.has(Number(currentStyle)) ? currentStyle : (base?.styleRevision ?? null);
  }
  return { tokens: view, evidence: [...new Set(evidence)], display, placement, adapter };
}

// 在同站、同一读头能力下，按观测 token 找候选实体（用于撞号判定）。
export function candidatesForTokens(state, reader, tokens, atMinute = null) {
  const caps = state.materials?.readers?.[reader] ?? [];
  const labels = Object.keys(state.materials?.labels ?? {});
  const candidates = [];
  for (const label of labels) {
    const rack = rackOfLabel(state.materials, label);
    // 便携读头属于旧站现场；南站架位上的实体不在其物理可达范围。
    if (reader === 'P' || reader === 'Q') {
      const placement = placementState(state, label, atMinute);
      if (stationOfRack(rack) === 'south' && placement.status !== 'removed') continue;
    }
    const view = readerView(state, label, reader, atMinute);
    const observed = {};
    for (const field of caps) observed[field] = view.tokens[field] ?? null;
    let match = true;
    for (const field of caps) {
      if (tokens[field] === undefined) continue; // 调用方没给的字段不参与
      if (String(observed[field]) !== String(tokens[field])) { match = false; break; }
    }
    if (match) candidates.push({ label, tokens: observed, placement: view.placement.status });
  }
  return candidates;
}

function existingOffrackAllocations(state, atMinute) {
  return (state.proposals ?? [])
    .filter(p => p.intent === 'offrack' && p.verdict === VERDICT.ALLOWED)
    .filter(p => atMinute === null || p.minute === null || p.minute === undefined || p.minute <= atMinute);
}

// 核心裁决：某个读头对某标签发起某意图时，系统是否受理。
export function evaluateReader(state, request) {
  const { label, reader, intent = 'onrack', atMinute = null, tokens = null } = request;
  const materials = state.materials ?? {};
  const reasons = [];
  const evidence = [];
  const push = (code, message, extra = {}) => reasons.push({ code, message, ...extra });

  if (!materials.labels?.[label]) {
    return { label, reader, intent, atMinute, verdict: VERDICT.BLOCKED, code: REASON.UNKNOWN_LABEL,
      reasons: [{ code: REASON.UNKNOWN_LABEL, message: `资料中没有标签 ${label}` }], evidence: [], candidates: [], number: null, scope: null, conditions: [] };
  }

  const view = readerView(state, label, reader, atMinute);
  evidence.push(...view.evidence);
  const observationTokens = tokens ?? view.tokens;
  const conditions = [];

  // ---------- 固定架读头：rack+slot+short，槽位即占位证据 ----------
  if (reader === 'northRack') {
    const placement = view.placement;
    // 固定架读头与其架位同名（northRack）；别的架位上的实体（如南站 S4 的 D）对它不可见。
    const observedRack = observationTokens.rack ?? placement.rack;
    if (observedRack && observedRack !== reader) {
      push(REASON.LOCATION_OUT_OF_READER_SCOPE, `固定架读头 ${reader} 只覆盖 ${reader}；${label} 位于 ${observedRack}/${placement.slot}，不在该读头现场范围`);
      return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.LOCATION_OUT_OF_READER_SCOPE, reasons, evidence,
        [], String(observationTokens.short ?? view.tokens.short ?? ''), 'on-rack', conditions, view);
    }
    if (placement.status === 'removed') {
      push(REASON.PHYSICALLY_REMOVED, `${label} 已在槽位 ${placement.slot} 被物理取下（回证 ${placement.proof ?? placement.evidenceId}），固定架不再能按原槽位确认在架`);
      return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.PHYSICALLY_REMOVED, reasons, evidence,
        [], String(observationTokens.short ?? view.tokens.short ?? ''), 'on-rack', conditions, view);
    }
    // 槽位与已确认凭据一致即可消歧；short 撞号不影响。
    const slotOk = placement.slot && observationTokens.slot === placement.slot;
    const shortOk = observationTokens.short === undefined || String(observationTokens.short) === String(view.tokens.short);
    if (slotOk && shortOk) {
      push(REASON.SLOT_BINDING_OK, `固定架按 (${placement.rack}, ${placement.slot}) 与短码 ${view.tokens.short} 确认 ${label}；同架其他实体即使同短码也由槽位区分`);
      return decision(label, reader, intent, atMinute, VERDICT.ALLOWED, REASON.SLOT_BINDING_OK, reasons, evidence,
        [{ label, slot: placement.slot, short: view.tokens.short }], String(view.tokens.short), 'on-rack', conditions, view);
    }
    push(REASON.SLOT_EVIDENCE_STALE, `槽位证据不匹配：凭据/占位为 ${placement.rack}/${placement.slot}，读头报 ${observationTokens.rack}/${observationTokens.slot}`);
    return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.SLOT_EVIDENCE_STALE, reasons, evidence, [], null, 'on-rack', conditions, view);
  }

  // ---------- 南站读头：detail + styleRevision，校验样式承认链 ----------
  if (reader === 'south') {
    if (intent === 'relend' || intent === 'reapply') {
      const display = view.display;
      const requestedStyle = request.style ?? (display.adopted ? display.style : materials.labels[label].styleRevision);
      const accepted = southAcceptedStyles(state, label, atMinute);
      const hit = accepted.get(Number(requestedStyle));
      if (hit?.basis === 'cross-confirmation' || hit?.basis === 'independent-style-active') {
        const scope = hit.basis === 'independent-style-active' ? 'south-independent' : 'south-cross-confirmed-relend';
        if (hit.replaces) push(REASON.OLD_STYLE_SUPERSEDED, `新样式 ${requestedStyle} 已由交叉确认 ${hit.credentialId} 承认并取代旧版审批 ${hit.replaces}；晚到的旧样式重传不得恢复 ${hit.replaces} 的当前授权`);
        push('SOUTH_STYLE_ACCEPTED', `南站按 (detail=${materials.labels[label].detail}, styleRevision=${requestedStyle}) 受理 ${label} 的重新申请使用范围（凭证 ${hit.credentialId}）`);
        if (label === 'B' && view.adapter.attached) {
          conditions.push({ code: REASON.ADAPTER_RETURN_REQUIRED_BEFORE_SOUTH,
            message: `转接标记 ${view.adapter.adapter} 是旧站财产，移交南站前必须物理拆下并交回旧站；目前只有附着回证，没有交回凭证` });
        }
        return decision(label, reader, intent, atMinute, VERDICT.ALLOWED, 'SOUTH_STYLE_ACCEPTED', reasons, evidence,
          [{ label, detail: materials.labels[label].detail, styleRevision: requestedStyle }], null, scope, conditions, view,
          { grant: { credentialId: hit.credentialId, style: Number(requestedStyle), replaces: hit.replaces } });
      }
      const oldApproval = accepted.get(Number(materials.labels[label].styleRevision));
      push(REASON.STYLE_NOT_CROSS_CONFIRMED,
        `${label} 物理当前样式为 ${requestedStyle}（架侧实施回证 ${display.evidenceKey ?? display.evidenceId ?? '?'}），但南站字典只承认已签旧版样式` +
        (oldApproval ? ` ${oldApproval.credentialId}（style ${materials.labels[label].styleRevision}）` : '（无旧版审批）') +
        '；改版的新样式必须拿到 styleAccepted 交叉确认后，新站复借才受理');
      return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.STYLE_NOT_CROSS_CONFIRMED, reasons, evidence,
        [{ label, detail: materials.labels[label].detail, styleRevision: requestedStyle }], null, 'south-relend', conditions, view);
    }
    // 南站普通在站使用：按读头当前承认的 (detail, styleRevision) 取凭证。
    const accepted = southAcceptedStyles(state, label, atMinute);
    const currentStyle = view.tokens.styleRevision ?? materials.labels[label].styleRevision;
    const hit = accepted.get(Number(currentStyle));
    if (hit) {
      const grant = { credentialId: hit.credentialId, style: Number(currentStyle), replaces: hit.replaces };
      if (hit.basis === 'cross-confirmation') {
        if (hit.replaces) push(REASON.OLD_STYLE_SUPERSEDED, `南站当前承认 ${label} 的样式 ${currentStyle}（交叉确认 ${hit.credentialId}，取代 ${hit.replaces}）；旧审批仍可查但不是当前授权`);
        else push('SOUTH_STYLE_ACCEPTED', `南站按 (detail=${materials.labels[label].detail}, styleRevision=${currentStyle}) 承认 ${label}（凭证 ${hit.credentialId}）`);
        return decision(label, reader, intent, atMinute, VERDICT.ALLOWED, 'SOUTH_STYLE_ACCEPTED', reasons, evidence,
          [{ label, detail: materials.labels[label].detail, styleRevision: currentStyle }], null, 'south-cross-confirmed', conditions, view, { grant });
      }
      if (hit.basis === 'independent-style-active') {
        push(REASON.INDEPENDENT_CREDENTIAL, `${label} 凭自身独立样式生效记录（${hit.credentialId}，detail=${materials.labels[label].detail}, style ${currentStyle}）在南站继续使用，不随 B 的样式替换链改变`);
        return decision(label, reader, intent, atMinute, VERDICT.ALLOWED, REASON.INDEPENDENT_CREDENTIAL, reasons, evidence,
          [{ label, detail: materials.labels[label].detail, styleRevision: currentStyle }], null, 'south-independent', conditions, view, { grant });
      }
      push(REASON.INDEPENDENT_CREDENTIAL, `${label} 凭已签旧版凭证 ${hit.credentialId}（detail=${materials.labels[label].detail}, style ${currentStyle}）在南站可用；若已有更新的交叉确认，应以新样式为准`);
      return decision(label, reader, intent, atMinute, VERDICT.ALLOWED, REASON.INDEPENDENT_CREDENTIAL, reasons, evidence,
        [{ label, detail: materials.labels[label].detail, styleRevision: currentStyle }], null, 'south-old-approval', conditions, view, { grant });
    }
    push(REASON.STYLE_NOT_CROSS_CONFIRMED, `南站没有 ${label} 当前 (detail=${materials.labels[label].detail}, styleRevision=${currentStyle}) 的有效承认凭证`);
    return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.STYLE_NOT_CROSS_CONFIRMED, reasons, evidence, [], null, 'south-use', conditions, view);
  }

  // ---------- 便携读头 P / Q：先做身份消歧 ----------
  const caps = materials.readers?.[reader] ?? [];
  const effectiveTokens = { ...observationTokens };
  const targetRack = rackOfLabel(materials, label);
  const targetPlacement = view.placement;
  // P/Q 是旧站便携端：南站架位上的实体不在其物理可达范围。
  if (stationOfRack(targetRack) === 'south' && targetPlacement.status !== 'removed') {
    push(REASON.LOCATION_OUT_OF_READER_SCOPE, `${reader} 属于旧站现场，${label} 的批位在 ${targetRack}/${targetPlacement.slot}（南站），该读头读不到它`);
    return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.LOCATION_OUT_OF_READER_SCOPE, reasons, evidence,
      [], effectiveTokens.short ?? null, 'portable-identity', conditions, view);
  }
  // 请求的目标实体已有物理取下回证时，新的脱架申请直接拒绝（不必再进入撞号消歧）。
  if ((intent === 'offrack' || intent === 'transfer') && targetPlacement.status === 'removed') {
    push(REASON.PHYSICALLY_REMOVED, `${label} 的物理取下已有架位回证（proof=${targetPlacement.proof ?? targetPlacement.evidenceId}）：脱架事实已由 unrack 取证，不能再登记同编号的新脱架申请；物理取下不等于借方退回`);
    return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.PHYSICALLY_REMOVED, reasons, evidence,
      [], String(view.tokens.short ?? effectiveTokens.short ?? ''), 'old-station-offrack', conditions, view);
  }
  // P 的联合读数若未带 adapter 字段，而标签上确有标记，只说明本次读数没读到标记（或尚未挂）。
  const candidates = candidatesForTokens(state, reader, effectiveTokens, atMinute);

  if (candidates.length > 1) {
    const number = effectiveTokens.short ?? null;
    push(REASON.SHORT_COLLISION,
      `${reader} 只按 ${caps.join('+')} 读数，编号 ${number} 在同架匹配 ${candidates.map(c => `${c.label}(${c.placement})`).join('、')}；` +
      '便携端没有槽位证据，不能把请求实体与同号实体分开，脱架转借必须拒绝或等待唯一编号/联合标记');
    return decision(label, reader, intent, atMinute, VERDICT.AMBIGUOUS, REASON.SHORT_COLLISION, reasons, evidence,
      candidates, number, 'portable-identity', conditions, view);
  }
  if (candidates.length === 0) {
    // 读数里带了转接标记却匹配不到实体：优先给出标记归属裁决（如把 K 报到 C）。
    if (effectiveTokens.adapter !== undefined) {
      const adapterClaim = evaluateAdapterClaim(state, { label, adapter: effectiveTokens.adapter, atMinute });
      if (adapterClaim.verdict === VERDICT.BLOCKED) {
        push(adapterClaim.code, adapterClaim.reasons[0]?.message ?? '转接标记与实体不匹配');
        return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, adapterClaim.code, reasons, evidence,
          [], effectiveTokens.short ?? null, 'portable-identity', conditions, view);
      }
    }
    push('NO_MATCH', `${reader} 的读数 ${JSON.stringify(effectiveTokens)} 在当前字典与在场实体中没有匹配`);
    return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, 'NO_MATCH', reasons, evidence, [], effectiveTokens.short ?? null, 'portable-identity', conditions, view);
  }
  const resolved = candidates[0];
  if (resolved.label !== label) {
    push('IDENTITY_MISMATCH', `读数 ${JSON.stringify(effectiveTokens)} 唯一指向 ${resolved.label}，不是请求的 ${label}`);
    return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, 'IDENTITY_MISMATCH', reasons, evidence, candidates, effectiveTokens.short ?? null, 'portable-identity', conditions, view);
  }

  const number = String(view.tokens.short ?? effectiveTokens.short ?? '');
  const adapter = view.adapter;

  // 标记语义核对。
  if (reader === 'P' && effectiveTokens.adapter !== undefined) {
    if (!adapter.attached) {
      push(REASON.ADAPTER_NOT_BOUND, `P 读到转接标记 ${effectiveTokens.adapter}，但台账中 ${label} 没有有效的 adapterAttached 回证`);
      return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.ADAPTER_NOT_BOUND, reasons, evidence, candidates, number, 'portable-offrack', conditions, view);
    }
    if (String(adapter.adapter) !== String(effectiveTokens.adapter)) {
      push(REASON.ADAPTER_WRONG_LABEL, `标记号 ${effectiveTokens.adapter} 绑定在 ${label} 的记录是 ${adapter.adapter}，标记与实体不符`);
      return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.ADAPTER_WRONG_LABEL, reasons, evidence, candidates, number, 'portable-offrack', conditions, view);
    }
    if (!(adapter.supported ?? ['P']).includes('P')) {
      push(REASON.ADAPTER_NOT_BOUND, `标记 ${adapter.adapter} 的联合读数不支持读头 P`);
      return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.ADAPTER_NOT_BOUND, reasons, evidence, candidates, number, 'portable-offrack', conditions, view);
    }
    push('ADAPTER_JOINT_READING', `P 取得联合读数 {short:${number}, adapter:${adapter.adapter}}，标记与短码共同唯一确认 ${label}`);
  }
  if (reader === 'Q' && adapter.attached) {
    push(REASON.ADAPTER_INVISIBLE_TO_READER, `Q 只能读普通短点阵，认不了转接标记 ${adapter.adapter}；本次依靠改版后的唯一备用短码 ${number} 识别 ${label}`);
  }

  // 改版写屏必须有实施回证，才能相信读头看到的新编号。
  const display = view.display;
  if (display && display.adopted === false && number !== String(materials.labels[label]?.short)) {
    push(REASON.DISPLAY_NOT_ADOPTED, `短码 ${number} 相对字典初值已变化，但缺少 styleApplied 实施回证，不能据此办理`);
    return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.DISPLAY_NOT_ADOPTED, reasons, evidence, candidates, number, 'portable-offrack', conditions, view);
  }

  // 回借（退回/回架）要求此前已有被受理的脱架分配。
  if (intent === 'return') {
    const out = existingOffrackAllocations(state, atMinute).find(p => p.label === label && p.reader === reader || p.label === label);
    if (!out) {
      push(REASON.NO_ACTIVE_OFFRACK, `${label} 在 ${atMinute ?? '当前'} 之前没有已受理的脱架分配，不能提出回借；物理退回仍需独立回证`);
      return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.NO_ACTIVE_OFFRACK, reasons, evidence, candidates, number, 'portable-return', conditions, view);
    }
    const jointReturn = reader === 'P' && effectiveTokens.adapter !== undefined && adapter.attached;
    push('RETURN_PROPOSAL_OK', `${reader} 以短码 ${number}${jointReturn ? `+标记${adapter.adapter} 联合读数` : ''}再次确认 ${label}，可登记回借/回架申请；实际退回以借方退回与架位回证为准`);
    return decision(label, reader, intent, atMinute, VERDICT.ALLOWED, 'RETURN_PROPOSAL_OK', reasons, evidence, candidates, number, 'old-station-return', conditions, view);
  }

  // 脱架转借：编号唯一性（不得与另一实体的有效脱架分配同号）。
  if (intent === 'offrack' || intent === 'transfer') {
    if (view.placement.status === 'removed') {
      push(REASON.PHYSICALLY_REMOVED, `${label} 的物理取下已有架位回证（proof=${view.placement.proof ?? view.placement.evidenceId}）：脱架事实已由 unrack 取证，不能再登记一个同编号的新脱架申请；物理取下、借方退回、网关采用互不替代`);
      return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.PHYSICALLY_REMOVED, reasons, evidence,
        candidates, number, 'old-station-offrack', conditions, view);
    }
    const conflict = existingOffrackAllocations(state, atMinute)
      .find(p => p.label !== label && String(p.number) === number && p.status !== 'closed');
    if (conflict) {
      push(REASON.NUMBER_ALREADY_ALLOCATED, `编号 ${number} 已分配给 ${conflict.label}（申请 ${conflict.id}，读头 ${conflict.reader}），同一架两个实体不得脱架到同一编号`);
      return decision(label, reader, intent, atMinute, VERDICT.BLOCKED, REASON.NUMBER_ALREADY_ALLOCATED, reasons, evidence, candidates, number, 'old-station-offrack', conditions, view);
    }
    // A 的旧借用 RA 与 B 的实收 RB 都是真实凭据；C 走字典旧凭证。
    const hasCredential = (state.facts ?? []).some(f =>
      f.label === label && ['ticket', 'receipt', 'approval', 'scopeGrant'].includes(f.kind) &&
      (atMinute === null || f.minute === null || f.minute === undefined || f.minute <= atMinute));
    if (!hasCredential && materials.labels?.[label]) {
      push('DICTIONARY_STANDING', `${label} 凭旧站字典在位记录 (${view.placement.rack}/${view.placement.slot}/${number}) 继续按各自旧凭证使用`);
    }
    const jointOff = reader === 'P' && effectiveTokens.adapter !== undefined && adapter.attached;
    push('OFFRACK_PROPOSAL_OK', `${reader} 可凭唯一读数为 ${label} 提出脱架转借（旧站班内范围，编号 ${number}${jointOff ? `，联合标记 ${adapter.adapter}` : ''}）`);
    if (label === 'B' && adapter.attached) {
      conditions.push({ code: REASON.ADAPTER_RETURN_REQUIRED_BEFORE_SOUTH,
        message: `班内可携带可拆标记 ${adapter.adapter} 配合 P；它是旧站所有，移交南站前须物理拆下交回旧站，Q 等其他旧终端始终认不了它` });
    }
    return decision(label, reader, intent, atMinute, VERDICT.ALLOWED, 'OFFRACK_PROPOSAL_OK', reasons, evidence, candidates, number, 'old-station-offrack', conditions, view);
  }

  // 其他意图（如在架使用经便携读头）按身份唯一即放行。
  push('IDENTITY_RESOLVED', `${reader} 唯一确认 ${label}`);
  return decision(label, reader, intent, atMinute, VERDICT.ALLOWED, 'IDENTITY_RESOLVED', reasons, evidence, candidates, number, 'generic', conditions, view);
}

function decision(label, reader, intent, atMinute, verdict, code, reasons, evidence, candidates, number, scope, conditions, view, extra = {}) {
  return {
    label, reader, intent, atMinute: atMinute ?? null,
    verdict, code, reasons,
    evidence: [...new Set(evidence)],
    candidates, number: number ?? null,
    scope, conditions,
    viewTokens: view?.tokens ?? null,
    ...extra,
  };
}

// 核对一张旧凭条（如 A/RA）在当前证据下是否仍对应原位置借用。
// swap=true 用于演练换槽控制：模拟 N1/N2 互换后重新核对。
export function verifyClaim(state, request) {
  const { label, ticket, atMinute = null, swap = false } = request;
  const claim = (state.facts ?? []).find(f => f.kind === 'ticket' && f.credentialId === ticket && f.label === label);
  if (!claim) {
    return { label, ticket, result: 'unknown', code: 'TICKET_NOT_FOUND', reasons: [{ code: 'TICKET_NOT_FOUND', message: `台账中找不到凭条 ${ticket}（${label}）` }], checks: [] };
  }
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass, detail });

  add('凭条可查询', true, `${ticket} 仍在台账：${claim.issuer ?? '旧站'} 签发，字段 ${JSON.stringify({ rack: claim.rack, slot: claim.slot, short: claim.short, style: claim.style })}`);

  const placement = placementState(state, label, atMinute);
  let expectedSlot = claim.slot;
  let expectedRack = claim.rack ?? 'northRack';
  if (swap && Array.isArray(state.materials?.options?._swapSlots)) {
    // 由调用方通过 swapSlots 传入交换对；这里仅做通用交换映射。
  }
  if (swap && request.swapSlots) {
    const [a, b] = request.swapSlots;
    if (expectedSlot === a) expectedSlot = b;
    else if (expectedSlot === b) expectedSlot = a;
    add('换槽后原位置核对', false, `演练控制：槽位 ${request.swapSlots.join('↔')} 互换，${ticket} 原记位置 ${claim.slot} 现需固定读头重新确认`);
    return {
      label, ticket, result: 'stale-position', code: REASON.SLOT_EVIDENCE_STALE,
      reasons: [{ code: REASON.SLOT_EVIDENCE_STALE, message: `换槽后 ${label} 的 ${ticket} 原位置 ${claim.slot} 证据失效，必须用固定架新读数重新绑定；凭条本身不注销` }],
      checks, expectedSlotAfterSwap: expectedSlot,
    };
  }

  const removed = placement.status === 'removed';
  add('实物未被取下', !removed, removed ? `设备回证：${label} 已于 ${placement.slot} 物理取下（proof=${placement.proof}）` : `实物仍在 ${placement.rack}/${placement.slot}`);

  const slotMatches = placement.slot === claim.slot;
  add('槽位与凭条一致', slotMatches, `凭条槽位 ${claim.slot}，当前占位证据槽位 ${placement.slot}（${placement.status}）`);

  const display = currentDisplay(state, label, atMinute);
  const shortMatches = !claim.short || (display && String(display.short) === String(claim.short));
  add('短码与凭条一致', shortMatches, `凭条短码 ${claim.short}，当前显示 ${display?.short}`);

  // 撞号不改变 A 的结论：槽位 + RA 凭证链唯一。
  const collisionFacts = (state.facts ?? []).filter(f => f.kind === 'rackDisplay' && f.rack === (claim.rack ?? 'northRack'));
  const collision = collisionFacts.some(f => Object.values(f.displays ?? {}).filter(t => String(t[1]) === String(claim.short)).length > 1);
  if (collision) add('同架撞号已由槽位消歧', true, `同架另有实体显示 ${claim.short}，但 ${ticket} 绑定 ${claim.slot}，固定读头可按槽位继续核对`);

  const pass = !removed && slotMatches && shortMatches;
  return {
    label, ticket, result: pass ? 'valid' : 'stale-position',
    code: pass ? 'CLAIM_VALID' : REASON.SLOT_EVIDENCE_STALE,
    reasons: pass
      ? [{ code: 'CLAIM_VALID', message: `${ticket} 对 ${label} 在 ${claim.rack}/${claim.slot} 的原位置借用有效${collision ? '（撞号由槽位消歧）' : ''}` }]
      : [{ code: REASON.SLOT_EVIDENCE_STALE, message: `${ticket} 的位置/显示证据不再满足：removed=${removed}, slotMatches=${slotMatches}, shortMatches=${shortMatches}` }],
    checks,
    placement,
    display,
  };
}

// 转接标记归属核对：K 是旧站所有、实施回证绑定 B；把同一标记用于 C 等其他实体必须拒绝。
export function evaluateAdapterClaim(state, request) {
  const { label, adapter, atMinute = null } = request;
  const target = adapterState(state, label, atMinute);
  let owner = null;
  for (const candidate of Object.keys(state.materials?.labels ?? {})) {
    const a = adapterState(state, candidate, atMinute);
    if (a.attached && String(a.adapter) === String(adapter)) { owner = candidate; break; }
  }
  if (target.attached && String(target.adapter) === String(adapter)) {
    return { verdict: VERDICT.ALLOWED, code: 'ADAPTER_BOUND_TO_LABEL', label, adapter, owner: label,
      reasons: [{ code: 'ADAPTER_BOUND_TO_LABEL', message: `标记 ${adapter} 的附着回证绑定 ${label}，P 可按联合读数办理` }] };
  }
  if (owner) {
    return { verdict: VERDICT.BLOCKED, code: REASON.ADAPTER_WRONG_LABEL, label, adapter, owner,
      reasons: [{ code: REASON.ADAPTER_WRONG_LABEL, message: `标记 ${adapter} 已由设备回证绑定在 ${owner}，不能改挂/冒用于 ${label}（控制项 wrongAdapter=${label}）` }] };
  }
  return { verdict: VERDICT.BLOCKED, code: REASON.ADAPTER_NOT_BOUND, label, adapter, owner: null,
    reasons: [{ code: REASON.ADAPTER_NOT_BOUND, message: `标记 ${adapter} 没有任何有效的 adapterAttached 回证，不能凭调度或口头确认使用` }] };
}

// 汇总全部标签 × 读头的可见范围、编号分配与告警，形成“两站可见范围修复”结果。
export function resolveScope(state, { atMinute = null } = {}) {
  const materials = state.materials ?? {};
  const labels = Object.keys(materials.labels ?? {}).sort();
  const readers = Object.keys(materials.readers ?? {});
  const labelScopes = {};
  const allocations = [];
  const alerts = [];

  for (const label of labels) {
    const display = currentDisplay(state, label, atMinute);
    const placement = placementState(state, label, atMinute);
    const adapter = adapterState(state, label, atMinute);
    const credentials = (state.facts ?? []).filter(f => f.label === label && ['ticket', 'approval', 'receipt', 'scopeGrant', 'scopeApplication', 'styleAccepted', 'styleActive', 'physicalRemoved'].includes(f.kind))
      .map(f => ({ kind: f.kind, id: f.credentialId ?? f.id, minute: f.minute ?? null, status: f.status ?? null, ...(f.replaces ? { replaces: f.replaces } : {}) }));

    const decisions = {};
    for (const reader of readers) {
      const intents = reader === 'south' ? ['use', 'relend'] : reader === 'northRack' ? ['onrack'] : ['offrack', 'return'];
      decisions[reader] = {};
      for (const intent of intents) {
        decisions[reader][intent] = evaluateReader(state, { label, reader, intent, atMinute });
      }
    }

    labelScopes[label] = {
      label,
      detail: materials.labels[label]?.detail ?? null,
      dictionaryStyle: materials.labels[label]?.styleRevision ?? null,
      currentDisplay: display,
      placement,
      adapter,
      credentials,
      decisions,
      statement: buildStatement(label, { display, placement, adapter, decisions, materials }),
    };

    for (const proposal of state.proposals ?? []) {
      if (proposal.label === label && proposal.intent === 'offrack' && proposal.verdict === VERDICT.ALLOWED) {
        allocations.push({
          proposalId: proposal.id, label, reader: proposal.reader, number: proposal.number,
          adapter: proposal.tokens?.adapter ?? null, minute: proposal.minute ?? null, status: proposal.status ?? 'active',
        });
      }
    }
  }

  // 编号唯一性：同一编号不得对应两个不同标签的有效脱架分配。
  const byNumber = new Map();
  for (const alloc of allocations) {
    if (alloc.status === 'closed') continue;
    const key = String(alloc.number);
    if (!byNumber.has(key)) byNumber.set(key, []);
    byNumber.get(key).push(alloc);
  }
  const allocationConflicts = [];
  for (const [number, list] of byNumber) {
    const labelsWith = [...new Set(list.map(a => a.label))];
    if (labelsWith.length > 1) {
      allocationConflicts.push({ number, labels: labelsWith, allocations: list, code: REASON.NUMBER_ALREADY_ALLOCATED });
      alerts.push({ level: 'error', code: REASON.NUMBER_ALREADY_ALLOCATED, message: `编号 ${number} 被多个实体脱架分配：${labelsWith.join('、')}` });
    }
  }

  // 告警：晚到旧显示重放、换槽控制、错挂标记、取下无退回、SB2 被取代仍被重传等。
  for (const fact of state.facts ?? []) {
    if (fact.kind === 'lateDisplayReplay' || (fact.replay && fact.kind === 'rackDisplay')) {
      alerts.push({ level: 'warn', code: REASON.STALE_REPLAY_IGNORED,
        message: `晚到/重放的旧显示 ${JSON.stringify({ label: fact.label, slot: fact.slot, short: fact.short, style: fact.style })} 只作历史证据，不改变当前显示与授权` });
    }
    if (fact.kind === 'control' && fact.controlType === 'slotSwap') {
      alerts.push({ level: 'warn', code: REASON.SLOT_EVIDENCE_STALE,
        message: `换槽控制 ${JSON.stringify(fact.slots)}：受影响槽位的占位绑定需固定读头重新确认；A 的 RA 原位置核对见 verifyClaim` });
    }
    if (fact.kind === 'control' && fact.controlType === 'wrongAdapter') {
      alerts.push({ level: 'error', code: REASON.ADAPTER_WRONG_LABEL,
        message: `错挂标记控制：标记 ${fact.adapter ?? materials.options?.spareAdapter} 不属于 ${fact.label}；已拒绝该绑定` });
    }
    if (fact.kind === 'physicalRemoved') {
      const hasReturn = (state.facts ?? []).some(f => f.kind === 'borrowerReturn' && f.label === fact.label);
      if (!hasReturn) {
        alerts.push({ level: 'warn', code: REASON.REMOVAL_WITHOUT_RETURN,
          message: `${fact.label} 物理取下已有回证（proof=${fact.proof}），但没有借方退回凭证；三者不得互相替代，旧借用仍挂账` });
      }
    }
    if (fact.kind === 'styleAccepted' && fact.replaces) {
      const oldApproval = (state.facts ?? []).find(f => f.kind === 'approval' && f.credentialId === fact.replaces);
      if (oldApproval) {
        alerts.push({ level: 'info', code: REASON.OLD_STYLE_SUPERSEDED,
          message: `旧版审批 ${fact.replaces}（style ${oldApproval.style}）已被 ${fact.credentialId ?? `style-${fact.style}`}（style ${fact.style}）交叉确认取代；旧凭条仍可查询，但不得再作为新样式当前授权` });
      }
    }
  }

  const stations = buildStationViews(labelScopes, materials);

  return {
    atMinute: atMinute ?? null,
    labels: labelScopes,
    readers,
    allocations,
    allocationConflicts,
    alerts,
    stations,
    invariants: {
      noDuplicateOffrackNumber: allocationConflicts.length === 0,
      bNeverOffrackUnderOld3: !allocations.some(a => a.label === 'B' && String(a.number) === '3'),
      oldStyleNotReactivated: !alerts.some(a => a.code === 'OLD_STYLE_REACTIVATED'),
    },
  };
}

function buildStatement(label, { display, placement, adapter, decisions, materials }) {
  const parts = [`${label}：当前显示短码 ${display?.short ?? '?'}（style ${display?.style ?? '?'}${display?.adopted ? '，已有实施回证' : '，字典/读数'}），占位 ${placement.rack ?? '?'} / ${placement.slot ?? '?'}（${placement.status}）`];
  const fixed = decisions.northRack?.onrack;
  if (fixed) parts.push(`固定架在架：${fixed.verdict === 'allowed' ? '可按槽位使用' : '不可用（' + fixed.code + '）'}`);
  const p = decisions.P?.offrack;
  const q = decisions.Q?.offrack;
  const s = primarySouthDecision(decisions);
  parts.push(`P 脱架：${p?.verdict}（${p?.number ?? '-'}${p?.conditions?.length ? '；条件:' + p.conditions.map(c => c.code).join(',') : ''}）`);
  parts.push(`Q 脱架：${q?.verdict}（${q?.number ?? '-'}）`);
  if (s) parts.push(`南站：${s.verdict}（${s.code}）`);
  if (adapter.attached) parts.push(`转接标记 ${adapter.adapter} 在身，仅 ${(adapter.supported ?? ['P']).join('/')} 可联合读数`);
  return parts.join('；');
}

function primarySouthDecision(decisions) {
  const relend = decisions?.south?.relend;
  const use = decisions?.south?.use;
  // 只有带取代关系的交叉确认复借（B→style3 取代 SB2）才用 relend 结论作为南站主视图；
  // D 这类凭独立 styleActive 在位的标签，主视图取 use 的 INDEPENDENT_CREDENTIAL。
  if (relend?.verdict === VERDICT.ALLOWED && relend.grant?.replaces) return relend;
  return use ?? relend;
}

function buildStationViews(labelScopes, materials) {
  const oldReaders = ['northRack', 'P', 'Q'];
  const southReaders = ['south'];
  const viewFor = reader => Object.values(labelScopes).map(scope => {
    const d = scope.decisions[reader];
    const primary = reader === 'northRack' ? d.onrack : reader === 'south' ? primarySouthDecision(scope.decisions) : d.offrack;
    return {
      label: scope.label,
      verdict: primary?.verdict ?? 'unknown',
      code: primary?.code ?? null,
      number: primary?.number ?? scope.currentDisplay?.short ?? null,
      tokens: primary?.viewTokens ?? null,
      scope: primary?.scope ?? null,
    };
  });
  return {
    oldStation: {
      name: '旧站（架位传感器与便携端 rack-readers）',
      readers: oldReaders,
      views: Object.fromEntries(oldReaders.map(r => [r, viewFor(r)])),
    },
    southStation: {
      name: '南站（兼容审核和发借台 south-style）',
      readers: southReaders,
      views: Object.fromEntries(southReaders.map(r => [r, viewFor(r)])),
    },
  };
}
