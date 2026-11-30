// VanJS（vendor/van.min.js，官方 ESM 原样）：只把「状态 → DOM」的同步改成状态驱动
import van from './vendor/van.min.js';

const $ = id => document.getElementById(id);
// null = 后台数据还没回来（保持列表空白，与改造前一致）
const FOLDER_LIST = van.state(null);

function el(tag, cls, txt) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (txt != null) e.textContent = txt;
  return e;
}

function showOut(id, text) {
  const box = $(id);
  box.textContent = text;
  box.style.display = 'block';
}

// 「已保存」提示：亮 / 灭是一个状态，1500ms 后自动熄灭
const savedS = van.state(false);
van.derive(() => $('saved').classList.toggle('on', savedS.val));

function flashSaved() {
  savedS.val = true;
  setTimeout(() => { savedS.val = false; }, 1500);
}

// 与后台 router.js 的 CFG_KEYS 同集合：这里只读表单真正用到的键，
// 不把几十 KB 的规则补丁一起拖出来（两个上下文不共享变量）
const CFG_KEYS = ['enabled', 'dedupe', 'useai', 'aibase', 'aimodel', 'apikey', 'unknown'];

async function load() {
  $('ver').textContent = chrome.runtime.getManifest().version;   // 版本号跟 manifest 走，不再写死
  const c = await chrome.storage.local.get(CFG_KEYS);
  $('enabled').checked = c.enabled !== false;
  $('dedupe').checked = c.dedupe !== false;
  $('useai').checked = c.useai !== false;
  $('aibase').value = c.aibase || 'https://api.deepseek.com/v1';
  $('aimodel').value = c.aimodel || 'deepseek-chat';
  $('apikey').value = c.apikey || '';
  $('unknown').value = c.unknown || CONST.UNKNOWN_PREFIX;
}

$('save').addEventListener('click', async () => {
  await chrome.storage.local.set({
    enabled: $('enabled').checked,
    dedupe: $('dedupe').checked,
    useai: $('useai').checked,
    aibase: $('aibase').value.trim(),
    aimodel: $('aimodel').value.trim(),
    apikey: $('apikey').value.trim(),
    unknown: $('unknown').value
  });
  flashSaved();
});

// ── 规则自测 ──────────────────────────────
$('test').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'preview', url: $('tUrl').value.trim(), title: $('tTitle').value.trim() });
  const lines = [r.title, '判断依据：' + r.source];
  if (r.detail) lines.push('命中规则：' + r.detail);
  lines.push('标签：' + (r.prefix || '（无）'));
  showOut('testOut', lines.join('\n'));
});

// ── 维护：查看文件夹 ID ────────────────────
$('reload').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'folders' });
  const lines = Object.entries(r.ids).map(([k, v]) => `${k}  →  ${v}`);
  const miss = ((r && r.folders) || []).map(f => f.name).filter(n => !r.ids[n]);
  if (miss.length) lines.push('配置里有但书签栏找不到：' + miss.join('、'));
  showOut('folderOut', lines.join('\n') || '未找到任何一级文件夹，请先导入整理后的书签文件。');
});

// ── 书签整理 & 重复查验：三步流程（预览 → 执行 → 清重复）──
// 交互约定：破坏性操作（批量删除）一律二次确认；每步结束给出明确的下一步提示
let orgTimer = 0;

function orgProgress(done, total, changed, moved, failed) {
  return `进度：${done} / ${total}（改名 ${changed}，挪位 ${moved}${failed ? '，失败 ' + failed : ''}）`;
}

// 设置按钮的启用状态：预览没通过不给执行，执行中不给再执行
function setOrgState(state) {
  $('orgStart').disabled = state !== 'ready';
  $('orgPreview').disabled = state === 'running';
  $('orgStop').style.display = state === 'running' ? '' : 'none';
}

$('orgPreview').addEventListener('click', async () => {
  const btn = $('orgPreview');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '扫描中…';
  setOrgState('scanning');
  try {
    const r = await chrome.runtime.sendMessage({ type: 'organizePreview' });
    if (!r || !r.ok) throw new Error((r && r.msg) || '扫描失败');
    const lines = [`第 ① 步 预览：共扫描到 ${r.total} 条可整理的书签（改名 ${r.willRename}、挪位 ${r.willMove}）。`];
    if (!r.total) {
      lines.push('没有需要整理的：都已格式化，或规则没命中（批量整理不用 AI）。');
      lines.push('下一步：可点「③ 查验重复书签」检查重复网址。');
      setOrgState('empty');
    } else {
      lines.push('示例（最多 50 条）：');
      for (const s of r.sample) {
        lines.push(`· ${s.oldTitle}  →  ${s.newTitle}${s.willMove ? '（挪位）' : ''}`);
      }
      if (r.total > r.sample.length) lines.push(`… 其余 ${r.total - r.sample.length} 条类似。`);
      lines.push('下一步：确认无误点「② 开始整理」；不放心可再点一次预览。');
      setOrgState('ready');
    }
    showOut('orgOut', lines.join('\n'));
  } catch (e) {
    setOrgState('idle');
    showOut('orgOut', '扫描失败：' + ((e && e.message) || e));
  }
  btn.disabled = false;
  btn.textContent = old;
});

