// router.js —— 启动流程、消息路由、书签事件监听（组装层，不含具体实现）
// 依赖 rules.js / bookmarks.js / classify.js

const DEFAULT_CFG = {
  enabled: true,
  useai: true,
  aibase: 'https://api.deepseek.com/v1',
  aimodel: 'deepseek-chat',
  apikey: '',
  unknown: CONST.UNKNOWN_PREFIX,
  dedupe: true
};

// 只取需要的键：get(null) 会把几十 KB 的规则补丁也拖出来，而大部分消息用不到
const CFG_KEYS = ['enabled', 'useai', 'aibase', 'aimodel', 'apikey', 'unknown', 'dedupe'];

async function cfg() {
  const s = await chrome.storage.local.get(CFG_KEYS);
  return Object.assign({}, DEFAULT_CFG, s);
}

// 规则补丁的读写（设置页的可视化编辑都走这两个函数）
async function getPatch() {
  const s = await chrome.storage.local.get('rulesPatch');
  const p = s.rulesPatch || {};
  return {
    domainRules: p.domainRules || {},
    keywordRules: (p.keywordRules || []).slice(),
    domainRemove: (p.domainRemove || []).slice(),
    keywordRemove: (p.keywordRemove || []).slice(),
    prefixRemove: Object.assign({}, p.prefixRemove || {})
  };
}

// 落盘并立即应用到内存（不用重新加载扩展就能看到效果）
async function savePatch(p) {
  p.domainRemove = Array.from(new Set(p.domainRemove));
  p.keywordRemove = Array.from(new Set(p.keywordRemove));
  p.prefixRemove = p.prefixRemove || {};
  // 停用标记同步进 RULES_META，导出规则时才能带上（无损往返）
  RULES_META.domainRemove = p.domainRemove;
  RULES_META.keywordRemove = p.keywordRemove;
  RULES_META.prefixRemove = p.prefixRemove;
  await chrome.storage.local.set({ rulesPatch: p });
  applyRulesPatch(p);
  return p;
}

// 把已删除的类别从文件夹配置里摘掉（只改内存；写盘由调用方决定）
// 自带类别的归属存在 FOLDERS[].prefixes 里，删类别就得同时摘掉它，否则下次重建映射又活过来
function applyPrefixRemove(map) {
  let hit = 0;
  for (const pfx in (map || {})) {
    for (const f of FOLDERS) {
      const before = f.prefixes.length;
      f.prefixes = f.prefixes.filter(p => p !== pfx);
      if (f.prefixes.length !== before) hit++;
    }
  }
  if (hit) rebuildPrefixMap();
  return hit;
}

