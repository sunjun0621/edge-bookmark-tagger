// classify.js —— 判定链（AI → 规则 → 兜底）+ 规则导入导出
// 出厂不含预设规则，分类优先交给 AI；AI 失败时才查用户自建规则，最后兜底。
// 依赖 rules.js；cfg() 由 router.js 提供（调用时已加载）

function kwFallback(prefix, matched) {
  const m = (matched || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
  if (m && m.length <= 6 && m !== prefix) return m;
  return CONST.KW_DEFAULT;
}

function ruleClassify(title, url) {
  const hit = domainHit(url);
  if (hit) {
    // detail：命中的具体规则（域名逐级回退时命中的是哪个键），供试算展示
    const keys = hostOf(url).split('.');
    let hitKey = '';
    for (let i = 0; i < keys.length - 1; i++) {
      const k = keys.slice(i).join('.');
      if (DOMAIN_RULES[k]) { hitKey = k; break; }
    }
    return { prefix: hit[0], name: hit[1], kw: hit[2], source: '网址规则', detail: hitKey };
  }
  const text = (title || '') + ' ' + (url || '');
  for (let i = 0; i < KEYWORD_RULES.length; i++) {
    const r = KEYWORD_RULES[i];
    const m = text.match(r.re);
    if (m) return { prefix: r.prefix, name: cleanName(title), kw: r.kw || kwFallback(r.prefix, m[0]), source: '关键词规则', detail: '#' + (i + 1) + ' /' + r.re.source + '/' + r.re.flags + ' 命中「' + m[0] + '」' };
  }
  return null;
}

// 调一次 AI。返回 { r, err }：r 为解析后的结果（可能 null），err 为失败原因
// awaitPerm=true 时先确保已获得该接口的跨域权限（MV3 没有权限会被 CORS 直接拦掉）
// force=true 时不看规则、直接让 AI 推荐（面板「AI 填入」用），并把文件夹建议带回来
async function aiCall(title, url, c, awaitPerm, force) {
  if (!c.useai || !c.apikey) return { r: null, err: '未启用或没填 Key' };
  const base = String(c.aibase || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) return { r: null, err: '接口地址要以 http:// 或 https:// 开头' };

  const prefixes = Object.keys(PREFIX_FOLDER).join('、');
  // 标签全局共用：文件夹只作存放位置，AI 不再推荐 folder，只从标签池里选
  const body = {
    model: c.aimodel,
    temperature: force ? 0.4 : 0.2,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: '你是浏览器书签归档器。只输出 JSON，无其他文字。' },
      {
        role: 'user',
        content: `网页标题：${title}\n网址：${url}\n\n从下列标签中选一个：${prefixes}\n输出 JSON：{"prefix":"...","name":"站点名，≤14字，不含丨｜和【】","kw":"用途关键词，≤8字，不含空格"}`
      }
    ]
  };

  // 没有该 origin 的宿主权限时，fetch 会被 CORS 拦成 TypeError: Failed to fetch，
  // 这里先补申请，用户点一下授权就能用
  if (awaitPerm) {
    try {
      const origin = new URL(base).origin + '/*';
      const has = await chrome.permissions.contains({ origins: [origin] });
      if (!has) await chrome.permissions.request({ origins: [origin] });
    } catch (e) { /* permissions API 不可用时直接尝试请求 */ }
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CONST.AI_TIMEOUT);
  let resp;
  try {
    resp = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.apikey },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
  } catch (e) {
    const aborted = e && e.name === 'AbortError';
    return { r: null, err: aborted ? '超时（' + CONST.AI_TIMEOUT + 'ms）' : '请求失败：' + ((e && e.message) || e) + '（多半是接口没给跨域授权，点「重新授权」）' };
  } finally {
    clearTimeout(timer);
  }
  if (!resp.ok) return { r: null, err: '接口返回 HTTP ' + resp.status };

  let j;
  try { j = await resp.json(); } catch (e) { return { r: null, err: '返回的不是 JSON' }; }
  let txt = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
  const m = txt.match(/\{[\s\S]*\}/);
  if (!m) return { r: null, err: '模型没按格式返回 JSON' };
  let o;
  try { o = JSON.parse(m[0]); } catch (e) { return { r: null, err: '返回的 JSON 解析失败' }; }
  if (!o.prefix) return { r: null, err: '模型没给出 prefix' };
  if (!PREFIX_FOLDER[o.prefix] && !CUSTOM_PREFIX[o.prefix]) return { r: null, err: 'AI 给的标签「' + o.prefix + '」不存在' };

  const name = String(o.name || '').replace(/[【】丨｜]/g, '').slice(0, CONST.NAME_MAX) || cleanName(title);
  const kw = String(o.kw || '').replace(/[【】丨｜\s]/g, '').slice(0, CONST.KW_MAX) || CONST.KW_DEFAULT;
  const out = { prefix: o.prefix, name, kw, source: force ? 'AI 推荐' : 'AI 判断' };
  return { r: out, err: '' };
}