$('orgStart').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'organizeStart' });
  if (!r || !r.ok) { showOut('orgOut', (r && r.msg) || '启动失败'); return; }
  if (r.empty) { showOut('orgOut', '没有需要整理的书签'); setOrgState('empty'); return; }
  setOrgState('running');
  showOut('orgOut', orgProgress(0, r.total, 0, 0, 0) + '\n第 ② 步 整理中…任务在后台运行，关掉本页也不会中断。');
  // 轮询进度，跑完自动恢复按钮
  clearInterval(orgTimer);
  orgTimer = setInterval(async () => {
    const s = await chrome.runtime.sendMessage({ type: 'organizeStatus' });
    if (!s || !s.ok || s.none) { clearInterval(orgTimer); return; }
    showOut('orgOut', orgProgress(s.done, s.total, s.changed, s.moved, s.failed) +
      (s.running ? '' : '\n第 ② 步 完成。没命中的书签保持原状。\n下一步：点「③ 查验重复书签」清理重复网址。'));
    if (!s.running) {
      clearInterval(orgTimer);
      setOrgState('idle');
      $('orgPreview').click();   // 跑完自动刷新预览，方便核对剩余
    }
  }, 500);
});

$('orgStop').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'organizeStop' });
  showOut('orgOut', '已请求停止，当前批次跑完即停。');
});

// ── 重复书签查验：只读扫描 + 按需清理 ──
function dupRow(it) {
  // 每行：标题 + 删除按钮；用 DOM 构建避免把标题当 HTML 注入
  const row = document.createElement('div');
  row.className = 'rowline';
  const span = document.createElement('span');
  span.className = 'grow';
  span.textContent = (it.title || '（无标题）') + '  ' + it.url;
  row.appendChild(span);
  const del = document.createElement('button');
  del.className = 'mini warn';
  del.textContent = '删除这条';
  del.addEventListener('click', () => removeDups([it.id], del));
  row.appendChild(del);
  return row;
}

// 二次确认：第一次点只上膛（按钮变红并倒计时），再点才真删。
// 「上膛」放进 state，按钮的红字样式与文字由 hydrate 跟随；按钮随下次扫描重建，断开即回收
function armDelete(btn, label, ids) {
  if (!btn._arm) {
    btn._arm = van.state(false);
    van.hydrate(btn, dom => {
      dom.classList.toggle('armed', btn._arm.val);
      dom.textContent = btn._arm.val ? '再点一次确认删除' : label;
      return dom;
    });
  }
  if (btn._arm.val) {
    clearTimeout(btn._armTimer);
    btn._arm.val = false;
    removeDups(ids, btn);
    return;
  }
  btn._arm.val = true;
  clearTimeout(btn._armTimer);
  btn._armTimer = setTimeout(() => { btn._arm.val = false; }, 6000);
}

async function removeDups(ids, btn) {
  if (btn) btn.disabled = true;
  const r = await chrome.runtime.sendMessage({ type: 'dupRemove', ids });
  if (btn) btn.disabled = false;
  if (!r || !r.ok) { showOut('dupOut', (r && r.msg) || '删除失败'); return; }
  dupNote = r.failed && r.failed.length ? `已删除 ${r.removed} 条，${r.failed.length} 条没删掉：${r.failed.join('；')}` : `已删除 ${r.removed} 条`;
  $('dupScan').click();   // 删完重新扫描，结果即最新
}

let dupNote = '';

$('dupScan').addEventListener('click', async () => {
  const btn = $('dupScan');
  const old = btn.textContent;
  const note = dupNote;
  dupNote = '';
  btn.disabled = true;
  btn.textContent = '扫描中…';
  try {
    const r = await chrome.runtime.sendMessage({ type: 'dupScan' });
    if (!r || !r.ok) throw new Error((r && r.msg) || '扫描失败');
    const out = $('dupOut');
    out.textContent = '';
    out.style.display = '';
    const head = document.createElement('div');
    head.textContent = r.groupTotal
      ? `第 ③ 步 重复查验：共 ${r.total} 条书签，发现 ${r.groupTotal} 组重复（涉及 ${r.dupCount} 条）。${note}`
      : `第 ③ 步 重复查验：共 ${r.total} 条书签，没有发现重复的网址。${note}`;
    out.appendChild(head);
    const shown = r.groups || [];
    // 统一操作：每组都保留第 1 条，一次删完全部重复
    if (r.groupTotal) {
      const rest = shown.reduce((n, g) => n + g.items.length - 1, 0);
      const all = document.createElement('button');
      all.className = 'mini warn';
      const allLabel = `保留每组第 1 条，删除全部重复（共 ${rest} 条）`;
      all.textContent = allLabel;
      all.addEventListener('click', () => armDelete(all, allLabel,
        shown.flatMap(g => g.items.slice(1).map(x => x.id))));
      out.appendChild(all);
    }
    for (const g of shown) {
      const box = document.createElement('div');
      box.className = 'grp';
      const gt = document.createElement('div');
      gt.textContent = `· ${g.items.length} 条同址：${g.key}　`;
      const delRest = document.createElement('button');
      delRest.className = 'mini warn';
      const gLabel = `保留第 1 条，删其余 ${g.items.length - 1} 条`;
      delRest.textContent = gLabel;
      delRest.addEventListener('click', () => armDelete(delRest, gLabel, g.items.slice(1).map(x => x.id)));
      gt.appendChild(delRest);
      box.appendChild(gt);
      for (const it of g.items) box.appendChild(dupRow(it));
      out.appendChild(box);
    }
    if (r.groupTotal > shown.length) {
      const more = document.createElement('div');
      more.textContent = `… 其余 ${r.groupTotal - shown.length} 组类似（本页只列出前 50 组，处理完再扫一次）。`;
      out.appendChild(more);
    }
  } catch (e) {
    showOut('dupOut', '扫描失败：' + ((e && e.message) || e));
  }
  btn.disabled = false;
  btn.textContent = old;
});

