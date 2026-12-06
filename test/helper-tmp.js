  /**
   * 实体消解（两阶段）：先按向量建库，再回写 node.entities。
   * 工具和写入钩子共用同一条路径；只处理「还没有 entities」的节点（force 可重做）。
   */
  const resolvePendingEntities = async (runCtx, { home, graph, sessionId, limit = null, force = false, batch = 16, dryRun = false }) => {
    const store = loadEntities(home);

    // 只收「像实体」的提及：单字符、纯数值、纯版本号是抽取噪声，不该进实体库
    const usableMention = (raw) => {
      const text = String(raw ?? '').trim();
      if (text.length < 2) return false;
      if (/^[\d.\s]+$/.test(text)) return false;
      if (/^v?\d+(\.\d+)*(?:[-+][\w.]+)?$/i.test(text)) return false;
      if (/^[\d.\-_+]+$/.test(text)) return false;
      return true;
    };

    const targets = graph.nodes.filter(
      (node) =>
        (force === true || !Array.isArray(node.entities) || node.entities.length === 0) &&
        Array.isArray(node.keys) &&
        node.keys.length > 0,
    );
    const cap = Math.max(1, Math.min(targets.length, Math.trunc(limit ?? targets.length)));
    const queue = targets.slice(0, cap);
    const mentionSet = new Set();
    for (const node of queue) for (const key of node.keys) if (usableMention(key)) mentionSet.add(String(key).trim());
    const mentions = [...mentionSet];
    if (mentions.length === 0) {
      return { ok: true, detail: `没有待消解的实体（节点 ${queue.length} 个，可用的提及为 0）。` };
    }

    if (dryRun) {
      return {
        ok: true,
        detail: `待消解：${queue.length} 个节点 / ${mentions.length} 个唯一提及；实体库现有 ${storeStats(store).entities} 个（dryRun，没动任何东西）。`,
      };
    }

    // 1) 批量向量：一次算够，别每个节点重新调 embedding
    const cfg = embedConfig(opts);
    const vecOf = new Map();
    const notes = [];
    if (cfg.enabled) {
      for (let at = 0; at < mentions.length; at += 32) {
        const chunk = mentions.slice(at, at + 32);
        try {
          const vecs = await embedTexts({ ...cfg, timeoutMs: 60000 }, chunk);
          chunk.forEach((mention, i) => {
            const vec = vecs[i];
            if (Array.isArray(vec) && vec.length > 0) vecOf.set(mention, vec);
          });
        } catch (error) {
          notes.push(`向量批次失败：${error instanceof Error ? error.message : String(error)}`);
          break;
        }
      }
    } else {
      notes.push('embed 未启用：只按别名匹配，新提及建库但不参与向量检索');
    }

    // 2) 阶段一：按向量建库（别名命中 → 高置信挂接 → 低置信新建 → 中间带攒批）
    const thresholds = { autoLink: 0.95, newEntity: 0.78, margin: 0.02, batch: Math.max(4, Math.min(32, Math.trunc(batch ?? 16))) };
    const middle = [];
    let linked = 0;
    let created = 0;
    for (const mention of mentions) {
      const known = findByName(store, mention);
      if (known) {
        // 别名命中：只补别名，不重复计数（节点挂接在阶段二统一做）
        linkMention(store, { entityId: known.id, alias: mention, nodeId: null });
        linked += 1;
        continue;
      }
      const vec = vecOf.get(mention);
      if (!vec) {
        // 没有向量（embed 未启用/失败）也要建库：别名表是纯文本的，先能用起来
        addEntity(store, { name: mention, aliases: [mention], nodeId: null });
        created += 1;
        continue;
      }
      const hits = entitySearch(store, vec, 8);
      const top1 = hits[0] ?? null;
      const top2 = hits[1] ?? null;
      const gap = top2 ? top1.cos - top2.cos : Infinity;
      if (!top1 || top1.cos < thresholds.newEntity) {
        addEntity(store, { name: mention, aliases: [mention], vec, nodeId: null });
        created += 1;
        continue;
      }
      if (top1.cos >= thresholds.autoLink && gap >= thresholds.margin) {
        linkMention(store, { entityId: top1.id, alias: mention, nodeId: null });
        linked += 1;
        continue;
      }
      middle.push({ mention, vec, hits });
    }

    // 3) 阶段一（中间带）：批量问模型
    let llmCalls = 0;
    let llmLinked = 0;
    let llmCreated = 0;
    for (let at = 0; at < middle.length; at += thresholds.batch) {
      const chunk = middle.slice(at, at + thresholds.batch);
      const items = chunk.map((row, i) => ({
        i,
        mention: row.mention,
        context: '',
        candidates: row.hits.map((hit) => {
          const entity = store.entities?.[hit.id];
          const nodeIds = Array.isArray(entity?.nodeIds) ? entity.nodeIds : [];
          return {
            id: hit.id,
            name: entity?.name ?? '',
            aliases: entity?.aliases ?? [],
            count: entity?.count ?? 0,
            // 图结构辅助：候选实体关联的节点越多，越可能被提及过；只作参考，不单独定论
            overlap: Math.min(1, nodeIds.length / 20),
          };
        }),
      }));
      let verdict = null;
      try {
        verdict = await judgeBatch(runCtx, { items, store, opts: { batch: thresholds.batch } });
      } catch {
        verdict = null;
      }
      llmCalls += 1;
      if (!verdict) {
        // 整批失败：这些提及先不建，留给下一轮（宁可漏，不许错切）
        continue;
      }
      for (const row of verdict.items) {
        const src = chunk[row.i];
        if (!src) continue;
        if (typeof row.entityId === 'string' && store.entities?.[row.entityId]) {
          linkMention(store, { entityId: row.entityId, alias: src.mention, nodeId: null });
          llmLinked += 1;
        } else {
          addEntity(store, { name: src.mention, aliases: [src.mention], vec: src.vec, type: row.type ?? null, nodeId: null });
          llmCreated += 1;
        }
      }
    }

    // 4) 阶段二：把每个节点的提及挂到实体上（nodeIds 去重，不重复计数）
    let attached = 0;
    for (const node of queue) {
      const ids = [];
      for (const key of node.keys ?? []) {
        if (!usableMention(key)) continue;
        const hit = findByName(store, String(key).trim());
        if (!hit) continue;
        ids.push(hit.id);
        if (!Array.isArray(hit.nodeIds)) hit.nodeIds = [];
        if (!hit.nodeIds.includes(node.id)) hit.nodeIds.push(node.id);
      }
      if (ids.length > 0) {
        node.entities = [...new Set(ids)];
        attached += 1;
      }
    }

    saveEntities(home, store);
    commitGraph(home, graph, sessionId ?? 'anon');

    const s = storeStats(store);
    return {
      ok: true,
      detail: [
        `实体消解完成：提及 ${mentions.length} 个 → 实体库 ${s.entities} 个（新建 ${created + llmCreated} · 挂接 ${linked + llmLinked}）`,
        `LLM 裁决：${llmCalls} 批 · 中间带 ${middle.length} 条`,
        `节点挂接：${attached} / ${queue.length}`,
        notes.length > 0 ? `注意：${notes.join('；')}` : '无降级',
      ].filter(Boolean).join('\n'),
    };
  };