// 兼容旧调用保留；classify() 已不再经它——它吞掉 err，AI 优先下需要在失败时降级到规则
async function aiClassify(title, url, c, awaitPerm) {
  const { r } = await aiCall(title, url, c, awaitPerm);
  return r;
}

async function classify(title, url, c) {
  c = c || (await cfg());
  // AI 优先：awaitPerm=false 不弹权限框；只调一次，失败降级到本地规则，不会重复请求
  try {
    const { r } = await aiCall(title, url, c, false);
    if (r) return r;
  } catch (e) {
    console.warn('AI 失败，降级到规则：', e);
  }
  const r = ruleClassify(title, url);
  if (r) return r;
  if (c.unknown === 'keep') return { prefix: '', name: cleanName(title), kw: '', source: '未归类（保持原状）' };
  return { prefix: CONST.UNKNOWN_PREFIX, name: cleanName(title), kw: CONST.UNKNOWN_KW, source: '没认出来' };
}

function titleOf(r) {
  return buildTitle(r.prefix, r.name, r.kw);
}

// ── 规则导入导出（正则序列化为 source + flags）──────────────

function exportRules() {
  let ver = '';
  try { ver = chrome.runtime.getManifest().version; } catch (e) {}
  return {
    app: 'edge-bookmark-tagger',
    version: ver,
    exportedAt: new Date().toISOString(),
    folders: FOLDERS.map(f => ({ name: f.name, prefixes: f.prefixes.slice() })),
    customPrefix: Object.assign({}, CUSTOM_PREFIX),
    domainRules: Object.assign({}, DOMAIN_RULES),
    keywordRules: KEYWORD_RULES.map(r => ({ re: r.re.source, flags: r.re.flags, prefix: r.prefix, kw: r.kw || '' })),
    domainRemove: RULES_META.domainRemove.slice(),
    keywordRemove: RULES_META.keywordRemove.slice(),
    // 无损往返：停用的标签也要跟着走，否则导入后重启会复活
    prefixRemove: Object.assign({}, RULES_META.prefixRemove || {})
  };
}

// ── 规则体检：找出永远不会生效、或容易误伤的规则 ────────────
// 只读，不改任何数据。返回 [{ level:'error'|'warn', where, key, msg }]。
// error = 确定无效；warn = 可能不按预期工作，建议人工看一眼。
async function diagnoseRules() {
  const out = [];
  const taken = p => !!(PREFIX_FOLDER[p] || CUSTOM_PREFIX[p]);

  // 1) 网址规则
  for (const k in DOMAIN_RULES) {
    const v = DOMAIN_RULES[k];
    if (/^www\./i.test(k)) {
      out.push({ level: 'error', where: '网址规则', key: k,
        msg: '以 www. 开头的域名永远匹配不到（匹配前会先去掉 www.），删掉后改成不带 www. 的域名。' });
    }
    if (!taken(v[0])) {
      out.push({ level: 'error', where: '网址规则', key: k,
        msg: '标签「' + v[0] + '」已不存在，这条规则不会生效。' });
    }
    if (BROAD_SITES.indexOf(String(k).toLowerCase()) >= 0) {
      out.push({ level: 'warn', where: '网址规则', key: k,
        msg: '这是多内容平台，整站规则会把该站所有页面都改成同一个名字；建议改用标题关键词规则。' });
    }
  }

  // 2) 导入进来但正则写错的关键词规则：applyRulesPatch 会静默跳过，这里找出来告诉用户
  try {
    const s = await chrome.storage.local.get('rulesPatch');
    for (const r of ((s.rulesPatch && s.rulesPatch.keywordRules) || [])) {
      if (!r || !r.re) continue;
      try { new RegExp(r.re, r.flags || 'i'); } catch (e) {
        out.push({ level: 'error', where: '关键词规则', key: '/' + r.re + '/',
          msg: '正则写错了（' + e.message + '），导入时被跳过，从未生效。' });
      }
    }
  } catch (e) { /* storage 读不到不影响其余检查 */ }

  // 3) 已生效的关键词规则：孤儿标签 / 过宽正则 / 被前序规则遮挡
  const literal = s => !/[\\^$.*+?()[\]{}|]/.test(s);
  for (let i = 0; i < KEYWORD_RULES.length; i++) {
    const r = KEYWORD_RULES[i];
    const src = r.re.source;
    const label = '#' + (i + 1) + ' /' + src + '/';
    if (!taken(r.prefix)) {
      out.push({ level: 'error', where: '关键词规则', key: label,
        msg: '标签「' + r.prefix + '」已不存在，这条规则不会生效。' });
    }
    const t = src.trim();
    if (!t || t === '.*' || t === '^.*$') {
      out.push({ level: 'warn', where: '关键词规则', key: label,
        msg: '匹配范围过宽，会抢在所有后面的规则之前命中所有页面，建议写具体些。' });
    }
    // 纯字面量规则：若它本身就能被前面的规则命中，任何包含它的标题都会先被前面那条吃掉
    if (literal(src)) {
      for (let j = 0; j < i; j++) {
        const prev = KEYWORD_RULES[j];
        let hit = false;
        try { hit = prev.re.test(src); } catch (e) {}
        if (hit) {
          out.push({ level: 'warn', where: '关键词规则', key: label,
            msg: '匹配词「' + src + '」会先被 #' + (j + 1) + ' /' + prev.re.source + '/ 命中，这条规则可能永远轮不到。' });
          break;
        }
      }
    }
  }
  return out;
}