// ── 规则导入导出 ───────────────────────────
$('expBtn').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'rulesExport' });
  if (!r || !r.ok) { showOut('impOut', '导出失败，请重新加载扩展后再试'); return; }
  const d = r.data;
  const blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'bookmark-rules-' + new Date().toISOString().slice(0, 10) + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showOut('impOut', '已导出：按网址 ' + Object.keys(d.domainRules).length + ' 条，关键词 ' + d.keywordRules.length +
    ' 条，文件夹 ' + d.folders.length + ' 个。');
});

$('impBtn').addEventListener('click', () => $('impFile').click());

$('impFile').addEventListener('change', async () => {
  const f = $('impFile').files && $('impFile').files[0];
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!data || (!data.domainRules && !data.keywordRules)) throw new Error('不是本扩展导出的规则文件');
    // 无损往返：停用的内置规则与停用标签标记一并传给后台合并
    const r = await chrome.runtime.sendMessage({
      type: 'rulesImport',
      patch: {
        domainRules: data.domainRules || {},
        keywordRules: data.keywordRules || [],
        domainRemove: data.domainRemove || [],
        keywordRemove: data.keywordRemove || [],
        prefixRemove: data.prefixRemove || {}
      }
    });
    if (!r || !r.ok) throw new Error('导入失败');
    showOut('impOut', '已导入：网址规则 ' + r.domain + ' 条，新增关键词 ' + r.keyword + ' 条。\n现在共 ' +
      r.total.domain + ' 条网址规则 / ' + r.total.keyword + ' 条关键词规则。');
  } catch (e) {
    showOut('impOut', '导入失败：' + ((e && e.message) || e));
  }
  $('impFile').value = '';
});

// ── 标签池（查询 / 新增 / 删除）─────────
// 标签全局共用，不按文件夹分组；按使用频率与名称排序，点 chip 弹删除菜单。
const CATS = van.state(null);

async function loadCats() {
  const r = await chrome.runtime.sendMessage({ type: 'catList' });
  CATS.val = (r && r.items) || [];
}

// ── 列表渲染：声明式 ──
// 数据（CATS / 搜索词 / 只看自己加的）放进 state，条目由 derive 自动算出，
// 列表 DOM 只在条目变化时重建；输入事件只改状态（搜索仍走防抖）
const catQS = van.state(''), catMineS = van.state(false);

const catItems = van.derive(() => {
  if (CATS.val === null) return null;
  const q = catQS.val;
  let items = CATS.val;
  if (catMineS.val) items = items.filter(x => !x.builtin);
  if (q) items = items.filter(x => x.name.toLowerCase().includes(q));
  // 自己的在前 → 用得多的在前 → 同名按名称，稳定且好找
  return items.slice().sort((a, b) =>
    (a.builtin === b.builtin) ? ((b.rules || 0) - (a.rules || 0) || a.name.localeCompare(b.name, 'zh'))
                             : (a.builtin ? 1 : -1));
});

van.derive(() => {
  if (catItems.val === null) return;
  const q = catQS.val, onlyMine = catMineS.val;
  const items = catItems.val;
  $('catCount').textContent = q
    ? '匹配 ' + items.length + ' / ' + CATS.val.length + ' 个标签'
    : '共 ' + items.length + ' 个标签';

  const box = $('catList');
  // 重建前记住滚动位置：增改一个标签后不该把列表弹回顶部（搜索时回到顶部反而合理）
  const scrollTop = box.scrollTop;
  if (!items.length) {
    box.replaceChildren(van.tags.div({ class: 'cat-empty' },
      q ? '没有匹配的标签' : (onlyMine ? '你还没有自己加过标签' : '还没有标签')));
  } else {
    box.replaceChildren(...items.map(x => {
      const chip = van.tags.button({
        type: 'button',
        class: 'cat-chip' + (x.builtin ? '' : ' mine'),
        'data-cat': x.name,
        title: '点击删除这个标签',
        onclick: () => toggleCatPop(x, chip)
      }, x.name);
      return chip;
    }));
  }
  if (!q) box.scrollTop = scrollTop;
});

// ── 标签操作浮层 ────────────────────────────
let catPopFor = null;   // 当前浮层对应的标签
let catPopAnchor = null;

