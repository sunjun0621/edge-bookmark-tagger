// VanJS（vendor/van.min.js，官方 ESM 原样）：只用来把「字段 → 预览」的同步改成状态驱动
import van from './vendor/van.min.js';

const $ = id => document.getElementById(id);
let tabInfo = { url: '', title: '' };
let allPrefixes = [];
const RECENT_KEY = 'recentPrefix';      // 最近用过的前缀（供下拉排序）
const RECENT_KW_KEY = 'recentKeyword';  // 最近用过的关键词（供下拉）
const RECENT_MAX = 5;

// activeTab 权限下 query 可能拿不到 url，再补一次 get
async function currentTab() {
  let tab = null;
  try {
    const list = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = list && list[0];
  } catch (e) { console.warn(e); }
  if (tab && !tab.url && tab.id != null) {
    try { tab = await chrome.tabs.get(tab.id); } catch (e) { console.warn(e); }
  }
  return tab || {};
}

// 标签与关键词的最近使用记录一起读写：原来两次 get + 两次 set，
// 面板每次保存都多花两趟 storage 往返
async function loadRecentBoth() {
  try {
    const s = await chrome.storage.local.get([RECENT_KEY, RECENT_KW_KEY]);
    return {
      prefixes: (s[RECENT_KEY] || []).slice(0, RECENT_MAX),
      keywords: (s[RECENT_KW_KEY] || []).slice(0, RECENT_MAX)
    };
  } catch (e) { return { prefixes: [], keywords: [] }; }
}

async function saveRecentBoth(prefix, kw) {
  const old = await loadRecentBoth();
  const patch = {};
  if (prefix) {
    const list = old.prefixes.filter(x => x !== prefix);
    list.unshift(prefix);
    patch[RECENT_KEY] = list.slice(0, RECENT_MAX);
  }
  if (kw) {
    const list = old.keywords.filter(x => x !== kw);
    list.unshift(kw);
    patch[RECENT_KW_KEY] = list.slice(0, RECENT_MAX);
  }
  if (Object.keys(patch).length) {
    try { await chrome.storage.local.set(patch); } catch (e) { console.warn(e); }
  }
}

// 标签全局共用：面板只负责标签/名称/用途，落点统一交给后台兜底文件夹。
// FOLDERS/PREFIX_FOLDER 仍从后台刷新，只为得到完整的标签白名单。
function applyFolders(list) {
  if (!Array.isArray(list) || !list.length) { buildFolderSelect(); return; }
  FOLDERS.length = 0;
  for (const g of list) FOLDERS.push({ name: g.name, prefixes: (g.prefixes || []).slice() });
  rebuildPrefixMap();
  buildFolderSelect();
}

// 「存放文件夹」下拉：默认落到兜底文件夹，也可手动指定真实目录
function buildFolderSelect() {
  const sel = $('folder');
  const cur = sel.value;
  sel.innerHTML = '';
  for (const f of FOLDERS) {
    if (!f.name) continue;
    const o = document.createElement('option');
    o.value = f.name;
    o.textContent = f.name;
    sel.appendChild(o);
  }
  // 恢复上次选择；没有选项或选项已不存在则落兜底文件夹
  sel.value = [...sel.options].some(o => o.value === cur) ? cur : CONST.FALLBACK_FOLDER;
  if (![...sel.options].some(o => o.value === sel.value)) sel.selectedIndex = 0;
}