// ── 规则补丁（可视化编辑 / 导入导出共用）────────────────────────
// 补丁是「相对内置规则的一整套变更」：增改放 domainRules / keywordRules，
// 停用的内置项放 domainRemove / keywordRemove。每次应用都从内置快照重建，
// 这样删掉的能删干净、恢复出厂也是一句话——不要改成原地叠加，会留下残影。

// 内置基线（首次调用时快照，之后重建都以它为准）
let BASELINE = null;
function baseline() {
  if (!BASELINE) {
    BASELINE = {
      domain: Object.assign({}, DOMAIN_RULES),
      keyword: KEYWORD_RULES.map(r => ({ re: r.re, prefix: r.prefix, kw: r.kw || '' })),
      builtinDomains: RULES_META.builtinDomains.slice(),
      builtinKeywords: RULES_META.builtinKeywords.slice()
    };
  }
  return BASELINE;
}

// 把补丁整体应用：先把内存规则还原成内置基线，再按补丁增删
function applyRulesPatch(patch) {
  const base = baseline();
  const p = patch || {};
  const domainRemove = p.domainRemove || [];
  const keywordRemove = p.keywordRemove || [];
  const domainAdd = p.domainRules || {};
  const keywordAdd = Array.isArray(p.keywordRules) ? p.keywordRules : [];

  // 1) 域名：还原基线 → 摘掉停用项 → 覆盖增改
  for (const k in DOMAIN_RULES) delete DOMAIN_RULES[k];
  for (const k in base.domain) DOMAIN_RULES[k] = base.domain[k];
  for (const k of domainRemove) delete DOMAIN_RULES[k];
  let dc = 0;
  for (const k in domainAdd) {
    const v = domainAdd[k];
    if (!Array.isArray(v) || v.length < 3) continue;
    DOMAIN_RULES[k] = v;
    if (!(k in base.domain)) dc++;   // 只统计真正新增的，改内置的不算
  }

  // 2) 关键词：还原基线（顺序敏感，必须整体重排）→ 摘掉停用项 → 追加新增
  const gone = new Set(keywordRemove);
  const kept = base.keyword.filter(r => !gone.has(r.re.source + '\u0000' + r.prefix));
  let kc = 0;  const baseKw = new Set(base.keyword.map(r => r.re.source + '\u0000' + r.prefix));
  for (const r of keywordAdd) {
    if (!r || !r.re || !r.prefix) continue;
    let re;
    try { re = new RegExp(r.re, r.flags || 'i'); } catch (e) { continue; }
    if (kept.some(x => x.re.source === re.source && x.prefix === r.prefix)) continue;
    kept.push({ re, prefix: r.prefix, kw: r.kw || '' });
    if (!baseKw.has(re.source + '\u0000' + r.prefix)) kc++;
  }
  KEYWORD_RULES.length = 0;
  for (const r of kept) KEYWORD_RULES.push(r);

  RULES_META.domainRemove = domainRemove.slice();
  RULES_META.keywordRemove = keywordRemove.slice();
  // 停用标签的标记也要同步进内存，否则重启后第一次导出会丢掉 prefixRemove
  RULES_META.prefixRemove = Object.assign({}, p.prefixRemove || {});
  return { domain: dc, keyword: kc };
}