function closeCatPop() {
  const pop = document.getElementById('catPop');
  if (pop) pop.remove();
  if (catPopAnchor) catPopAnchor.classList.remove('on');
  catPopFor = null;
  catPopAnchor = null;
}

// 浮层定位：贴着 chip 下方；贴不下就翻到上方；左右不超出窗口
function placeCatPop() {
  const pop = document.getElementById('catPop');
  if (!pop || !catPopAnchor) return;
  const r = catPopAnchor.getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - pw - 12));
  let top = r.bottom + 6;
  if (top + ph > window.innerHeight - 8) top = r.top - ph - 6;
  pop.style.left = left + 'px';
  pop.style.top = Math.max(8, top) + 'px';
}

function toggleCatPop(x, anchor) {
  if (catPopFor && catPopFor.name === x.name && catPopAnchor === anchor) { closeCatPop(); return; }
  closeCatPop();
  catPopFor = x;
  catPopAnchor = anchor;

  const pop = el('div', 'cat-pop');
  pop.id = 'catPop';

  // 状态提示：成功/失败都写在这里，不让用户点完没反应
  const hint = el('div', 'p-err');
  const say = (text, ok) => { hint.textContent = text; hint.className = ok ? 'p-ok' : 'p-err'; };

  pop.appendChild(el('div', 'p-name', x.name));
  const sub = (x.builtin ? '自带标签' : '我加的标签') + (x.rules ? ' · ' + x.rules + ' 条规则在用' : ' · 暂无规则在用');
  pop.appendChild(el('div', 'p-sub', sub));

  // 兜底标签（认不出的网页 / 重复链接）不能改名也不能删，收藏时才有着落
  const isFallback = x.name === CONST.UNKNOWN_PREFIX || x.name === CONST.DUP_PREFIX;
  const refreshAll = () => Promise.all([loadFolders(), loadCats(), loadRules()]);

  if (!isFallback) {
    // 1) 改名
    pop.appendChild(el('div', 'p-h', '改名'));
    const nameInp = el('input');
    nameInp.type = 'text';
    nameInp.value = x.name;
    nameInp.maxLength = 14;
    nameInp.placeholder = '新标签名';
    const renameBtn = el('button', 'ghost', '确定改名');
    renameBtn.type = 'button';
    renameBtn.addEventListener('click', async () => {
      const name = nameInp.value.trim();
      say('');
      if (!name || name === x.name) { say('请输入不同的名字', false); return; }
      const r = await chrome.runtime.sendMessage({ type: 'catRename', old: x.name, name });
      if (!r || !r.ok) { say((r && r.msg) || '改名失败', false); return; }
      closeCatPop();
      await refreshAll();
    });
    const row1 = el('div', 'p-fields');
    row1.appendChild(nameInp);
    pop.appendChild(row1);
    const row1b = el('div', 'p-actions');
    row1b.appendChild(renameBtn);
    pop.appendChild(row1b);
    nameInp.addEventListener('keydown', e => { if (e.key === 'Enter') renameBtn.click(); });

    // 2) 加规则（关键词规则最少字段=匹配词，最适合内联极简）
    pop.appendChild(el('div', 'p-h', '加一条自动识别规则'));
    const ruleInp = el('input');
    ruleInp.type = 'text';
    ruleInp.placeholder = '标题里的词，如 影视|电影';
    const kwInp = el('input');
    kwInp.type = 'text';
    kwInp.placeholder = '用途（可留空）';
    kwInp.maxLength = CONST.KW_MAX;
    const addBtn = el('button', 'ghost', '添加');
    addBtn.type = 'button';
    addBtn.addEventListener('click', async () => {
      const re = ruleInp.value.trim();
      say('');
      if (!re) { say('请先填匹配词', false); return; }
      const r = await chrome.runtime.sendMessage({
        type: 'ruleKeywordSet', re, prefix: x.name, kw: kwInp.value.trim(), flags: 'i'
      });
      if (!r || !r.ok) { say((r && r.msg) || '添加失败', false); return; }
      ruleInp.value = ''; kwInp.value = '';
      say('已添加，收藏时会自动识别', true);
      await loadCats();
    });
    const row2 = el('div', 'p-fields');
    row2.appendChild(ruleInp);
    row2.appendChild(kwInp);
    pop.appendChild(row2);
    const row3 = el('div', 'p-actions');
    row3.appendChild(addBtn);
    pop.appendChild(row3);
    ruleInp.addEventListener('keydown', e => { if (e.key === 'Enter') addBtn.click(); });
    kwInp.addEventListener('keydown', e => { if (e.key === 'Enter') addBtn.click(); });

    pop.appendChild(hint);

    // 3) 合并到另一个标签：规则全部迁过去，旧标签消失（旧书签标题不动）
    const others = (CATS.val || []).filter(c => c.name !== x.name
      && c.name !== CONST.UNKNOWN_PREFIX && c.name !== CONST.DUP_PREFIX);
    if (others.length) {
      pop.appendChild(el('div', 'p-h', '合并到另一个标签'));
      const mergeSel = el('select');
      for (const c of others) {
        const o = el('option', null, c.name);
        o.value = c.name;
        mergeSel.appendChild(o);
      }
      const mergeBtn = el('button', 'ghost', '合并');
      mergeBtn.type = 'button';
      mergeBtn.addEventListener('click', async () => {
        const to = mergeSel.value;
        if (!to) return;
        const tip = '把「' + x.name + '」合并进「' + to + '」？\n\n它现有的 ' + (x.rules || 0) +
          ' 条规则会全部迁到「' + to + '」，旧标签消失；已有书签标题不受影响。';
        if (!confirm(tip)) return;
        const r = await chrome.runtime.sendMessage({ type: 'catMerge', from: x.name, to });
        if (!r || !r.ok) { say((r && r.msg) || '合并失败', false); return; }
        closeCatPop();
        await refreshAll();
      });
      const rowM = el('div', 'p-actions');
      rowM.appendChild(mergeSel);
      rowM.appendChild(mergeBtn);
      pop.appendChild(rowM);
    }

    // 4) 删除
    const d = el('button', 'p-del', '删除这个标签');
    d.type = 'button';
    d.addEventListener('click', async () => {
      const tip = x.builtin && x.rules
        ? '\n\n它现在有 ' + x.rules + ' 条规则在用，删掉后这些规则也会一起停用（可在「归类规则」里看到）。'
        : '';
      if (!confirm('删除标签「' + x.name + '」？' + tip + '\n\n已有书签不受影响。')) return;
      const r = await chrome.runtime.sendMessage({ type: 'catDel', name: x.name });
      closeCatPop();
      if (!r || !r.ok) { $('catErr').textContent = (r && r.msg) || '删除失败'; return; }
      $('catErr').className = 'err ok';
      $('catErr').textContent = '已删除「' + x.name + '」' +
        (r.rules ? '，同时停用 ' + r.rules + ' 条规则' : '');
      await Promise.all([loadCats(), loadRules()]);
    });
    pop.appendChild(d);
  }

  document.body.appendChild(pop);
  catPopAnchor.classList.add('on');
  pop.style.visibility = 'hidden';
  pop.classList.add('on');
  placeCatPop();
  pop.style.visibility = '';
}