// ── 三个字段 → 预览：状态驱动 ──
// 输入事件只把值写进 state；标题、字数、提示由 derive 自动跟随，不再手工写 textContent
const sPrefix = van.state(''), sName = van.state(''), sKw = van.state('');
const sReady = van.state(false);   // 首次 refreshOut 之前保持页面自带的占位「—」
const outTitle = van.derive(() => buildTitle(sPrefix.val, sName.val || CONST.UNNAMED, sKw.val || CONST.KW_DEFAULT));
const outNote = van.derive(() => {
  const title = outTitle.val;
  if (!sPrefix.val) return '';
  if (sKw.val && title.indexOf('｜') < 0) return '关键词与名称重叠，已省略「｜关键词」';
  if (sName.val && title.indexOf(sName.val) < 0) return '名称尾部重复的关键词已剪掉';
  return '';
});
// 提示条有「固定」态（保存结果 / 不支持页面）：固定时以 setNote 的文字为准，不被字段变化覆盖
const noteS = van.state({ text: '', fixed: false });
van.derive(() => { $('out').textContent = sReady.val ? outTitle.val : '—'; });
van.derive(() => { $('nameCnt').textContent = sName.val.length + '/' + CONST.NAME_MAX; });
van.derive(() => {
  const n = noteS.val;
  $('note').textContent = n.fixed ? n.text : (outNote.val || n.text);
  $('note').dataset.mode = n.fixed ? 'fixed' : '';
});

function refreshOut() {
  sPrefix.val = $('prefix').value.trim();
  sName.val = $('name').value.trim();
  sKw.val = $('kw').value.trim();
  sReady.val = true;
  // 未固定的提示（如「AI 已填好」）在下一次字段变化时让位给自动提示
  if (!noteS.val.fixed && noteS.val.text) noteS.val = { text: '', fixed: false };
}

function setNote(text, fixed) {
  noteS.val = { text, fixed: !!fixed };
}

// 填充两个下拉：标签 + 用途（历史用过的）。标签全局共用，不再按文件夹分组。
// 最近使用过的排在前面，方便直接按 ↓ 选中
let KW_OPTIONS = [];
function buildPrefixList(groups, recentP, recentKw) {
  allPrefixes = [];
  const add = (p) => {
    if (!p || allPrefixes.includes(p)) return;
    allPrefixes.push(p);
  };
  // 最近用过的先放；其余收集全部标签（FOLDERS[].prefixes + 自定义）
  for (const p of (recentP || [])) add(p);
  for (const g of groups) for (const p of g.prefixes) { if (p !== CONST.DUP_PREFIX) add(p); }
  for (const p of Object.keys(CUSTOM_PREFIX)) add(p);

  // 用途下拉：历史记录 + 规则里出现过的常用词
  KW_OPTIONS = [];
  const seen = new Set();
  const addKw = (k) => {
    const v = String(k || '').trim();
    if (!v || v === CONST.KW_DEFAULT || v === CONST.UNKNOWN_KW || seen.has(v)) return;
    seen.add(v);
    KW_OPTIONS.push(v);
  };
  for (const k of (recentKw || [])) addKw(k);
  for (const r of KEYWORD_RULES) addKw(r.kw);
  for (const k in DOMAIN_RULES) addKw(DOMAIN_RULES[k][2]);
}

// 文件夹名统一为「｜」后，首次打开提示一次
async function noticeOnce() {
  try {
    const s = await chrome.storage.local.get('sepNotice');
    if (s && s.sepNotice) {
      await chrome.storage.local.remove('sepNotice');
      setNote('文件夹名已统一为「｜」', true);
    }
  } catch (e) { console.warn(e); }
}