// 把补丁里所有引用 oldName 的规则迁移到 newName（改名与合并共用）。
// 只改规则数据：域名 key 不动、正则 source/flags 不动；内置关键词靠 keywordRemove 压制。
// 返回迁移的规则条数。patch 对象原地修改（keywordRules 会被去重后重新赋值）。
function migrateRulesInPatch(patch, oldName, newName) {
  let rules = 0;

  // 1) 域名规则：v[0] 改名；已被停用的不碰
  for (const k in DOMAIN_RULES) {
    if (DOMAIN_RULES[k][0] !== oldName || patch.domainRemove.indexOf(k) >= 0) continue;
    const v = DOMAIN_RULES[k];
    patch.domainRules[k] = [newName, v[1], v[2]];
    rules++;
  }
  // 2) 关键词规则：只改 prefix，正则原样保留
  for (const r of patch.keywordRules) {
    if (r && r.prefix === oldName) { r.prefix = newName; rules++; }
  }
  // 3) 内置关键词基线（出厂已无，保留兼容）：旧名进 keywordRemove 压制，新名版本写进 patch
  for (const key of RULES_META.builtinKeywords) {
    const cut = key.lastIndexOf('\u0000');
    if (cut < 0 || key.slice(cut + 1) !== oldName) continue;
    const parts = key.split('\u0000');
    const src = parts[0], flags = parts[2] || 'i';
    try { new RegExp(src, flags); } catch (e) { continue; }
    // 保留原规则的用途词：从基线里查回 kw，别把「工具」那条的「技术」丢成空
    let baseKw = '';
    try {
      const b = baseline().keyword.find(x => x.re.source === src && x.prefix === oldName);
      if (b) baseKw = b.kw || '';
    } catch (e) { /* 基线不可用时留空 */ }
    if (!patch.keywordRules.some(r => r && r.re === src && (r.flags || 'i') === flags && r.prefix === newName)) {
      patch.keywordRules.push({ re: src, flags, prefix: newName, kw: baseKw });
    }
    if (patch.keywordRemove.indexOf(key) < 0) patch.keywordRemove.push(key);
    rules++;
  }
  // 4) 去重：改名/合并后两条不同来源的规则可能落成同一个 (正则, 标签)
  const seen = new Set();
  patch.keywordRules = patch.keywordRules.filter(r => {
    if (!r || !r.re || !r.prefix) return true;
    const k = r.re + '\u0000' + r.prefix;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return rules;
}

// 一次性收敛：旧版出厂带 40 个内置标签，v1.4 起只保留 工作/生活/技术/其他 + 兜底。
// 保留：四个新默认、两个兜底、仍被现有规则引用的标签；用户自建标签在 CUSTOM_PREFIX，本就不动。
// 用 storage 标记位只跑一次，重复运行无副作用。
const LEGACY_TRIM_FLAG = 'defaultsV140';

async function trimLegacyDefaultTags() {
  try {
    const s = await chrome.storage.local.get(LEGACY_TRIM_FLAG);
    if (s[LEGACY_TRIM_FLAG]) return;
    const keep = new Set(['工作', '生活', '工具', '其他', CONST.UNKNOWN_PREFIX, CONST.DUP_PREFIX]);
    const used = new Set();
    for (const k in DOMAIN_RULES) used.add(DOMAIN_RULES[k][0]);
    for (const r of KEYWORD_RULES) used.add(r.prefix);
    let removed = 0;
    for (const f of FOLDERS) {
      const next = [];
      for (const p of f.prefixes) {
        if (keep.has(p) || used.has(p)) next.push(p);
        else removed++;
      }
      f.prefixes = next;
    }
    // 旧版 40 个标签里没有「生活」「工具」这两个名字，收敛后要按新出厂补回来；
    // 找不到同名文件夹（用户改过名）时放进兜底文件夹，保证标签一定回到池子
    let added = 0;
    const hasTag = p => FOLDERS.some(f => f.prefixes.includes(p));
    for (const df of DEFAULT_FOLDERS) {
      for (const p of df.prefixes) {
        if (hasTag(p)) continue;
        const tf = FOLDERS.find(f => f.name === df.name) || FOLDERS.find(f => f.name === defaultFolderName());
        if (tf) { tf.prefixes.push(p); added++; }
      }
    }
    if (removed || added) {
      rebuildPrefixMap();
      await saveFolders();
    }
    await chrome.storage.local.set({ [LEGACY_TRIM_FLAG]: 1 });
  } catch (e) { console.warn('旧标签收敛失败', e); }
}

// 1.4.0 → 1.4.1：默认标签「技术」改名为「工具」。
// 已经跑过 1.4.0 收敛的用户，FOLDERS 里有「技术」；这里把它迁移成「工具」，
// 同时迁移引用它的规则，保证新出厂规则与标签池一致。只跑一次。
const TECH_RENAME_FLAG = 'defaultsV141';

async function normalizeTechTag() {
  try {
    const s = await chrome.storage.local.get(TECH_RENAME_FLAG);
    if (s[TECH_RENAME_FLAG]) return;
    const hasTech = FOLDERS.some(f => f.prefixes.includes('技术')) || ('技术' in CUSTOM_PREFIX);
    if (!hasTech) {
      await chrome.storage.local.set({ [TECH_RENAME_FLAG]: 1 });
      return;
    }
    const patch = await getPatch();
    migrateRulesInPatch(patch, '技术', '工具');
    // 「工具」放到原来「技术」所在的文件夹；没有就放兜底文件夹
    const homes = FOLDERS.filter(f => f.prefixes.includes('技术'));
    let placed = false;
    for (const f of homes) {
      if (!f.prefixes.includes('工具')) f.prefixes.push('工具');
      placed = true;
    }
    for (const f of FOLDERS) f.prefixes = f.prefixes.filter(p => p !== '技术');
    if (!placed) {
      const tf = FOLDERS.find(f => f.name === defaultFolderName()) || FOLDERS[0];
      if (tf && !tf.prefixes.includes('工具')) tf.prefixes.push('工具');
    }
    if ('技术' in CUSTOM_PREFIX) { delete CUSTOM_PREFIX['技术']; await saveCustoms(); }
    delete patch.prefixRemove['技术'];
    rebuildPrefixMap();
    await saveFolders();
    try {
      const rp = await chrome.storage.local.get('recentPrefix');
      const list = (rp.recentPrefix || []).map(p => p === '技术' ? '工具' : p);
      await chrome.storage.local.set({ recentPrefix: Array.from(new Set(list)).slice(0, 5) });
    } catch (e) { /* 无 recent 不影响主流程 */ }
    await savePatch(patch);
    await chrome.storage.local.set({ [TECH_RENAME_FLAG]: 1 });
  } catch (e) { console.warn('技术→工具迁移失败', e); }
}

// 启动：载入自定义前缀 / 文件夹配置 / 规则补丁 → 迁移旧文件夹名
// 书签树只读一次：迁移与文件夹缓存共用，冷启动少一趟全树遍历
let ready = (async () => {
  try {
    const s = await chrome.storage.local.get(['customPrefix', 'folders', 'rulesPatch']);
    Object.assign(CUSTOM_PREFIX, s.customPrefix || {});
    if (Array.isArray(s.folders) && s.folders.length) applyFolders(s.folders);
    else await saveFolders();          // 首次：把出厂四个文件夹落盘
    rebuildPrefixMap();
    // 已删掉的类别要在这里再摘一次：storage.folders 是删之前的快照，
    // 不重放就会被 rebuildPrefixMap 重新认成自带类别、又删不掉了
    if (s.rulesPatch) {
      if (applyPrefixRemove(s.rulesPatch.prefixRemove)) await saveFolders();
      applyRulesPatch(s.rulesPatch);
    }
    await trimLegacyDefaultTags();
    await normalizeTechTag();
    const tree = await chrome.bookmarks.getTree();
    folderCache = { at: Date.now(), map: mapFolderIdsFromTree(tree) };
    await migrateFolderNames(tree);
  } catch (e) { console.warn('初始化失败', e); }
})();

// 判定 + 去重 + 改名 + 移动（Ctrl+D 走这条）
async function applyTo(nodeId, url, title, c, node) {
  c = c || (await cfg());
  let r = await classify(title, url, c);

  if (c.dedupe) {
    const dup = await findDuplicate(url, nodeId);
    if (dup) {
      r = { prefix: CONST.DUP_PREFIX, name: r.name || cleanName(title), kw: CONST.DUP_KW, source: '重复检测' };
    }
  }

  const newTitle = titleOf(r);
  if (newTitle && newTitle !== title) {
    try { await chrome.bookmarks.update(nodeId, { title: newTitle }); } catch (e) { console.warn(e); }
  }

  const folderName = await moveToFolder(nodeId, r.prefix, null, node);
  return { title: newTitle, folder: folderName, source: r.source };
}

// ── 一键整理现有书签 ─────────────────────────────────────
// 对老书签跑与新收藏相同的判定（只走规则、不调 AI），改标题并统一挪进兜底文件夹。
// 三阶段：preview（只算不写）→ start（分批执行）→ stop（中断）。幂等：已格式化的跳过。
const ORGANIZE_BATCH = 25;   // 每批条数：批间让出主线程，避免几千条时卡住浏览器

let organizeJob = null;      // 运行中的任务：{ plans, done, changed, moved, failed, stopped }

// 收集全部 http(s) 书签节点（不含文件夹）
function collectBookmarks(nodes, out) {
  for (const n of nodes) {
    if (n.url) {
      if (/^https?:/i.test(n.url)) out.push(n);
    } else if (n.children) {
      collectBookmarks(n.children, out);
    }
  }
  return out;
}

async function organizeScan() {
  const tree = await chrome.bookmarks.getTree();
  const bar = tree[0].children.find(n => !n.url) || tree[0];
  const all = collectBookmarks(bar.children || [], []);
  const fallback = defaultFolderName();
  const ids = await folderIds();
  const fallbackId = fallback ? ids[fallback] : '';
  const plans = [];
  for (const n of all) {
    if (isFormatted(n.title)) continue;                       // 已格式化：不动
    const r = ruleClassify(n.title, n.url);
    if (!r) continue;                                         // 规则没命中：AI 不参与批量，保持原状
    plans.push({
      id: n.id, url: n.url, parentId: n.parentId,
      oldTitle: n.title,
      newTitle: titleOf(r),
      prefix: r.prefix,
      willMove: !!fallbackId && n.parentId !== fallbackId
    });
  }
  return plans;
}

// 逐条执行计划：改名（标题变化时）+ 挪位（父目录不同时）
async function organizeRun() {
  const job = organizeJob;
  const fallbackId = (await folderIds())[defaultFolderName()];
  for (let i = job.done; i < job.plans.length && !job.stopped; i++) {
    const p = job.plans[i];
    try {
      if (p.newTitle !== p.oldTitle) {
        await chrome.bookmarks.update(p.id, { title: p.newTitle });
        job.changed++;
      }
      if (fallbackId) {
        const [node] = await chrome.bookmarks.get(p.id);
        if (node && node.parentId !== fallbackId) {
          await chrome.bookmarks.move(p.id, { parentId: fallbackId, index: 0 });
          job.moved++;
        }
      }
      p.ok = true;
    } catch (e) {
      p.ok = false;
      p.err = String((e && e.message) || e);
      job.failed++;
    }
    job.done = i + 1;
    // 分批让出主线程：每 ORGANIZE_BATCH 条歇一拍，浏览器保持响应
    if (job.done % ORGANIZE_BATCH === 0) {
      await new Promise(r => setTimeout(r, 0));
    }
  }
  job.finished = true;
  return { done: job.done, total: job.plans.length, changed: job.changed, moved: job.moved, failed: job.failed, stopped: job.stopped };
}

// 手动保存（面板点「保存并整理」走这条）
async function applyFromPanel(msg) {
  const r = { prefix: msg.prefix, name: msg.name, kw: msg.kw, source: 'popup' };
  const newTitle = titleOf(r);
  const dup = await findDuplicate(msg.url, null);
  let id = dup ? dup.id : null;

  if (id) {
    try {
      await chrome.bookmarks.update(id, { title: newTitle });
    } catch (e) {
      return { ok: false, msg: '更新已有书签失败：' + ((e && e.message) || e) };
    }
  } else {
    try {
      const created = await chrome.bookmarks.create({ parentId: await barId(), title: newTitle, url: msg.url });
      id = created.id;
    } catch (e) {
      return { ok: false, msg: '创建书签失败：' + ((e && e.message) || e) };
    }
  }

  // 标签全局共用：新标签记入白名单（值沿用兜底文件夹名，只为兼容旧结构），
  // 落点默认由 moveToFolder 统一决定；用户在面板手动选了文件夹（msg.folder）则按指定落点
  if (msg.prefix && !PREFIX_FOLDER[msg.prefix] && !(msg.prefix in CUSTOM_PREFIX)) {
    CUSTOM_PREFIX[msg.prefix] = CONST.FALLBACK_FOLDER;
    await saveCustoms();
  }
  const folder = await moveToFolder(id, msg.prefix, msg.folder || null);
  return { ok: true, id, title: newTitle, folder, custom: !!CUSTOM_PREFIX[msg.prefix] };
}

chrome.bookmarks.onCreated.addListener(async (id, node) => {
  await ready;
  if (!node || !node.url) return;
  if (!/^https?:/i.test(node.url)) return;
  if (isFormatted(node.title || '')) return;
  const c = await cfg();
  if (!c.enabled) return;
  try { await applyTo(id, node.url, node.title, c, node); } catch (e) { console.warn('applyTo 失败', e); }
});

// 文件夹被增删改后刷新缓存
['onRemoved', 'onChanged'].forEach(ev => {
  try { chrome.bookmarks[ev].addListener(() => { folderCache.at = 0; }); } catch (e) {}
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    await ready;
    // 配置只在真正需要的消息里才读（十几类消息根本用不到，全量读一次得不偿失）
    const needCfg = ['preview', 'suggest', 'apply', 'aiTest'].includes(msg.type);
    const c = needCfg ? await cfg() : null;
    switch (msg.type) {
      case 'preview': {
        const r = await classify(msg.title, msg.url, c);
        sendResponse({ ok: true, prefix: r.prefix, name: r.name, kw: r.kw, source: r.source, detail: r.detail || '', title: titleOf(r) });
        return;
      }
      // 面板「AI 填入」：跳过规则，直接让 AI 推荐前缀/名称/关键词/文件夹
      case 'suggest': {
        const r2 = await aiCall(msg.title, msg.url, c, true, true);
        if (!r2.r) { sendResponse({ ok: false, err: r2.err }); return; }
        const s = r2.r;
        sendResponse({
          ok: true,
          prefix: s.prefix,
          name: s.name,
          kw: s.kw,
          source: s.source,
          title: titleOf(s)
        });
        return;
      }
      case 'apply':
        sendResponse(await applyFromPanel(msg));
        return;
      case 'customs':
        sendResponse({ ok: true, customs: CUSTOM_PREFIX, folders: FOLDERS });
        return;

      // ── 类别总览与增删改移（设置页「自己的类别」用）──────
      // 一次性给出全部类别：内置的 + 自己加的，带所属文件夹与是否在用
      case 'catList': {
        const used = {};
        for (const k in DOMAIN_RULES) used[DOMAIN_RULES[k][0]] = (used[DOMAIN_RULES[k][0]] || 0) + 1;
        for (const r of KEYWORD_RULES) used[r.prefix] = (used[r.prefix] || 0) + 1;
        const items = [];
        const seen = new Set();
        for (const f of FOLDERS) {
          for (const p of f.prefixes) {
            if (seen.has(p)) continue;
            seen.add(p);
            items.push({ name: p, folder: f.name, builtin: true, rules: used[p] || 0 });
          }
        }
        for (const p in CUSTOM_PREFIX) {
          if (seen.has(p)) continue;
          seen.add(p);
          items.push({ name: p, folder: CUSTOM_PREFIX[p], builtin: false, rules: used[p] || 0 });
        }
        sendResponse({ ok: true, items, folders: FOLDERS.map(f => f.name) });
        return;
      }
      // 新增标签（全局共用，不再指定文件夹）
      case 'catAdd': {
        const pfx = String(msg.name || '').trim();
        const taken = [];
        for (const f of FOLDERS) for (const p of f.prefixes) taken.push(p);
        for (const p in CUSTOM_PREFIX) taken.push(p);
        const v = validatePrefixName(pfx, taken);
        if (!v.ok) { sendResponse({ ok: false, msg: v.msg }); return; }

        // 曾删掉的自带标签：加回来 = 从删除表摘掉 + 恢复内置归属（只作合法标签白名单用）
        const patch = await getPatch();
        if (patch.prefixRemove[pfx]) {
          delete patch.prefixRemove[pfx];
          const home = DEFAULT_FOLDERS.find(f => f.prefixes.indexOf(pfx) >= 0);
          const tf = FOLDERS.find(f => f.name === (home && home.name));
          if (tf && !tf.prefixes.includes(pfx)) tf.prefixes.push(pfx);
          if (!tf) {
            // 原文件夹已改名或删除：作为自建标签恢复，保证它真的回到标签池
            CUSTOM_PREFIX[pfx] = CONST.FALLBACK_FOLDER;
            await saveCustoms();
          }
          rebuildPrefixMap();
          await saveFolders();
          await savePatch(patch);
          sendResponse({ ok: true, name: pfx, restored: true });
          return;
        }

        // 新标签的值沿用兜底文件夹名，只为兼容旧结构；落点与它无关
        CUSTOM_PREFIX[pfx] = CONST.FALLBACK_FOLDER;
        await saveCustoms();
        sendResponse({ ok: true, name: pfx });
        return;
      }
      // 标签改名：停用旧名 + 新建新名 + 迁移规则（不碰 BASELINE，重启由 patch 维持）
      // 语义：「恢复初始规则」会撤销改名，回到出厂标签——与按钮字面意思一致
      case 'catRename': {
        const old = String(msg.old || '').trim();
        const name = String(msg.name || '').trim();
        const isBuiltin = !!PREFIX_FOLDER[old];
        const isCustom = old in CUSTOM_PREFIX;
        if (!isBuiltin && !isCustom) { sendResponse({ ok: false, msg: '找不到标签「' + old + '」' }); return; }
        // 兜底标签被硬编码在 4 处默认值里，禁止改名
        if (old === CONST.UNKNOWN_PREFIX || old === CONST.DUP_PREFIX) {
          sendResponse({ ok: false, msg: '「' + old + '」是兜底标签，不能改名' }); return;
        }
        if (old === name) { sendResponse({ ok: true, name, renamed: false, rules: 0 }); return; }
        const taken = [];
        for (const f of FOLDERS) for (const p of f.prefixes) taken.push(p);
        for (const p in CUSTOM_PREFIX) taken.push(p);
        const v = validatePrefixName(name, taken);
        if (!v.ok) { sendResponse({ ok: false, msg: v.msg }); return; }

        const patch = await getPatch();
        // 规则迁移（域名 + 关键词 + 内置基线压制）由公共函数处理
        const rules = migrateRulesInPatch(patch, old, name);

        // 4) 内置标签的归属：FOLDERS 里 A→B，并压制默认归属（重启不复活）
        for (const f of FOLDERS) {
          f.prefixes = f.prefixes.map(p => p === old ? name : p);
        }
        if (patch.prefixRemove[old]) {
          delete patch.prefixRemove[old];
          patch.prefixRemove[name] = 1;
        } else if (patch.prefixRemove[name]) {
          delete patch.prefixRemove[name];   // 新名曾删过：清掉，避免被当成恢复标签
        }
        if (isBuiltin) patch.prefixRemove[old] = 1;   // 旧名是自带的：压住 DEFAULT_FOLDERS
        rebuildPrefixMap();
        await saveFolders();

        // 5) 自定义标签映射同步
        if (isCustom) {
          const val = CUSTOM_PREFIX[old];
          delete CUSTOM_PREFIX[old];
          CUSTOM_PREFIX[name] = val;
          await saveCustoms();
        }

        // 6) 最近使用记录同步
        try {
          const s = await chrome.storage.local.get('recentPrefix');
          const list = (s.recentPrefix || []).map(p => p === old ? name : p);
          await chrome.storage.local.set({ recentPrefix: Array.from(new Set(list)).slice(0, 5) });
        } catch (e) { /* 无 recent 不影响主流程 */ }

        await savePatch(patch);
        sendResponse({ ok: true, name, renamed: true, rules });
        return;
      }
      // 标签合并：把 from 的规则全部迁到已存在的 to，然后删掉 from（旧书签标题不动）
      case 'catMerge': {
        const from = String(msg.from || '').trim();
        const to = String(msg.to || '').trim();
        if (!from || !to) { sendResponse({ ok: false, msg: '缺少要合并的标签' }); return; }
        if (from === to) { sendResponse({ ok: false, msg: '不能合并到它自己' }); return; }
        const fromBuiltin = !!PREFIX_FOLDER[from];
        const fromCustom = from in CUSTOM_PREFIX;
        const toOk = !!PREFIX_FOLDER[to] || to in CUSTOM_PREFIX;
        if (!fromBuiltin && !fromCustom) { sendResponse({ ok: false, msg: '找不到标签「' + from + '」' }); return; }
        if (!toOk) { sendResponse({ ok: false, msg: '找不到目标标签「' + to + '」' }); return; }
        // 兜底标签两个方向都不许动：认不出的网页和重复链接必须有落点
        const isFallback = n => n === CONST.UNKNOWN_PREFIX || n === CONST.DUP_PREFIX;
        if (isFallback(from) || isFallback(to)) {
          sendResponse({ ok: false, msg: '「待整理」「待删」是兜底标签，不能参与合并' }); return;
        }

        const patch = await getPatch();
        const rules = migrateRulesInPatch(patch, from, to);

        // 摘掉旧标签（目标是已有的标签，不能像改名那样 map，否则 FOLDERS 里出现重复）
        for (const f of FOLDERS) f.prefixes = f.prefixes.filter(p => p !== from);
        delete patch.prefixRemove[from];
        if (fromBuiltin) patch.prefixRemove[from] = 1;   // 压住 DEFAULT_FOLDERS，重启不复活
        rebuildPrefixMap();
        await saveFolders();

        if (fromCustom) { delete CUSTOM_PREFIX[from]; await saveCustoms(); }

        try {
          const s = await chrome.storage.local.get('recentPrefix');
          const list = (s.recentPrefix || []).map(p => p === from ? to : p);
          await chrome.storage.local.set({ recentPrefix: Array.from(new Set(list)).slice(0, 5) });
        } catch (e) { /* 无 recent 不影响主流程 */ }

        await savePatch(patch);
        sendResponse({ ok: true, name: to, from, merged: true, rules });
        return;
      }
      // 删除类别（只从配置移除，不动已有书签）
      // 自带的也能删：记进 prefixRemove，从文件夹配置里摘掉，并停用引用它的规则
      case 'catDel': {
        const pfx = String(msg.name || '').trim();
        const isBuiltin = !!PREFIX_FOLDER[pfx];
        const isCustom = pfx in CUSTOM_PREFIX;
        if (!isBuiltin && !isCustom) { sendResponse({ ok: false, msg: '找不到这个标签' }); return; }

        // 兜底类别不能删：收藏时认不出的网页、重复链接都靠它们落位
        if (pfx === CONST.UNKNOWN_PREFIX || pfx === CONST.DUP_PREFIX) {
          sendResponse({ ok: false, msg: '「' + pfx + '」是兜底标签（认不出的网页、重复链接要用），不能删除' });
          return;
        }

        const patch = await getPatch();
        let stoppedRules = 0;

        if (isBuiltin) {
          // 1) 停用引用这个类别的规则，否则它还会被判定出来
          for (const k in DOMAIN_RULES) {
            if (DOMAIN_RULES[k][0] === pfx && patch.domainRemove.indexOf(k) < 0) {
              patch.domainRemove.push(k); stoppedRules++;
            }
          }
          for (const r of KEYWORD_RULES) {
            if (r.prefix !== pfx) continue;
            const key = r.re.source + '\u0000' + r.prefix;
            if (patch.keywordRemove.indexOf(key) < 0) { patch.keywordRemove.push(key); stoppedRules++; }
          }
          // 2) 记进删除表，重启后不再复活
          patch.prefixRemove[pfx] = 1;
          // 3) 从文件夹配置里摘掉（自带类别的归属存在这里）
          for (const f of FOLDERS) f.prefixes = f.prefixes.filter(p => p !== pfx);
          rebuildPrefixMap();
          await saveFolders();
        }

        if (isCustom) {
          delete CUSTOM_PREFIX[pfx];
          await saveCustoms();
        }

        await savePatch(patch);
        sendResponse({ ok: true, name: pfx, builtin: isBuiltin, rules: stoppedRules });
        return;
      }
      // 把类别移到另一个文件夹（内置的会改文件夹配置，自己加的改映射）
      case 'catMove': {
        const pfx = String(msg.name || '').trim();
        const folder = String(msg.folder || '').trim();
        if (!FOLDERS.some(f => f.name === folder)) { sendResponse({ ok: false, msg: '目标文件夹不存在' }); return; }
        const r = await rebindPrefix(pfx, folder);
        if (!r.ok) { sendResponse(r); return; }
        sendResponse({ ok: true, name: pfx, folder });
        return;
      }
      // 用途（关键词）清单：从历史与规则里汇总，供设置页查看和管理
      case 'kwList': {
        const used = {};
        for (const k in DOMAIN_RULES) {
          const kw = DOMAIN_RULES[k][2];
          if (kw) used[kw] = (used[kw] || 0) + 1;
        }
        for (const r of KEYWORD_RULES) if (r.kw) used[r.kw] = (used[r.kw] || 0) + 1;
        const recentKw = (await chrome.storage.local.get('recentKeyword')).recentKeyword || [];
        const items = Object.keys(used).map(k => ({ name: k, count: used[k], recent: recentKw.indexOf(k) >= 0 }))
          .sort((a, b) => b.count - a.count);
        sendResponse({ ok: true, items });
        return;
      }
      case 'customSet': {
        const pfx = String(msg.prefix || '').trim();
        const folder = String(msg.folder || '').trim();
        if (pfx && folder && !PREFIX_FOLDER[pfx]) {
          CUSTOM_PREFIX[pfx] = folder;
          await saveCustoms();
        }
        sendResponse({ ok: true, customs: CUSTOM_PREFIX });
        return;
      }
      case 'customDel':
        delete CUSTOM_PREFIX[String(msg.prefix || '').trim()];
        await saveCustoms();
        sendResponse({ ok: true, customs: CUSTOM_PREFIX });
        return;
      case 'folders':
        sendResponse({ ok: true, folders: FOLDERS, ids: await folderIds(true), customs: CUSTOM_PREFIX });
        return;

      // ── 一级文件夹管理 ──────────────────────────
      case 'folderEnsure':
        sendResponse(await ensureFolders());
        return;
      case 'folderAdd':
        sendResponse(await addFolder(msg.name));
        return;
      case 'folderRename':
        sendResponse(await renameFolder(msg.old, msg.name));
        return;
      case 'folderDel':
        sendResponse(await removeFolder(msg.name));
        return;
      case 'folderRebind':
        sendResponse(await rebindPrefix(msg.prefix, msg.folder));
        return;

      // ── 规则导入导出 ────────────────────────────
      case 'rulesExport':
        sendResponse({ ok: true, data: exportRules() });
        return;
      // 规则体检：只读扫描，返回无效/可疑规则清单
      case 'rulesDoctor': {
        const findings = await diagnoseRules();
        sendResponse({ ok: true, findings });
        return;
      }
      case 'rulesImport': {
        const patch = msg.patch || {};
        const s = await chrome.storage.local.get('rulesPatch');
        const old = s.rulesPatch || {};
        const merged = {
          domainRules: Object.assign({}, old.domainRules || {}, patch.domainRules || {}),
          keywordRules: (old.keywordRules || []).concat(patch.keywordRules || []),
          domainRemove: Array.from(new Set((old.domainRemove || []).concat(patch.domainRemove || []))),
          keywordRemove: Array.from(new Set((old.keywordRemove || []).concat(patch.keywordRemove || []))),
          // 无损往返：停用的标签标记也要合并保留，否则导入后重启会复活
          prefixRemove: Object.assign({}, old.prefixRemove || {}, patch.prefixRemove || {})
        };
        // 重新加回来的规则从删除表里摘掉
        merged.domainRemove = merged.domainRemove.filter(d => !merged.domainRules[d]);
        const keepKw = new Set(merged.keywordRules.map(r => (r && r.re) + '\u0000' + (r && r.prefix)));
        merged.keywordRemove = merged.keywordRemove.filter(k => !keepKw.has(k));
        const seen = new Set();
        merged.keywordRules = merged.keywordRules.filter(r => {
          const k = (r && r.re) + '\u0000' + (r && r.prefix);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
        await savePatch(merged);
        const n = applyRulesPatch(merged);
        sendResponse({
          ok: true,
          domain: n.domain,
          keyword: n.keyword,
          total: { domain: Object.keys(DOMAIN_RULES).length, keyword: KEYWORD_RULES.length }
        });
        return;
      }

      // ── 可视化规则编辑（设置页用）────────────────
      case 'rulesList': {
        sendResponse({
          ok: true,
          domain: Object.keys(DOMAIN_RULES).map(k => ({ key: k, prefix: DOMAIN_RULES[k][0], name: DOMAIN_RULES[k][1], kw: DOMAIN_RULES[k][2], builtin: RULES_META.builtinDomains.indexOf(k) >= 0 })),
          keyword: KEYWORD_RULES.map(r => {
            const key = r.re.source + '\u0000' + r.prefix;
            return { key, re: r.re.source, flags: r.re.flags, prefix: r.prefix, kw: r.kw || '', builtin: RULES_META.builtinKeywords.indexOf(key) >= 0 };
          }),
          custom: Object.assign({}, CUSTOM_PREFIX)
        });
        return;
      }
      case 'ruleDomainSet': {
        const k = String(msg.key || '').trim().toLowerCase();
        if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(k)) { sendResponse({ ok: false, msg: '网址格式不对，示例：example.com 或 sub.example.com' }); return; }
        if (!PREFIX_FOLDER[msg.prefix] && !CUSTOM_PREFIX[msg.prefix]) { sendResponse({ ok: false, msg: '标签「' + msg.prefix + '」不存在，请先在「标签池」里新建' }); return; }
        const name = String(msg.name || '').trim();
        if (!name) { sendResponse({ ok: false, msg: '名称不能为空' }); return; }
        const patch = await getPatch();
        // 改域名 = 删旧键 + 加新键。旧键若来自补丁须从 domainRules 里摘掉，
        // 否则重建时会被重新加回来；旧键若是内置的则记进 domainRemove 停用
        const old = String(msg.oldKey || '').trim().toLowerCase();
        if (old && old !== k) {
          delete patch.domainRules[old];
          if (RULES_META.builtinDomains.indexOf(old) >= 0 && patch.domainRemove.indexOf(old) < 0) patch.domainRemove.push(old);
        }
        patch.domainRemove = patch.domainRemove.filter(x => x !== k);
        patch.domainRules[k] = [msg.prefix, name.slice(0, CONST.NAME_MAX), String(msg.kw || '').trim().slice(0, CONST.KW_MAX) || CONST.KW_DEFAULT];
        await savePatch(patch);
        sendResponse({ ok: true });
        return;
      }
      case 'ruleDomainDel': {
        const k = String(msg.key || '').trim();
        const patch = await getPatch();
        delete patch.domainRules[k];
        if (RULES_META.builtinDomains.indexOf(k) >= 0 && patch.domainRemove.indexOf(k) < 0) patch.domainRemove.push(k);
        await savePatch(patch);
        sendResponse({ ok: true });
        return;
      }
      case 'ruleKeywordSet': {
        const re = String(msg.re || '').trim();
        if (!re) { sendResponse({ ok: false, msg: '匹配词不能为空' }); return; }
        try { new RegExp(re, msg.flags || 'i'); } catch (e) { sendResponse({ ok: false, msg: '匹配规则写法有误：' + e.message }); return; }
        if (!PREFIX_FOLDER[msg.prefix] && !CUSTOM_PREFIX[msg.prefix]) { sendResponse({ ok: false, msg: '标签「' + msg.prefix + '」不存在，请先在「标签池」里新建' }); return; }
        const patch = await getPatch();
        const oldKey = String(msg.oldKey || '');
        const item = { re, flags: msg.flags || 'i', prefix: msg.prefix, kw: String(msg.kw || '').trim().slice(0, CONST.KW_MAX) };
        // 从「已删除」里恢复同名规则时先摘掉删除标记
        const newKey = re + '\u0000' + item.prefix;
        patch.keywordRemove = patch.keywordRemove.filter(x => x !== newKey);
        if (oldKey && oldKey !== newKey) {
          patch.keywordRules = patch.keywordRules.filter(r => (r.re + '\u0000' + r.prefix) !== oldKey);
          if (RULES_META.builtinKeywords.indexOf(oldKey) >= 0) patch.keywordRemove.push(oldKey);
        }
        patch.keywordRules = patch.keywordRules.filter(r => (r.re + '\u0000' + r.prefix) !== newKey);
        patch.keywordRules.push(item);
        await savePatch(patch);
        sendResponse({ ok: true });
        return;
      }
      case 'ruleKeywordDel': {
        const key = String(msg.key || '');
        const patch = await getPatch();
        patch.keywordRules = patch.keywordRules.filter(r => (r.re + '\u0000' + r.prefix) !== key);
        if (RULES_META.builtinKeywords.indexOf(key) >= 0 && patch.keywordRemove.indexOf(key) < 0) patch.keywordRemove.push(key);
        await savePatch(patch);
        sendResponse({ ok: true });
        return;
      }
      case 'rulesRestore': {
        // 清空所有自定义增删，回到出厂规则（内存也立刻还原）
        await chrome.storage.local.remove('rulesPatch');
        applyRulesPatch(null);
        // 删掉的类别也要回来：把出厂归属重新并回文件夹配置。
        // 改名也是通过改 FOLDERS[].prefixes 实现的，恢复出厂要把这些改名痕迹一起清掉，
        // 否则「开发→编程」后恢复出厂会出现新旧两个标签并存。
        let restored = 0;
        for (const f of FOLDERS) f.prefixes = [];
        for (const f of DEFAULT_FOLDERS) {
          const tf = FOLDERS.find(x => x.name === f.name);
          if (!tf) continue;
          for (const p of f.prefixes) {
            if (!tf.prefixes.includes(p)) { tf.prefixes.push(p); restored++; }
          }
        }
        // 用户自建标签（CUSTOM_PREFIX）不受恢复出厂影响，但改名产生的旧 key 可能是内置标签的新名，
        // 这里只清 FOLDERS 里的痕迹，CUSTOM_PREFIX 保持原样（本来就是用户资产）
        rebuildPrefixMap();
        await saveFolders();
        sendResponse({
          ok: true,
          msg: '已恢复出厂设置：当前 ' + Object.keys(DOMAIN_RULES).length + ' 条网址规则 / ' +
               KEYWORD_RULES.length + ' 条关键词规则（出厂 4 标签 + 4 示例规则）' +
               (restored ? '，恢复 ' + restored + ' 个默认标签' : '') + '；已有书签和自建标签未动'
        });
        return;
      }

      // ── 一键整理现有书签（批量：预览 → 确认执行 → 可中断）──
      case 'organizePreview': {
        const plans = await organizeScan();
        sendResponse({
          ok: true,
          total: plans.length,
          willRename: plans.filter(p => p.newTitle !== p.oldTitle).length,
          willMove: plans.filter(p => p.willMove).length,
          // 明细只回前 50 条，几千条时页面不必全量加载
          sample: plans.slice(0, 50).map(p => ({
            id: p.id, url: p.url, oldTitle: p.oldTitle, newTitle: p.newTitle, willMove: p.willMove
          }))
        });
        return;
      }
      case 'organizeStart': {
        if (organizeJob && !organizeJob.finished) {
          sendResponse({ ok: false, msg: '已有整理任务在进行中' });
          return;
        }
        const plans = await organizeScan();   // 重新扫描：以当前书签树为准，预览后可能有变化
        if (!plans.length) { sendResponse({ ok: true, empty: true, total: 0 }); return; }
        organizeJob = { plans, done: 0, changed: 0, moved: 0, failed: 0, stopped: false, finished: false };
        // 不 await：后台自己跑完，页面关掉也不中断；进度走 organizeStatus 查
        organizeRun().catch(e => { console.warn('整理任务异常', e); organizeJob.finished = true; });
        sendResponse({ ok: true, total: plans.length });
        return;
      }
      case 'organizeStatus':
        sendResponse(organizeJob
          ? { ok: true, running: !organizeJob.finished, done: organizeJob.done, total: organizeJob.plans.length,
              changed: organizeJob.changed, moved: organizeJob.moved, failed: organizeJob.failed }
          : { ok: true, running: false, none: true });
        return;
      case 'organizeStop':
        if (organizeJob && !organizeJob.finished) organizeJob.stopped = true;
        sendResponse({ ok: true });
        return;

      // ── 一键查验重复书签（只读不改）──
      // 按 URL 归组：忽略末尾斜杠与 #hash，同址多条即算重复
      case 'dupScan': {
        const tree = await chrome.bookmarks.getTree();
        const groups = {};
        let total = 0;
        const walk = (nodes) => {
          for (const n of nodes) {
            if (!n.url) { if (n.children) walk(n.children); continue; }
            if (!/^https?:/i.test(n.url)) continue;
            total++;
            const key = n.url.replace(/#.*$/, '').replace(/\/+$/, '');
            (groups[key] = groups[key] || []).push({ id: n.id, title: n.title, url: n.url });
          }
        };
        walk(tree);
        const dups = Object.entries(groups)
          .filter(([, arr]) => arr.length > 1)
          .map(([key, arr]) => ({ key, items: arr }))
          .sort((a, b) => b.items.length - a.items.length);
        sendResponse({
          ok: true,
          total,
          dupCount: dups.reduce((s, g) => s + g.items.length, 0),
          groups: dups.slice(0, 50),
          groupTotal: dups.length
        });
        return;
      }

      // 删除指定书签（查验重复结果里的删除操作，逐条校验存在性）
      case 'dupRemove': {
        const ids = Array.isArray(msg.ids) ? msg.ids : [];
        if (!ids.length) { sendResponse({ ok: false, msg: '没有指定要删除的书签' }); return; }
        let removed = 0;
        const failed = [];
        for (const id of ids) {
          try {
            const [n] = await chrome.bookmarks.get(id);
            if (!n || !n.url) throw new Error('不是书签');
            await chrome.bookmarks.remove(id);
            removed++;
          } catch (e) {
            failed.push(id + '：' + ((e && e.message) || e));
          }
        }
        sendResponse({ ok: true, removed, failed });
        return;
      }

      // ── AI 连通性测试 ───────────────────────────
      case 'aiTest': {
        const c2 = Object.assign({}, c);
        if (msg.overrides) Object.assign(c2, msg.overrides);
        c2.useai = true;
        const r = await aiCall(msg.title || '某短剧网 - 免费在线观看最新短剧',
          msg.url || 'https://example-duanju.com/play/123', c2, true);
        sendResponse({
          ok: !!r.r,
          err: r.err,
          result: r.r ? { prefix: r.r.prefix, name: r.r.name, kw: r.r.kw, title: titleOf(r.r) } : null
        });
        return;
      }

      default:
        sendResponse({ ok: false });
    }
  })();
  return true;
});