// 点浮层外面、按 Esc 收起。
// 列表滚动不再收起浮层：滚动惯性尚未停下时点 chip，浮层会刚出现就被关掉，
// 看起来像「点了没反应」。改为滚动时跟着 chip 重新定位，滚动停止后仍贴合。
document.addEventListener('mousedown', e => {
  if (!catPopFor) return;
  if (e.target.id === 'catPop' || (e.target.closest && e.target.closest('#catPop'))) return;
  if (e.target.closest && e.target.closest('.cat-chip')) return;
  closeCatPop();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && catPopFor) closeCatPop(); });

// 设置页实际滚动的是 document（catList 自己没有独立滚动），只听 catList 会让浮层留在原地。
// 捕获阶段监听能同时接住整页滚动和列表内部滚动；rAF 节流避免滚动时反复读 rect 抖动。
let popRaf = 0;
function placeCatPopSoon() {
  if (!catPopFor || popRaf) return;
  popRaf = requestAnimationFrame(() => { popRaf = 0; placeCatPop(); });
}
document.addEventListener('scroll', () => { if (catPopFor) placeCatPopSoon(); }, { passive: true, capture: true });
window.addEventListener('resize', () => { if (catPopFor) placeCatPopSoon(); });

// 搜索框防抖：标签与规则都有几百条，每敲一个键就全量重建 DOM 会卡（防抖后再改状态）
function debounce(fn, wait) {
  let t;
  return function () { clearTimeout(t); t = setTimeout(fn, wait); };
}
const catSearchSoon = debounce(() => { catQS.val = $('catSearch').value.trim().toLowerCase(); }, 120);
$('catSearch').addEventListener('input', catSearchSoon);
$('catOnlyMine').addEventListener('change', () => { catMineS.val = $('catOnlyMine').checked; });

$('catAdd').addEventListener('click', async () => {
  const err = $('catErr');
  err.className = 'err';
  err.textContent = '';
  const name = $('catName').value.trim();
  const r = await chrome.runtime.sendMessage({ type: 'catAdd', name });
  if (!r || !r.ok) { err.textContent = (r && r.msg) || '新增失败'; return; }
  $('catName').value = '';
  err.className = 'err ok';
  err.textContent = r.restored ? '已恢复标签「' + r.name + '」' : '已新增标签「' + r.name + '」';
  await loadCats();
});

$('catName').addEventListener('keydown', e => { if (e.key === 'Enter') $('catAdd').click(); });

// 标签池不再有「放进文件夹」下拉，函数保留为空以兼容 loadFolders 的调用
function buildFolderSelects() {}