async function init() {
  // 三路并行：配置、当前标签页、历史记录互不依赖，串行等会让面板白白慢一截
  const [f, tab, recent] = await Promise.all([
    chrome.runtime.sendMessage({ type: 'folders' }),
    currentTab(),
    loadRecentBoth()
  ]);
  const recentP = recent.prefixes;
  const recentKw = recent.keywords;
  Object.assign(CUSTOM_PREFIX, (f && f.customs) || {});
  applyFolders(f && f.folders);
  buildPrefixList((f && f.folders) || FOLDERS, recentP, recentKw);

  tabInfo = { url: tab.url || '', title: tab.title || '' };

  const supported = /^https?:/i.test(tabInfo.url);
  $('pageTitle').textContent = tabInfo.title || (supported ? '（无标题）' : '内部页面');
  $('pageTitle').title = tabInfo.title || '';
  $('pageUrl').textContent = tabInfo.url || '';
  $('pageUrl').title = tabInfo.url || '';

  // 预判与「一次性迁移提示」也并行：preview 要等后台判定，notice 只读一次存储
  const previewPromise = supported
    ? chrome.runtime.sendMessage({ type: 'preview', url: tabInfo.url, title: tabInfo.title })
    : Promise.resolve(null);

  if (!supported) {
    $('prefix').value = CONST.UNKNOWN_PREFIX;
    $('name').value = '扩展';
    $('kw').value = CONST.UNKNOWN_KW;
    refreshOut();
    $('save').disabled = true;
    setNote('这个页面不能收藏（只有普通网页可以）', true);
  }

  const [r] = await Promise.all([previewPromise, noticeOnce()]);
  if (r) {
    // 面板打开后用户可能已经开始改字段；预览是异步回来的，别把他的输入覆盖掉
    if (!userEdited) {
      $('prefix').value = r.prefix || '';
      $('name').value = r.name || '';
      $('kw').value = r.kw || '';
    }
    refreshOut();
  }
}

// 用户一旦动过三个字段，后续异步返回的预览只更新提示，不再改字段值
let userEdited = false;
function markEdited() { userEdited = true; }

$('prefix').addEventListener('input', () => { markEdited(); refreshOut(); });
$('name').addEventListener('input', () => { markEdited(); refreshOut(); });
$('kw').addEventListener('input', () => { markEdited(); refreshOut(); });
$('opt').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('name').addEventListener('keydown', e => { if (e.key === 'Enter') $('save').click(); });

// ── 自绘下拉（替代原生 datalist：字体统一、条目多也不卡）──────────
// 每个输入框配一个列表；输入时按内容过滤，↑↓ 选、Enter 定、Esc 关
const COMBO = {
  prefix: { el: () => $('prefix'), box: () => $('prefixList'), items: () => allPrefixes, cur: -1 },
  kw: { el: () => $('kw'), box: () => $('kwList'), items: () => KW_OPTIONS, cur: -1 }
};

function comboClose(c) {
  c.box().classList.remove('on');
  c.box().innerHTML = '';
  c.cur = -1;
}

// 打开并渲染列表。刚聚焦时列全部（此时框里是预填值，拿它过滤只会剩一条，像坏了）
// 有输入时按包含关系过滤
function comboOpen(c, filterByInput) {
  const q = filterByInput ? c.el().value.trim().toLowerCase() : '';
  const all = c.items();
  const list = q ? all.filter(x => x.toLowerCase().includes(q)) : all;
  const box = c.box();
  box.innerHTML = '';
  c.cur = -1;
  const frag = document.createDocumentFragment();
  if (!list.length) {
    const d = document.createElement('div');
    d.className = 'none';
    d.textContent = q ? '没有匹配的，直接回车保存新值' : '还没有可选项';
    frag.appendChild(d);
  } else {
    // 长列表一次建好再挂载。旧版硬截 200 条，后面的候选项直接选不到；
    // 现在全量渲染，顶部给个提示引导继续输入缩小范围。
    if (list.length > 200) {
      const tip = document.createElement('div');
      tip.className = 'none';
      tip.textContent = '共 ' + list.length + ' 项，继续输入可缩小范围';
      frag.appendChild(tip);
    }
    for (const v of list) {
      const d = document.createElement('div');
      d.className = 'opt';
      d.textContent = v;
      d.addEventListener('mousedown', ev => {
        ev.preventDefault();          // 防止输入框先失焦
        c.el().value = v;
        comboClose(c);
        c.el().dispatchEvent(new Event('input'));
      });
      frag.appendChild(d);
    }
  }
  box.appendChild(frag);
  box.classList.add('on');
  // 下方空间不够时翻到上方，免得浮层被弹出面板的边界裁掉
  const room = window.innerHeight - box.getBoundingClientRect().top;
  box.classList.toggle('up', room < Math.min(box.scrollHeight, 116) + 12);
}