// ── 一级文件夹：声明式，FOLDER_LIST 变了才重建；每行的错误信息是该行自己的 state ──
van.derive(() => {
  const list = FOLDER_LIST.val;
  if (list === null) return;
  const box = $('fdList');
  if (!list.length) { box.replaceChildren('暂无文件夹，请先新建一个'); return; }
  box.replaceChildren(...list.map(g => {
    const errS = van.state('');
    const inp = van.tags.input({ type: 'text', value: g.name, spellcheck: false });
    const save = van.tags.button({ type: 'button', class: 'ghost', onclick: async () => {
      errS.val = '';
      const want = inp.value;
      const r = await chrome.runtime.sendMessage({ type: 'folderRename', old: g.name, name: want });
      if (!r || !r.ok) { errS.val = (r && r.msg) || '改名失败'; return; }
      await loadFolders();
      $('fdErr').className = 'err ok';
      $('fdErr').textContent = '已改名为「' + want.trim().replace(/丨/g, '｜') + '」';
    } }, '保存');
    const del = van.tags.button({ type: 'button', class: 'ghost', onclick: async () => {
      if (!confirm('「' + g.name + '」将从配置中移除；书签栏里的真实目录与已存书签不会删除。继续？')) return;
      const r = await chrome.runtime.sendMessage({ type: 'folderDel', name: g.name });
      if (!r || !r.ok) { errS.val = (r && r.msg) || '删除失败'; return; }
      await loadFolders();
      $('fdErr').className = 'err ok';
      $('fdErr').textContent = '已移除「' + g.name + '」' + (r.moved ? '，其中 ' + r.moved + ' 个标签已移到「' + r.fallback + '」' : '');
    } }, '删除');
    return van.tags.div({ class: 'fd-row' }, inp,
      van.tags.span({ class: 'fd-meta' }, '存放目录'), save, del,
      van.tags.div({ class: 'err' }, errS));
  }));
});

async function loadFolders() {
  const r = await chrome.runtime.sendMessage({ type: 'folders' });
  FOLDER_LIST.val = (r && r.folders) || [];
  if (Array.isArray(r && r.folders) && r.folders.length) {
    FOLDERS.length = 0;
    for (const g of r.folders) FOLDERS.push({ name: g.name, prefixes: (g.prefixes || []).slice() });
    rebuildPrefixMap();
  }
  buildFolderSelects();
}

$('fdAdd').addEventListener('click', async () => {
  const err = $('fdErr');
  err.className = 'err';
  err.textContent = '';
  const r = await chrome.runtime.sendMessage({ type: 'folderAdd', name: $('fdName').value });
  if (!r || !r.ok) { err.textContent = (r && r.msg) || '新建失败'; return; }
  $('fdName').value = '';
  await loadFolders();
  err.className = 'err ok';
  err.textContent = '已新建「' + r.name + '」';
});
// ── 可视化规则编辑 ─────────────────────────
const RULES = van.state(null);
const ruleTabS = van.state('domain');   // domain | keyword：当前标签页是一个状态，高亮由 derive 渲染
let ruleEditing = null;   // null = 新增；否则是被编辑项的 key

const isDomainTab = () => ruleTabS.val === 'domain';

van.derive(() => {
  const d = ruleTabS.val === 'domain';
  $('tabDomain').classList.toggle('on', d);
  $('tabKeyword').classList.toggle('on', !d);
});

async function loadRules() {
  const r = await chrome.runtime.sendMessage({ type: 'rulesList' });
  RULES.val = (r && r.ok) ? r : { domain: [], keyword: [], custom: {} };
}

function prefixOptions() {
  const seen = new Set();
  const out = [];
  // FOLDER_LIST 是后台配置，没加载完时退回 rules.js 里的出厂 FOLDERS，避免下拉为空
  const groups = (FOLDER_LIST.val && FOLDER_LIST.val.length) ? FOLDER_LIST.val : FOLDERS;
  for (const g of groups) for (const p of g.prefixes) if (!seen.has(p)) { seen.add(p); out.push(p); }
  for (const p of Object.keys((RULES.val || {}).custom || {})) if (!seen.has(p)) { seen.add(p); out.push(p); }
  return out;
}

function fillPrefixSelect() {
  const sel = $('rfPrefix');
  const keep = sel.value;
  sel.innerHTML = '';
  for (const p of prefixOptions()) {
    const o = el('option', null, p);
    o.value = p;
    sel.appendChild(o);
  }
  if (keep && prefixOptions().includes(keep)) sel.value = keep;
}

// 规则列表：声明式。数据（RULES / 当前标签页 / 搜索词）都在 state 里，
// 任一变化由 derive 重算条目并重建列表；改 / 删按钮的回调只调原有函数
const ruleQS = van.state('');

van.derive(() => {
  const rules = RULES.val;
  if (rules === null) return;
  const list = $('ruleList');
  const q = ruleQS.val, dom = isDomainTab();
  const all = dom ? rules.domain : rules.keyword;
  const items = q
    ? all.filter(x => dom
        ? (x.key + ' ' + x.name + ' ' + x.kw).toLowerCase().includes(q)
        : (x.re + ' ' + x.kw + ' ' + x.prefix).toLowerCase().includes(q))
    : all;

  // 同类别列表：增改一条规则后不要回到顶部（搜索时回到顶部是预期行为）
  const scrollTop = list.scrollTop;
  $('ruleCount').textContent = q ? '匹配 ' + items.length + ' / ' + all.length : '共 ' + all.length + ' 条';

  if (!items.length) {
    list.replaceChildren(van.tags.div({ class: 'rule-empty' }, q ? '没有匹配的规则' : '还没有规则，点「+ 新增规则」加一条'));
    return;
  }
  // 域名规则无顺序语义，自己的排前面便于查看；
  // 关键词规则是「先命中先用」的顺序敏感判定，必须按真实匹配顺序显示（不排序），
  // 否则用户看不出自己加的规则实际排在内置规则之后、可能被挡住
  const ordered = dom
    ? items.slice().sort((a, b) => (a.builtin === b.builtin) ? 0 : (a.builtin ? 1 : -1))
    : items;
  let idx = 0;
  list.replaceChildren(...ordered.map(x => {
    idx++;
    return van.tags.div({ class: 'rule-item' },
      van.tags.div({ class: 'r-key' }, dom ? x.key : '/' + x.re + '/'),
      van.tags.div({ class: 'r-val' }, dom ? '【' + x.prefix + '】' + x.name + '｜' + x.kw : '【' + x.prefix + '】' + (x.kw || '')),
      van.tags.span({ class: 'r-tag' + (x.builtin ? '' : ' mine') },
        dom ? (x.builtin ? '内置' : '我的') : '#' + idx + (x.builtin ? ' 内置' : ' 我的')),
      van.tags.button({ type: 'button', class: 'ghost', onclick: () => openRuleForm(x) }, '改'),
      van.tags.button({ type: 'button', class: 'ghost', onclick: () => delRule(x) }, '删'));
  }));
  if (!q) list.scrollTop = scrollTop;
});

// 规则四百多条，键入时全量重建 DOM 会顿；防抖 120ms 后再改状态
const ruleSearchSoon = debounce(() => { ruleQS.val = $('ruleSearch').value.trim().toLowerCase(); }, 120);

function openRuleForm(item) {
  $('ruleErr').textContent = '';
  fillPrefixSelect();
  const f = $('ruleForm');
  if (item) {
    ruleEditing = item.key;
    if (isDomainTab()) {
      $('rfKey').value = item.key;
      $('rfKey').placeholder = '网址，如 example.com';
      $('rfName').value = item.name;
      $('rfKw').value = item.kw;
    } else {
      $('rfKey').value = item.re;
      $('rfKey').placeholder = '标题里的词，如 影视|电影';
      $('rfName').value = '';
      $('rfKw').value = item.kw;
    }
    $('rfPrefix').value = item.prefix;
    $('rfName').style.display = isDomainTab() ? '' : 'none';
  } else {
    ruleEditing = null;
    $('rfKey').value = '';
    $('rfKey').placeholder = isDomainTab() ? '网址，如 example.com' : '标题里的词，如 影视|电影';
    $('rfName').value = '';
    $('rfKw').value = '';
    $('rfName').style.display = isDomainTab() ? '' : 'none';
    // 新建时默认落在「工具」，没有就取第一个，别让下拉空着
    const opts = prefixOptions();
    if (opts.length) $('rfPrefix').value = opts.includes('工具') ? '工具' : opts[0];
  }
  f.classList.add('on');
  $('rfKey').focus();
}

function closeRuleForm() {
  $('ruleForm').classList.remove('on');
  ruleEditing = null;
  $('ruleErr').textContent = '';
}

async function saveRule() {
  const err = $('ruleErr');
  err.textContent = '';
  const key = $('rfKey').value.trim();
  const prefix = $('rfPrefix').value;
  const kw = $('rfKw').value.trim();
  let r;
  if (isDomainTab()) {
    r = await chrome.runtime.sendMessage({
      type: 'ruleDomainSet', key, oldKey: ruleEditing || '',
      prefix, name: $('rfName').value.trim(), kw
    });
  } else {
    r = await chrome.runtime.sendMessage({
      type: 'ruleKeywordSet', re: key, oldKey: ruleEditing || '', prefix, kw, flags: 'i'
    });
  }
  if (!r || !r.ok) { err.textContent = (r && r.msg) || '保存失败'; return; }
  closeRuleForm();
  await loadRules();
}

async function delRule(x) {
  const what = isDomainTab() ? x.key : '/' + x.re + '/ → ' + x.prefix;
  if (!confirm('删除规则「' + what + '」？\n\n删除后该站点改由关键词规则或 AI 判断，不会动已有书签。')) return;
  const r = await chrome.runtime.sendMessage({
    type: isDomainTab() ? 'ruleDomainDel' : 'ruleKeywordDel', key: x.key
  });
  if (!r || !r.ok) { $('ruleErr').textContent = (r && r.msg) || '删除失败'; return; }
  await loadRules();
}

function switchTab(t) {
  ruleTabS.val = t;
  $('ruleSearch').placeholder = t === 'domain' ? '搜索网址或名称…' : '搜索标题里的词…';
  closeRuleForm();
}

$('tabDomain').addEventListener('click', () => switchTab('domain'));
$('tabKeyword').addEventListener('click', () => switchTab('keyword'));
$('ruleSearch').addEventListener('input', ruleSearchSoon);
$('ruleAdd').addEventListener('click', () => openRuleForm(null));
$('rfSave').addEventListener('click', saveRule);
$('rfCancel').addEventListener('click', closeRuleForm);
$('rfKey').addEventListener('keydown', e => { if (e.key === 'Enter') saveRule(); });
$('rfName').addEventListener('keydown', e => { if (e.key === 'Enter') saveRule(); });
$('rfKw').addEventListener('keydown', e => { if (e.key === 'Enter') saveRule(); });