// 高亮第 n 项并滚动到可见
function comboMove(c, step) {
  const box = c.box();
  const opts = [...box.querySelectorAll('.opt')];
  if (!opts.length) return;
  c.cur = (c.cur + step + opts.length) % opts.length;
  opts.forEach((o, i) => o.classList.toggle('cur', i === c.cur));
  opts[c.cur].scrollIntoView({ block: 'nearest' });
}

for (const key in COMBO) {
  const c = COMBO[key];
  const inp = c.el();
  // 键入时防抖重建候选列表；blur 的延时关闭可能和防抖撞车，回调里确认输入项仍有焦点
  let inputTimer = 0;
  inp.addEventListener('focus', () => comboOpen(c, false));
  inp.addEventListener('input', () => {
    clearTimeout(inputTimer);
    inputTimer = setTimeout(() => {
      if (document.activeElement === inp) comboOpen(c, true);
    }, 80);
  });
  inp.addEventListener('blur', () => { clearTimeout(inputTimer); setTimeout(() => comboClose(c), 120); });
  inp.addEventListener('keydown', e => {
    const on = c.box().classList.contains('on');
    if (e.key === 'ArrowDown') { e.preventDefault(); if (!on) comboOpen(c, false); else comboMove(c, 1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); if (on) comboMove(c, -1); return; }
    if (e.key === 'Escape') { if (on) { e.preventDefault(); comboClose(c); } return; }
    if (e.key === 'Enter') {
      const opts = c.box().querySelectorAll('.opt');
      if (on && c.cur >= 0 && opts[c.cur]) {
        e.preventDefault();
        inp.value = opts[c.cur].textContent;
        comboClose(c);
        inp.dispatchEvent(new Event('input'));
      }
    }
  });
}

// AI 填入：跳过规则，直接让 AI 推荐标签 / 名称 / 关键词，一次填满可改
$('aiFill').addEventListener('click', async () => {
  const btn = $('aiFill');
  if (!/^https?:/i.test(tabInfo.url)) { setNote('这个页面不能收藏（只有普通网页可以）', true); return; }
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = 'AI 正在填…';
  setNote('');
  let r;
  try {
    r = await chrome.runtime.sendMessage({ type: 'suggest', url: tabInfo.url, title: tabInfo.title });
  } catch (e) {
    r = { ok: false, err: '消息通道异常：' + ((e && e.message) || e) };
  }
  btn.disabled = false;
  btn.textContent = old;
  if (!r || !r.ok) {
    setNote('AI 没填成功：' + ((r && r.err) || '未知原因'), true);
    return;
  }
  markEdited();
  $('prefix').value = r.prefix || '';
  $('name').value = r.name || '';
  $('kw').value = r.kw || '';
  refreshOut();
  setNote('AI 已填好，可以再改');
});

$('save').addEventListener('click', async () => {
  const btn = $('save');
  btn.disabled = true;
  btn.textContent = '保存中…';
  const prefix = $('prefix').value.trim();
  const res = await chrome.runtime.sendMessage({
    type: 'apply',
    url: tabInfo.url,
    title: tabInfo.title,
    prefix,
    name: $('name').value.trim() || CONST.UNNAMED,
    kw: $('kw').value.trim() || CONST.KW_DEFAULT,
    folder: $('folder').value || null
  });
  if (!res || !res.ok) {
    btn.disabled = false;
    btn.textContent = '保存并整理';
    setNote((res && res.msg) || '保存失败，请重试', true);
    return;
  }
  if (res.custom) CUSTOM_PREFIX[prefix] = CONST.FALLBACK_FOLDER;
  await saveRecentBoth(prefix, $('kw').value.trim());
  btn.textContent = '已保存';
  $('out').textContent = res.title;
  setNote('已存进「' + (res.folder || '未移动') + '」' + (res.custom ? '，新标签已记住' : ''), true);
  setTimeout(() => window.close(), 900);
});

init();