$('ruleReset').addEventListener('click', async () => {
  if (!confirm('恢复出厂设置？\n\n你自己新增/修改/删除的规则与标签改名都会被清掉，回到出厂状态（4 个标签 + 4 条示例规则，默认标签会恢复）。已有书签和自建标签不受影响。')) return;
  const r = await chrome.runtime.sendMessage({ type: 'rulesRestore' });
  showOut('impOut', (r && r.msg) || '已恢复出厂设置');
  await loadRules();
});

// ── 规则体检：只读扫描，列出无效/可疑规则 ──────────────
$('ruleDoctor').addEventListener('click', async () => {
  const btn = $('ruleDoctor');
  btn.disabled = true;
  btn.textContent = '检查中…';
  try {
    const r = await chrome.runtime.sendMessage({ type: 'rulesDoctor' });
    if (!r || !r.ok) throw new Error('检查失败');
    const fs2 = r.findings || [];
    if (!fs2.length) {
      showOut('ruleDocOut', '体检通过：没有发现无效或可疑的规则。');
    } else {
      const errs = fs2.filter(f => f.level === 'error');
      const warns = fs2.filter(f => f.level === 'warn');
      const lines = ['发现 ' + errs.length + ' 个问题、' + warns.length + ' 个提醒：'];
      for (const f of errs) lines.push('✕ [' + f.where + '] ' + f.key + '\n   ' + f.msg);
      for (const f of warns) lines.push('！ [' + f.where + '] ' + f.key + '\n   ' + f.msg);
      showOut('ruleDocOut', lines.join('\n'));
    }
  } catch (e) {
    showOut('ruleDocOut', '检查失败：' + ((e && e.message) || e));
  }
  btn.disabled = false;
  btn.textContent = '检查规则问题';
});

// ── AI 连通性测试 ──────────────────────────
// 用表单里当前填的值测，不要求先「保存设置」，方便边填边试
$('aiTest').addEventListener('click', async () => {
  const btn = $('aiTest');
  const out = $('aiOut');
  btn.disabled = true;
  btn.textContent = '测试中…';
  out.style.display = 'block';
  out.textContent = '正在请求…（首次会弹窗请求该网址的访问权限，请点允许）';
  let r;
  try {
    r = await chrome.runtime.sendMessage({
      type: 'aiTest',
      overrides: {
        aibase: $('aibase').value.trim(),
        aimodel: $('aimodel').value.trim(),
        apikey: $('apikey').value.trim()
      }
    });
  } catch (e) {
    r = { ok: false, err: '消息通道异常：' + ((e && e.message) || e) };
  }
  btn.disabled = false;
  btn.textContent = '测试连接';
  if (r && r.ok) {
    out.textContent = '用起来没问题 ✅\n它会把页面归成：' + r.result.title +
      '\n（标签 ' + r.result.prefix + ' / 名称 ' + r.result.name + ' / 用途 ' + r.result.kw + '）';
  } else {
    out.textContent = '没连上 ❌\n' + ((r && r.err) || '未知原因') +
      '\n\n按顺序检查：1) 服务地址结尾有没有 /v1　2) 密钥对不对　3) 这家服务是否允许浏览器扩展访问。' +
      '若提示「Failed to fetch」，多半是被对方拦了。';
  }
});

load();
loadFolders().then(() => { loadRules(); loadCats(); });

// ── 左侧导航：滚动时高亮当前区块 ──────────────────────
// 「当前区块」是唯一的状态，高亮由 derive 渲染；点击和滚动都只改这个状态
(function navSpy() {
  const links = [...document.querySelectorAll('.nav a[data-nav]')];
  if (!links.length) return;
  const targets = links
    .map(a => ({ a, el: document.getElementById((a.getAttribute('href') || '').slice(1)) }))
    .filter(t => t.el);
  if (!targets.length) return;
  const curS = van.state(targets[0].el);
  van.derive(() => {
    for (const t of targets) t.a.classList.toggle('on', t.el === curS.val);
  });
  // 点击：平滑滚动到目标区块
  // 页面不够长时目标滚不到顶，滚动判定会指向别的区块；点击后先锁定高亮，
  // 等用户自己开始滚动，再交还给滚动判定
  let sticky = null;
  const unlock = () => { sticky = null; };
  window.addEventListener('wheel', unlock, { passive: true });
  window.addEventListener('touchstart', unlock, { passive: true });
  window.addEventListener('keydown', unlock);
  for (const t of targets) {
    t.a.addEventListener('click', (e) => {
      e.preventDefault();
      sticky = t.el;
      t.el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      history.replaceState(null, '', t.a.getAttribute('href'));
      curS.val = t.el;
    });
  }
  // 滚动：取最靠近吸顶栏顶部的区块作为当前项
  let ticking = false;
  const onScroll = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      if (sticky) return;
      const line = 120;
      let cur = targets[0].el;
      for (const t of targets) {
        if (t.el.getBoundingClientRect().top <= line) cur = t.el;
      }
      curS.val = cur;
    });
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
})();
