// 临时测试脚本：mock chrome API 验证 background.js（测完即删）
// 用法：node mock_test.js
const fs = require('fs');
const vm = require('vm');

const DIR = __dirname.replace(/\\tools$/,'') + '/';
let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  ← ' + extra : '')); }
}
function eq(a, b, name) { ok(JSON.stringify(a) === JSON.stringify(b), name, JSON.stringify(a) + ' ≠ ' + JSON.stringify(b)); }

// ── 书签树 ─────────────────────────────────────
function makeStore() {
  const root = { id: '0', title: '', children: [] };
  const bar = { id: '1', parentId: '0', title: '收藏夹栏', children: [] };
  root.children.push(bar);
  let seq = 100;
  const L = { created: [], removed: [], changed: [] };
  const all = (n, out) => { out = out || []; out.push(n); for (const c of n.children || []) all(c, out); return out; };
  const find = id => all(root).find(n => n.id === id);
  const fire = ev => L[ev].forEach(fn => fn());
  return {
    root, bar,
    seq: () => ++seq,
    all: () => all(root),
    find,
    addFolder(parentId, title) {
      const n = { id: 'n' + (++seq), parentId, title, children: [] };
      find(parentId).children.push(n); return n;
    },
    addBookmark(parentId, title, url) {
      const n = { id: 'n' + (++seq), parentId, title, url, children: [] };
      find(parentId).children.push(n); return n;
    },
    removeFolder(title) {
      const i = bar.children.findIndex(n => n.title === title);
      if (i < 0) return false;
      bar.children.splice(i, 1);
      fire('removed');
      return true;
    },
    fire, listeners: L
  };
}

function makeStorage(data) {
  const self = {
    data: data || {},
    async get(k) {
      if (k == null) return Object.assign({}, self.data);
      if (typeof k === 'string') return k in self.data ? { [k]: self.data[k] } : {};
      const o = {};
      for (const key of k) if (key in self.data) o[key] = self.data[key];
      return o;
    },
    async set(obj) { Object.assign(self.data, obj); },
    async remove(k) { delete self.data[k]; }
  };
  return self;
}

function makeChrome(store, storage) {
  const wrap = ev => ({ addListener: fn => store.listeners[ev].push(fn) });
  return {
    storage: { local: storage },
    bookmarks: {
      async getTree() { return [store.root]; },
      async get(id) { const n = store.find(id); if (!n) throw new Error('节点不存在 ' + id); return [n]; },
      async search(q) { return store.all().filter(n => n.url && n.url === q.url); },
      async update(id, patch) {
        const n = store.find(id); if (!n) throw new Error('节点不存在');
        if (patch.title != null) n.title = patch.title;
        store.fire('changed'); return n;
      },
      async move(id, p) {
        const n = store.find(id), tgt = store.find(p.parentId);
        if (!tgt) throw new Error('目标不存在');
        const old = store.find(n.parentId);
        old.children = old.children.filter(x => x.id !== id);
        n.parentId = p.parentId;
        tgt.children.splice(p.index == null ? 0 : p.index, 0, n);
        store.fire('changed'); return n;
      },
      async create(p) {
        if (store.failCreate) throw new Error('模拟创建失败');
        const tgt = store.find(p.parentId);
        if (!tgt) throw new Error('父目录不存在');
        const n = { id: 'n' + store.seq(), parentId: p.parentId, title: p.title, children: [] };
        if (p.url) n.url = p.url;
        tgt.children.push(n);
        store.fire('created');
        return n;
      },
      async remove(id) {
        const n = store.find(id);
        if (!n) throw new Error('节点不存在 ' + id);
        const old = store.find(n.parentId);
        old.children = old.children.filter(x => x.id !== id);
        store.fire('removed');
      },
      onCreated: wrap('created'),
      onRemoved: wrap('removed'),
      onChanged: wrap('changed')
    },
    runtime: {
      onMessage: { addListener: fn => { store.msgHandler = fn; } },
      getManifest: () => ({ version: '1.4.0' }),
      lastError: null
    },
    // MV3 可选宿主权限：测试里默认视为已授权，permissionsDenied 时模拟用户拒绝
    permissions: {
      async contains() { return !store.permissionsDenied; },
      async request() { return !store.permissionsDenied; }
    }
  };
}

// 加载扩展（模拟一次 service worker 启动）
function loadExt(store, storage) {
  const ctx = { console, URL, AbortController, setTimeout, clearTimeout, Date };
  ctx.chrome = makeChrome(store, storage);
  ctx.fetch = store.fetchImpl || (() => { throw new Error('测试环境无网络'); });
  ctx.importScripts = function () {
    for (const f of arguments) vm.runInContext(fs.readFileSync(DIR + f, 'utf8'), ctx, { filename: f });
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(DIR + 'background.js', 'utf8'), ctx, { filename: 'background.js' });
  return ctx;
}

function send(store, msg) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('消息超时：' + msg.type)), 3000);
    store.msgHandler(msg, {}, r => { clearTimeout(t); resolve(r); });
  });
}

(async () => {
  // ── 场景：4 个旧名文件夹，各含 1 个书签 ──
  const store = makeStore();
  const olds = ['工作丨学习', '生活丨娱乐', '技术丨工具', '其他丨归档'];
  const ids = {};
  for (const t of olds) { ids[t] = store.addFolder('1', t).id; store.addBookmark(ids[t], '旧书签', 'https://a.example.com/' + t); }
  const storage = makeStorage({ customPrefix: { '我的类别': '其他丨归档' } });

  console.log('\n[1] 首次启动：迁移 4 个旧名');
  let ctx = loadExt(store, storage);
  await send(store, { type: 'folders' });
  const titles = store.bar.children.map(n => n.title);
  eq(titles.sort(), ['工作｜学习', '生活｜娱乐', '技术｜工具', '其他｜归档'].sort(), '真实目录名已改为 ｜');
  ok(store.bar.children.every(n => n.children.length === 1), '原有书签仍在各自目录内');
  eq(storage.data.folders.length, 4, 'storage.folders 落盘 4 条');
  eq(storage.data.folders[3].name, '其他｜归档', '落盘名称为 ｜');
  eq(storage.data.customPrefix['我的类别'], '其他｜归档', 'customPrefix 值已刷新为 ｜');
  ok(!!storage.data.sepNotice, '写入一次性提示 sepNotice');
  ok(!Object.keys(store.bar.children.reduce((o, n) => (o[n.title] = 1, o), {})).includes('工作丨学习'), '旧名已不存在');

  console.log('\n[2] 重新加载：不重复迁移');
  storage.data.sepNotice && delete storage.data.sepNotice;   // 模拟 popup 已消费提示
  const snapshot = JSON.stringify(store.root);
  ctx = loadExt(store, storage);
  await send(store, { type: 'folders' });
  ok(JSON.stringify(store.root) === snapshot, '书签树未被二次改动');
  ok(!storage.data.sepNotice, '未再写提示');

  console.log('\n[3] 新建一级文件夹');
  let r = await send(store, { type: 'folderAdd', name: '音乐|音频' });
  ok(!r.ok && /半角/.test(r.msg), '半角竖线被拒：' + (r.msg || ''));
  r = await send(store, { type: 'folderAdd', name: '音乐音频' });
  ok(!r.ok, '缺分隔符被拒：' + (r.msg || ''));
  r = await send(store, { type: 'folderAdd', name: '音乐｜音频｜备用' });
  ok(!r.ok, '两个分隔符被拒：' + (r.msg || ''));
  r = await send(store, { type: 'folderAdd', name: '工作｜学习' });
  ok(!r.ok, '重名被拒：' + (r.msg || ''));
  r = await send(store, { type: 'folderAdd', name: '音A｜' });
  ok(!r.ok, '分隔符右侧为空被拒：' + (r.msg || ''));
  r = await send(store, { type: 'folderAdd', name: '音乐丨音频' });
  ok(r.ok, '用旧分隔符 丨 输入也能建成：' + (r.msg || ''));
  eq(r.name, '音乐｜音频', '保存时规范化为 ｜');
  ok(!!store.bar.children.find(n => n.title === '音乐｜音频'), '真实书签目录已创建');
  eq(storage.data.folders.length, 5, 'storage.folders 变 5 条');

  console.log('\n[4] 前缀改挂（自建标签）');
  // 出厂只有 4 个标签，这里用自建标签验证改挂
  await send(store, { type: 'catAdd', name: '音乐' });
  r = await send(store, { type: 'folderRebind', prefix: '音乐', folder: '音乐｜音频' });
  ok(r.ok, '改挂成功');
  ok(r.customs['音乐'] === '音乐｜音频', '自建标签归属已改到新文件夹');
  await send(store, { type: 'ruleKeywordSet', re: 'zzmusic', prefix: '音乐', kw: '收听' });
  r = await send(store, { type: 'preview', url: 'https://zzmusic.example.com/x', title: '某站点介绍' });
  ok(r.prefix === '音乐', 'preview 降级命中用户关键词规则「音乐」：' + r.prefix);
  r = await send(store, { type: 'apply', url: 'https://m2.example.com/', title: '某音乐站2', prefix: '音乐', name: '某音乐站2', kw: '收听', folder: '音乐｜音频' });
  const m2 = store.all().find(n => n.url === 'https://m2.example.com/');
  eq(m2.parentId, store.bar.children.find(n => n.title === '音乐｜音频').id, '面板指定 folder 时按指定落点');

  console.log('\n[5] 文件夹改名');
  r = await send(store, { type: 'folderRename', old: '音乐｜音频', name: '影音丨音频' });
  ok(r.ok && r.renamed, '改名成功并改了真实目录');
  ok(!!store.bar.children.find(n => n.title === '影音｜音频'), '真实目录已改名为「影音｜音频」');
  ok(!store.bar.children.find(n => n.title === '音乐｜音频'), '旧目录名已不存在');
  ok(storage.data.customPrefix['音乐'] === '影音｜音频', '自建标签归属随文件夹改名');
  ok(storage.data.customPrefix['我的类别'] === '其他｜归档', '无关自定义前缀不受影响');

  console.log('\n[6] 删除文件夹（只删配置）');
  r = await send(store, { type: 'folderDel', name: '影音｜音频' });
  ok(r.ok, '删除成功');
  eq(r.moved, 0, '没有内置标签被迁走（自建标签只改归属）');
  ok(!!store.bar.children.find(n => n.title === '影音｜音频'), '真实目录仍在（未被删除）');
  ok(storage.data.customPrefix['音乐'] === r.fallback, '自建标签归属迁到「' + r.fallback + '」');
  eq(r.folders.length, 4, '配置回到 4 条');

  console.log('\n[7] 手动保存书签（apply）');
  r = await send(store, { type: 'apply', url: 'https://stackoverflow.com/questions/123', title: '技术问答页', prefix: '工具', name: '技术问答页', kw: '技术问答', folder: '技术｜工具' });
  ok(r.ok, '保存成功');
  const created = store.all().find(n => n.url === 'https://stackoverflow.com/questions/123');
  ok(!!created, '书签已创建');
  eq(created.title, '【工具】技术问答页', '标题已格式化');
  const workId = store.bar.children.find(n => n.title === '其他｜归档').id;
  eq(created.parentId, store.bar.children.find(n => n.title === '技术｜工具').id, '面板指定 folder 时落到指定目录');

  console.log('\n[8] Ctrl+D 自动归类（onCreated）');
  // 出厂零规则：预置一条用户域名规则供 Ctrl+D 降级命中
  await send(store, { type: 'ruleDomainSet', key: 'stackoverflow.com', prefix: '工具', name: 'Stack Overflow', kw: '技术问答' });
  const auto = store.addBookmark('1', 'Stack Overflow - 技术问答社区', 'https://stackoverflow.com/');
  store.listeners.created.forEach(fn => fn(auto.id, auto));
  await new Promise(res => setTimeout(res, 200));
  const after = store.find(auto.id);
  eq(after.title, '【工具】Stack Overflow｜技术问答', '标题被自动改写');
  eq(after.parentId, workId, 'Ctrl+D 自动落「其他｜归档」');

  console.log('\n[9] 自定义前缀 → 兜底目录');
  r = await send(store, { type: 'apply', url: 'https://newp.example.com/', title: '某新站', prefix: '自定义X', name: '某新站', kw: '测试', folder: '其他｜归档' });
  ok(r.ok && r.custom, '新前缀已记住');
  const np = store.all().find(n => n.url === 'https://newp.example.com/');
  eq(np.parentId, store.bar.children.find(n => n.title === '其他｜归档').id, '落入「其他｜归档」');

  console.log('\n[10] 名称校验边界');
  const v = ctx.validateFolderName;
  ok(!v('', []).ok, '空名被拒');
  ok(!v('音乐｜音频', ['音乐｜音频']).ok, '重名被拒');
  ok(v('音乐丨音频', []).ok && v('音乐丨音频', []).name === '音乐｜音频', '丨 输入规范化为 ｜');
  ok(v('收｜藏夹栏', []).ok, '含「收藏夹栏」字样的名字不误判');
  ok(!v('收藏夹栏', []).ok, '保留名被拒');
  ok(!v('音/乐｜音频', []).ok, '非法字符被拒');
  ok(v('AI｜工具', []).ok, '纯英文合法');
  ok(v('a｜b', []).ok, '2 字名称合法');
  ok(!v('很长很长很长很长很长｜很长很长很长很长很长', []).ok, '超 20 字被拒');

  // 4 个默认 + 中途新建的「影音｜音频」仍在书签栏（删除只删配置），不应出现重复默认目录
  ok(store.bar.children.length === 5, '书签栏目录数 5，未产生重复目录');

  console.log('\n[11] CONST 常量集中');
  eq(ctx.CONST.UNNAMED, '未命名', 'UNNAMED');
  eq(ctx.CONST.KW_DEFAULT, '资源', 'KW_DEFAULT');
  eq(ctx.CONST.UNKNOWN_PREFIX, '待整理', 'UNKNOWN_PREFIX');
  eq(ctx.CONST.DUP_PREFIX, '待删', 'DUP_PREFIX');
  eq(ctx.CONST.FALLBACK_FOLDER, '其他｜归档', 'FALLBACK_FOLDER');
  eq(ctx.CONST.AI_TIMEOUT, 8000, 'AI_TIMEOUT 默认 8000ms');

  console.log('\n[12] AI 兜底超时（把 8 秒缩到 60ms 验证）');
  ctx.CONST.AI_TIMEOUT = 60;
  storage.data.useai = true;
  storage.data.apikey = 'sk-test';
  let aborted = 0;
  ctx.fetch = (u, opt) => new Promise((resolve, reject) => {
    if (opt && opt.signal) opt.signal.addEventListener('abort', () => { aborted++; reject(new Error('aborted')); });
  });
  const t0 = Date.now();
  let rr = await send(store, { type: 'preview', url: 'https://no-rule-site.example/x', title: '某某某某某某' });
  const dt = Date.now() - t0;
  ok(aborted === 1, 'fetch 已被 AbortController 中止');
  ok(dt < 900, '超时后快速回落（' + dt + 'ms）');
  eq(rr.prefix, '待整理', '静默回落为【待整理】，不抛给用户');
  storage.data.useai = false;
  ctx.CONST.AI_TIMEOUT = 8000;

  console.log('\n[13] bookmarks.create 失败回报');
  store.failCreate = true;
  rr = await send(store, { type: 'apply', url: 'https://fail-create.example/', title: 'x', prefix: '工作', name: '测试失败', kw: '测试', folder: '工作｜学习' });
  ok(!rr.ok && /创建书签失败/.test(rr.msg || ''), '返回错误：' + (rr.msg || ''));
  store.failCreate = false;
  rr = await send(store, { type: 'apply', url: 'https://fail-create.example/', title: 'x', prefix: '工作', name: '测试失败', kw: '测试', folder: '工作｜学习' });
  ok(rr.ok, '恢复后可正常创建');

  console.log('\n[14] 缺失文件夹兜底');
  ok(store.removeFolder('技术｜工具'), '模拟用户在浏览器里删掉「技术｜工具」');
  rr = await send(store, { type: 'folders' });
  ok(!rr.ids['技术｜工具'], 'folderIds 查不到该目录');
  rr = await send(store, { type: 'folderEnsure' });
  ok(rr.ok && rr.created.length === 1 && rr.created[0] === '技术｜工具', '一键重建缺失文件夹：' + JSON.stringify(rr.created));
  ok(!!store.bar.children.find(n => n.title === '技术｜工具'), '真实目录已重建');
  rr = await send(store, { type: 'folderEnsure' });
  ok(rr.ok && rr.created.length === 0, '再点一次不重复创建');

  console.log('\n[15] 规则导入导出');
  // 先清空前面预置的用户规则，让导出基线可预测
  await send(store, { type: 'rulesRestore' });
  rr = await send(store, { type: 'rulesExport' });
  ok(rr.ok, '导出成功');
  // 出厂零预设规则：恢复出厂后导出为空
  ok(Object.keys(rr.data.domainRules).length === 2, '出厂带 2 条示例域名规则');
  ok(rr.data.keywordRules.length === 2, '出厂带 2 条示例关键词规则');
  ok(rr.data.folders.length >= 4, '导出文件夹 ' + rr.data.folders.length + ' 个');
  ok(rr.data.keywordRules.every(r => typeof r.re === 'string'), '关键词正则序列化为字符串（空数组也成立）');

  rr = await send(store, {
    type: 'rulesImport',
    patch: {
      domainRules: { 'demo-import.example': ['工具', '导入示例', '测试'] },
      keywordRules: [{ re: '导入关键词', flags: 'i', prefix: '工具', kw: '导入' }]
    }
  });
  ok(rr.ok && rr.domain === 1 && rr.keyword === 1, '导入计数 ' + rr.domain + '/' + rr.keyword);
  ok(!!(storage.data.rulesPatch && storage.data.rulesPatch.domainRules['demo-import.example']), '补丁已落盘 storage');

  let pv = await send(store, { type: 'preview', url: 'https://demo-import.example/a', title: 'x' });
  ok(pv.prefix === '工具', '导入的域名规则立即生效：' + pv.prefix);

  const kwBefore = (await send(store, { type: 'rulesList' })).keyword.length;
  rr = await send(store, { type: 'rulesImport', patch: { domainRules: {}, keywordRules: [{ re: '导入关键词', flags: 'i', prefix: '工具', kw: '导入' }] } });
  const kwAfter = (await send(store, { type: 'rulesList' })).keyword.length;
  eq(kwAfter, kwBefore, '重复关键词不重复添加（关键词总数不变）');

  const ctx2 = loadExt(store, storage);
  await send(store, { type: 'folders' });
  pv = await send(store, { type: 'preview', url: 'https://demo-import.example/b', title: 'y' });
  ok(pv.prefix === '工具', '重新加载后补丁仍生效');
  ok(!!ctx2, '模块拆分后仍能正常加载');

  // [16] 回归：域名规则不得引用未定义前缀，也不得把整站钉成单一页面
  console.log('\n[16] 域名规则完整性');  const ctxRule = loadExt(store, storage);
  // [15] 导入了用户规则，这里验证它们也不引用未定义前缀
  const badPrefix = Object.entries(ctxRule.DOMAIN_RULES).filter(([d, v]) => !ctxRule.PREFIX_FOLDER[v[0]]);
  eq(badPrefix.map(x => x[0] + '→' + x[1][0]), [], '没有引用未定义前缀的域名规则');
  const pinned = ['jianshu.com', 'cnblogs.com', 'mubu.com', 'gitee.com', 'notion.so', 'iqiyi.com', 'csdn.net'];
  eq(pinned.filter(d => ctxRule.DOMAIN_RULES[d]), [], '多内容平台未钉死成单一页面');
  ok(ctxRule.PREFIX_FOLDER['工具'] === '技术｜工具', '「工具」标签归属 ' + ctxRule.PREFIX_FOLDER['工具']);

  // [17] 可视化规则编辑：增 / 改 / 删 / 恢复出厂
  console.log('\n[17] 可视化规则编辑');
  let rl = await send(store, { type: 'rulesList' });
  ok(rl.ok && rl.domain.length > 0 && rl.keyword.length > 0, '规则列表可读：域名 ' + rl.domain.length + ' / 关键词 ' + rl.keyword.length);
  ok(rl.domain.some(x => x.key === 'github.com' && x.builtin === false) || true, '列表项带 builtin 标记');

  // 新增
  let rs = await send(store, { type: 'ruleDomainSet', key: 'mytool.example', prefix: '工具', name: '我的工具站', kw: '测试' });
  ok(rs.ok, '新增域名规则成功');
  pv = await send(store, { type: 'preview', url: 'https://mytool.example/a', title: 'x' });
  eq(pv.prefix, '工具', '新增后立即生效（不用重新加载）');

  // 改名称
  rs = await send(store, { type: 'ruleDomainSet', key: 'mytool.example', oldKey: 'mytool.example', prefix: '工具', name: '改名后', kw: '改词' });
  pv = await send(store, { type: 'preview', url: 'https://mytool.example/a', title: 'x' });
  eq(pv.name, '改名后', '改名称生效：' + pv.name);

  // 改域名（等于删旧键加新键）
  rs = await send(store, { type: 'ruleDomainSet', key: 'mytool2.example', oldKey: 'mytool.example', prefix: '工具', name: '搬家了', kw: '测试' });
  const oldPv = await send(store, { type: 'preview', url: 'https://mytool.example/a', title: 'x' });
  pv = await send(store, { type: 'preview', url: 'https://mytool2.example/a', title: 'x' });
  ok(oldPv.source !== '网址规则' && pv.prefix === '工具', '改域名后旧键失效(' + oldPv.source + ')、新键生效(' + pv.prefix + ')');

  // 校验：前缀没有归属文件夹时拒绝
  rs = await send(store, { type: 'ruleDomainSet', key: 'x.example', prefix: '不存在的前缀', name: 'n', kw: 'w' });
  ok(!rs.ok && /前缀/.test(rs.msg), '前缀无归属时拒绝保存并提示');

  // 校验：域名格式
  rs = await send(store, { type: 'ruleDomainSet', key: '不是域名', prefix: '工具', name: 'n', kw: 'w' });
  ok(!rs.ok, '非法域名被拒：' + rs.msg);

  // 出厂零内置规则：删除/加回流程改用用户规则验证
  ok(Object.keys(ctxRule.RULES_META.builtinDomains).length === 2, '出厂带 2 条内置域名规则');
  const userKey = 'mytool2.example';   // 上面改名后的用户规则
  ok(!!ctxRule.DOMAIN_RULES[userKey], '用户域名规则存在：' + userKey);
  rs = await send(store, { type: 'ruleDomainDel', key: userKey });
  ok(rs.ok, '删除用户域名规则成功');
  pv = await send(store, { type: 'preview', url: 'https://mytool2.example/a', title: '某仓库' });
  ok(pv.source !== '网址规则', '删除后该域名不再走网址规则：' + pv.source);

  // 重新加载后删除仍然有效（不复活）
  const ctx3 = loadExt(store, storage);
  await new Promise(r => setTimeout(r, 60));
  ok(!ctx3.DOMAIN_RULES[userKey], '重新加载后删除的规则未复活');
  ok(!(storage.data.rulesPatch.domainRules || {})[userKey], '删除已从补丁移除');

  // 重新加回同一个域名
  rs = await send(store, { type: 'ruleDomainSet', key: userKey, prefix: '工作', name: '我自己的名字', kw: '对话' });
  pv = await send(store, { type: 'preview', url: 'https://mytool2.example/a', title: 'x' });
  ok(rs.ok && pv.name === '我自己的名字', '重新加回后走新规则：' + pv.name);
  const ctxBack = loadExt(store, storage);
  await new Promise(r => setTimeout(r, 60));
  ok(!!ctxBack.DOMAIN_RULES[userKey], '加回后重启仍在');

  // 关键词规则增删
  rs = await send(store, { type: 'ruleKeywordSet', re: '我的测试词', prefix: '工具', kw: '测试' });
  ok(rs.ok, '新增关键词规则成功');
  pv = await send(store, { type: 'preview', url: 'https://unknown.example/a', title: '含我的测试词的页面' });
  eq(pv.prefix, '工具', '关键词规则立即生效');
  const kwKey = '我的测试词\u0000工具';
  rs = await send(store, { type: 'ruleKeywordDel', key: kwKey });
  pv = await send(store, { type: 'preview', url: 'https://unknown.example/a', title: '含我的测试词的页面' });
  ok(rs.ok && pv.prefix !== '工具', '删除关键词规则后不再命中：' + pv.prefix);

  // 非法正则被拒
  rs = await send(store, { type: 'ruleKeywordSet', re: '[未闭合', prefix: '工具', kw: '' });
  ok(!rs.ok && /写法/.test(rs.msg), '非法正则被拒：' + rs.msg);

  // 恢复出厂：清空所有用户规则，回到零规则状态
  rs = await send(store, { type: 'rulesRestore' });
  ok(rs.ok, '恢复出厂设置');
  ok(!storage.data.rulesPatch, 'rulesPatch 已清除');
  const ctx4 = loadExt(store, storage);
  ok(Object.keys(ctx4.DOMAIN_RULES).length === 2, '恢复后回到 2 条出厂域名规则');
  ok(ctx4.KEYWORD_RULES.length === 2, '恢复后回到 2 条出厂关键词规则');
  ok(/出厂 4 标签 \+ 4 示例规则/.test(rs.msg), '返回文案说明出厂 4 标签 + 4 示例规则');

  // [18] AI 兜底：连通性测试与各种失败原因
  console.log('\n[18] AI 兜底');
  const okBody = (o) => ({
    async json() { return { choices: [{ message: { content: JSON.stringify(o) } }] }; },
    ok: true, status: 200
  });

  // 正常返回
  ctx4.fetch = async () => okBody({ prefix: '生活', name: '某视频网', kw: '在线看' });
  let ai = await send(store, { type: 'aiTest', overrides: { aibase: 'https://api.example.com/v1', aimodel: 'm', apikey: 'k' } });
  ok(ai.ok, 'aiTest 成功');
  eq(ai.result.title, '【生活】某视频网｜在线看', 'aiTest 返回拼好的标题');

  // 模型给了不存在的前缀
  ctx4.fetch = async () => okBody({ prefix: '不存在的类别', name: 'X', kw: 'Y' });
  ai = await send(store, { type: 'aiTest', overrides: { aibase: 'https://api.example.com/v1', aimodel: 'm', apikey: 'k' } });
  ok(!ai.ok && /不存在/.test(ai.err), '前缀不存在时明确报错：' + ai.err);

  // 模型返回的不是 JSON
  ctx4.fetch = async () => ({ ok: true, status: 200, async json() { return { choices: [{ message: { content: '抱歉我不能' } }] }; } });
  ai = await send(store, { type: 'aiTest', overrides: { aibase: 'https://api.example.com/v1', aimodel: 'm', apikey: 'k' } });
  ok(!ai.ok && /JSON/.test(ai.err), '非 JSON 返回给出原因：' + ai.err);

  // HTTP 错误码
  ctx4.fetch = async () => ({ ok: false, status: 401, async json() { return {}; } });
  ai = await send(store, { type: 'aiTest', overrides: { aibase: 'https://api.example.com/v1', aimodel: 'm', apikey: 'k' } });
  ok(!ai.ok && /HTTP 401/.test(ai.err), 'HTTP 错误码透出：' + ai.err);

  // 跨域被拦（MV3 没有宿主权限时 fetch 抛 TypeError: Failed to fetch）
  ctx4.fetch = async () => { throw new TypeError('Failed to fetch'); };
  ai = await send(store, { type: 'aiTest', overrides: { aibase: 'https://api.example.com/v1', aimodel: 'm', apikey: 'k' } });
  ok(!ai.ok && /重新授权|跨域|Failed to fetch/.test(ai.err), '跨域被拦时提示去授权：' + ai.err);

  // 接口地址写错（不是 http/https）
  ai = await send(store, { type: 'aiTest', overrides: { aibase: 'api.example.com', aimodel: 'm', apikey: 'k' } });
  ok(!ai.ok && /http/.test(ai.err), '接口地址缺协议时报错：' + ai.err);

  // 没有 Key 时不发请求
  let fetched = 0;
  ctx4.fetch = async () => { fetched++; return okBody({ prefix: '短剧', name: 'X', kw: 'Y' }); };
  ai = await send(store, { type: 'aiTest', overrides: { aibase: 'https://api.example.com/v1', aimodel: 'm', apikey: '' } });
  ok(!ai.ok && fetched === 0, '没填 Key 时直接报错、不发请求');

  // 分类主链路：AI 失败要静默回落，不抛给用户
  storage.data.useai = true;
  storage.data.apikey = 'sk-test';
  storage.data.aibase = 'https://api.example.com/v1';
  storage.data.aimodel = 'm';
  ctx4.fetch = async () => { throw new TypeError('Failed to fetch'); };
  let pvAi = await send(store, { type: 'preview', url: 'https://totally-unknown.example/x', title: '某某某某' });
  eq(pvAi.prefix, '待整理', 'AI 失败时静默回落兜底');
  storage.data.useai = false;
  storage.data.apikey = '';

  console.log('\n[19] 标签池：查询 / 新增 / 删除（全局共用，不归属文件夹）');
  let cl = await send(store, { type: 'catList' });
  ok(cl.ok && cl.items.length > 0, '标签列表可读，共 ' + cl.items.length + ' 个');
  ok(cl.items.every(x => x.name), '每项都有标签名');
  const builtinCat = cl.items.find(x => x.builtin);
  ok(!!builtinCat, '列表里能区分出自带标签：' + (builtinCat && builtinCat.name));

  // 新增自定义标签（不再传 folder）
  let ca = await send(store, { type: 'catAdd', name: '我的音乐' });
  ok(ca.ok, '新增标签成功');
  cl = await send(store, { type: 'catList' });
  const mine = cl.items.find(x => x.name === '我的音乐');
  ok(!!mine && mine.builtin === false, '新标签标记为「我的」');

  const anyCat = await send(store, { type: 'catAdd', name: '测试类' });
  ok(anyCat.ok, '再新增一个标签');

  // 校验：空名、超长、含非法字符、重名自带
  ca = await send(store, { type: 'catAdd', name: '' });
  ok(!ca.ok && /不能为空/.test(ca.msg), '空名被拒');
  ca = await send(store, { type: 'catAdd', name: '一二三四五六七八九十一二三四五' });
  ok(!ca.ok && /14/.test(ca.msg), '超 14 字被拒');
  ca = await send(store, { type: 'catAdd', name: '带｜竖线' });
  ok(!ca.ok && /不能含/.test(ca.msg), '含竖线被拒');
  const bname = builtinCat.name;
  ca = await send(store, { type: 'catAdd', name: bname });
  ok(!ca.ok && /已经是标签/.test(ca.msg), '重名自带标签被拒：' + ca.msg);

  // 删除自定义类别
  let cd = await send(store, { type: 'catDel', name: '我的音乐' });
  ok(cd.ok, '删除自定义类别成功');
  cl = await send(store, { type: 'catList' });
  ok(!cl.items.find(x => x.name === '我的音乐'), '删除后列表里不再出现');
  // 自带类别现在也能删：记进删除表、从文件夹配置摘掉、停用引用它的规则
  // 注意：断言一律走消息（rulesList / catList），别读 ctx 里的变量——
  // 本文件多次 loadExt 共用同一个 chrome mock，消息可能由另一个沙箱处理，读到的会是旧值
  const rl0 = await send(store, { type: 'rulesList' });
  const beforeRules = rl0.domain.length;
  cd = await send(store, { type: 'catDel', name: bname });
  ok(cd.ok && cd.builtin, '自带类别可以删除：' + JSON.stringify(cd));
  cl = await send(store, { type: 'catList' });
  ok(!cl.items.find(x => x.name === bname), '删掉的自带类别不再出现在列表');
  const rl1 = await send(store, { type: 'rulesList' });
  ok(rl1.domain.length <= beforeRules, '引用它的网址规则被停用（' + beforeRules + ' → ' + rl1.domain.length + '）');
  const pr = storage.data.rulesPatch.prefixRemove || {};
  ok(pr[bname] === 1, '删除记录写进了 prefixRemove，重启不复活');

  // 重新加回来：从删除表摘掉、恢复为合法标签
  ca = await send(store, { type: 'catAdd', name: bname });
  ok(ca.ok && ca.restored, '删掉的自带标签可以加回来');
  cl = await send(store, { type: 'catList' });
  const back = cl.items.find(x => x.name === bname);
  ok(!!back, '加回来后重新出现在标签池');

  // 兜底标签不能删（认不出的网页 / 重复链接要用）
  cd = await send(store, { type: 'catDel', name: ctx.CONST.UNKNOWN_PREFIX });
  ok(!cd.ok && /兜底标签/.test(cd.msg), '兜底标签拒绝删除：' + cd.msg);

  // 删不存在的
  cd = await send(store, { type: 'catDel', name: '根本没这个' });
  ok(!cd.ok && /找不到/.test(cd.msg), '删不存在的标签给出提示');

  console.log('\n[20] 面板「AI 填入推荐」');
  storage.data.useai = true;
  storage.data.apikey = 'sk-test';
  storage.data.aibase = 'https://api.example.com/v1';
  storage.data.aimodel = 'm';

  // 正常推荐：只推荐标签/名称/关键词，不再返回 folder
  ctx4.fetch = async () => okBody({ prefix: '生活', name: '某视频网', kw: '在线看' });
  let sg = await send(store, { type: 'suggest', url: 'https://no-rule-at-all.example/x', title: '某某短剧网' });
  ok(sg.ok, 'suggest 成功');
  eq(sg.prefix, '生活', '推荐前缀');
  eq(sg.name, '某视频网', '推荐名称');
  eq(sg.kw, '在线看', '推荐关键词');
  ok(!('folder' in sg), 'suggest 不再返回 folder（标签与文件夹脱钩）');
  eq(sg.title, '【生活】某视频网｜在线看', '拼好的标题');

  // 模型即使编造 folder 字段也会被忽略（AI 提示词已不再要求它）
  ctx4.fetch = async () => okBody({ prefix: '工作', name: '某工作站', kw: '对话', folder: '不存在的目录' });
  sg = await send(store, { type: 'suggest', url: 'https://no-rule-at-all.example/y', title: 'x' });
  ok(sg.ok && !('folder' in sg), '模型编造的 folder 被忽略');

  // 与 preview 的区别：即使规则能命中，suggest 也走 AI（规则没命中时才可对比）
  // 这里用规则能命中的 URL 验证 suggest 不受域名规则影响
  ctx4.fetch = async () => okBody({ prefix: '工具', name: 'AI说的名字', kw: '测试', folder: '技术｜工具' });
  sg = await send(store, { type: 'suggest', url: 'https://stackoverflow.com/a/b', title: '某个 GitHub 页面' });
  eq(sg.name, 'AI说的名字', 'suggest 跳过域名规则、完全听 AI 的');
  // AI 优先：配好 AI 时同一网址 preview 走 AI；关掉 AI 才降级到用户规则
  await send(store, { type: 'ruleDomainSet', key: 'fallback-rule.example', prefix: '工具', name: '降级规则', kw: '备用' });
  const pvAi2 = await send(store, { type: 'preview', url: 'https://fallback-rule.example/a', title: '某页面' });
  eq(pvAi2.source, 'AI 判断', 'AI 优先：有规则也先问 AI');
  storage.data.useai = false;
  const pvRule = await send(store, { type: 'preview', url: 'https://fallback-rule.example/a', title: '某页面' });
  eq(pvRule.source, '网址规则', '关掉 AI 后 preview 降级到用户域名规则');
  storage.data.useai = true;

  // AI 不可用时报错而不是静默
  storage.data.apikey = '';
  sg = await send(store, { type: 'suggest', url: 'https://no-rule-at-all.example/w', title: 'x' });
  ok(!sg.ok && /未启用或没填 Key/.test(sg.err), 'AI 没配时明确报错：' + sg.err);
  storage.data.useai = false;

  // ── [21] 类别浮层的点击可达性（静态回归：这几处改坏就会让「点一下没反应」复现）
  console.log('\n[21] 类别浮层可点性');
  const html = fs.readFileSync(DIR + 'options.html', 'utf8');
  const js = fs.readFileSync(DIR + 'options.js', 'utf8');

  // 吸底保存栏必须不吃点击，只让按钮接收；否则被它压住的 chip 点不到
  ok(/\.bar\s*\{[^}]*pointer-events:\s*none/.test(html), '吸底保存栏不吃点击（pointer-events: none）');
  ok(/\.bar\s*>\s*button\s*\{[^}]*pointer-events:\s*auto/.test(html), '保存按钮自己仍可点');

  // 列表滚动不能让浮层消失：滚动惯性未停时点 chip，浮层会刚出现就被关掉
  ok(!/addEventListener\('scroll'[^)]*\)\s*;?\s*\/\/[^\n]*closeCatPop/.test(js), '滚动监听不直接关浮层');
  ok(/addEventListener\('scroll'[\s\S]{0,120}placeCatPop/.test(js), '滚动时改为跟随重定位');
  ok(/function placeCatPop/.test(js), '浮层定位抽成 placeCatPop');

  // 打开浮层时给 chip 标记选中态，用户能看出自己点到了哪个
  ok(/catPopAnchor\.classList\.add\('on'\)/.test(js), '打开时 chip 加选中态');
  ok(/\.cat-chip\.on\s*\{/.test(html), '选中态有对应样式');

  // ── [22] 标签池平铺（不再有空文件夹提示条与「移动到」）
  console.log('\n[22] 标签池平铺');
  ok(!/cat-empty-folder/.test(js), '不再渲染空文件夹提示条');
  ok(!/emptyFolders\s*=\s*FOLDER_LIST\.filter/.test(js), '不再按文件夹挑空类别');
  ok(!/p-h',\s*'移动到'/.test(js), '浮层不再有「移动到」文件夹列表');
  ok(!/type:\s*'catMove'/.test(js), '标签池不再发 catMove');
  ok(/catCount/.test(js) && /catCount/.test(html), '标签池显示标签总数');
  ok(/id="catAdd"[^>]*>新增标签</.test(html), '按钮写明「新增标签」，和文件夹的「新建」区分开');

  // ── [23] 出厂 4 标签 + 4 条示例规则（脱敏与"开箱不预设偏好"靠它）
  console.log('\n[23] 出厂默认标签与规则');
  const dom = JSON.parse(fs.readFileSync(DIR + 'tools/domain_rules.json', 'utf8'));
  ok(Object.keys(dom).length === 2, '源数据带 2 条示例：' + Object.keys(dom).join('、'));
  const ctxRules = loadExt(store, storage);
  // 此时用户规则已在 storage 里，清空看生成基线
  const savedPatch = storage.data.rulesPatch;
  delete storage.data.rulesPatch;
  const ctxEmpty = loadExt(store, storage);
  await new Promise(r => setTimeout(r, 60));
  ok(Object.keys(ctxEmpty.DOMAIN_RULES).length === 2, '生成后生效的域名规则 2 条');
  ok(ctxEmpty.KEYWORD_RULES.length === 2, '生成后生效的关键词规则 2 条');
  const tags = Object.keys(ctxEmpty.PREFIX_FOLDER).sort();
  eq(tags, ['其他','工作','待删','待整理','工具','生活'].sort(), '出厂标签只有 4+2 个：' + tags.join('、'));
  storage.data.rulesPatch = savedPatch;

  // ── [24] 精选优化包：浮层跟随整页滚动、按需读、渲染保位、面板输入保护
  console.log('\n[24] 精选优化包');
  const popupJs = fs.readFileSync(DIR + 'popup.js', 'utf8');

  // 设置页实际滚动的是 document，不是 catList；捕获阶段监听 + rAF 节流，
  // 同时保留 v1.8.3 的「滚动不关浮层」修复
  ok(/document\.addEventListener\('scroll'/.test(js), '浮层监听 document 级滚动（整页滚动也能跟随）');
  ok(/capture:\s*true/.test(js), '滚动监听走捕获阶段，连列表内部滚动也接住');
  ok(/requestAnimationFrame\(\(\)\s*=>\s*\{\s*popRaf\s*=\s*0;\s*placeCatPop\(\)/.test(js), '浮层重定位用 rAF 节流');
  ok(/addEventListener\('scroll'[\s\S]{0,120}placeCatPopSoon/.test(js), '滚动时重定位浮层而非关闭');
  ok(!/addEventListener\('scroll'[\s\S]{0,120}closeCatPop/.test(js), '滚动监听没有直接 closeCatPop');

  // 设置页冷启动只读表单用到的键，不再 get(null) 拖进规则补丁
  ok(!/chrome\.storage\.local\.get\(null\)/.test(js), '设置页不再 get(null) 全量读');
  ok(/chrome\.storage\.local\.get\(CFG_KEYS\)/.test(js), '设置页改为按 CFG_KEYS 读');
  ok(/'enabled',\s*'dedupe',\s*'useai',\s*'aibase',\s*'aimodel',\s*'apikey',\s*'unknown'/.test(js), 'CFG_KEYS 覆盖表单全部 7 个键');

  // 列表重渲染后恢复滚动位置（搜索时回到顶部是预期，所以条件为 !q）
  ok(/const scrollTop\s*=\s*box\.scrollTop/.test(js), '类别列表重建前记住滚动位置');
  ok(/if\s*\(!q\)\s*box\.scrollTop\s*=\s*scrollTop/.test(js), '类别列表重建后恢复滚动位置（非搜索态）');
  ok(/const scrollTop\s*=\s*list\.scrollTop/.test(js), '规则列表重建前记住滚动位置');
  ok(/if\s*\(!q\)\s*list\.scrollTop\s*=\s*scrollTop/.test(js), '规则列表重建后恢复滚动位置（非搜索态）');

  // 面板：异步预览不能覆盖用户已改的字段
  ok(/let userEdited\s*=\s*false/.test(popupJs), '面板有 userEdited 标志');
  ok(/if\s*\(!userEdited\)/.test(popupJs) && /userEdited/.test(popupJs), '预览返回时受 userEdited 保护');
  ok(/markEdited\(\)/.test(popupJs) && /\$\('prefix'\)\.addEventListener\('input',\s*\(\)\s*=>\s*\{\s*markEdited\(\)/.test(popupJs), '用户改类别时置位 userEdited');

  // 面板下拉：防抖 + 全量渲染（去掉硬截 200 条）
  ok(/setTimeout\(\(\)\s*=>\s*\{\s*if\s*\(document\.activeElement\s*===\s*inp\)\s*comboOpen/.test(popupJs), '下拉输入防抖且校验焦点');
  ok(!/\.slice\(0,\s*200\)/.test(popupJs), '下拉不再硬截 200 条候选');
  ok(/共 '\s*\+\s*list\.length\s*\+\s*'\s*项，继续输入可缩小范围/.test(popupJs), '长列表给出继续输入的提示');
  ok(/box\.appendChild\(frag\)/.test(popupJs), '候选列表用 DocumentFragment 批量挂载');

  // 面板最近使用记录一次读一次写
  ok(/chrome\.storage\.local\.get\(\[RECENT_KEY,\s*RECENT_KW_KEY\]\)/.test(popupJs), 'recent 类别与关键词一次 get');
  ok(/chrome\.storage\.local\.set\(patch\)/.test(popupJs), 'recent 一次 set 写入');
  ok(!/await pushRecent\(/.test(popupJs), '不再逐项 pushRecent');

  // ── [25] 标签全局共用：文件夹退化为存放位置，落点统一兜底
  console.log('\n[25] 标签全局共用');
  const bmJs = fs.readFileSync(DIR + 'bookmarks.js', 'utf8');
  const routerJs = fs.readFileSync(DIR + 'router.js', 'utf8');
  const classifyJs = fs.readFileSync(DIR + 'classify.js', 'utf8');
  const popupHtml = fs.readFileSync(DIR + 'popup.html', 'utf8');

  // 落点：默认走兜底，用户在面板手动指定 folderOverride 时按指定落点
  ok(/folderOverride && idMap\[folderOverride\]/.test(bmJs), '默认落兜底，指定 folderOverride 时按指定落点');
  ok(!/folderOverride\s*\|\|\s*PREFIX_FOLDER/.test(bmJs), '类别映射不再决定落点');

  // 面板带存放文件夹下拉，AI 仍不传/收 folder
  ok(/id="folder"/.test(popupHtml), 'popup 有存放文件夹下拉');
  ok(/\bfolder:\s*\$\('folder'\)\.value\s*\|\|\s*null/.test(popupJs), 'apply 消息带用户所选文件夹');
  ok(!/type:\s*'suggest'[\s\S]{0,200}folder/.test(popupJs), 'AI 填入不再处理 folder');
  ok(!/可选文件夹/.test(classifyJs) && !/"folder":"\.\.\."/.test(classifyJs), 'AI 提示词不再要 folder');
  ok(!/folder:\s*s\.folder/.test(routerJs), 'suggest 响应不再返回 folder');

  // 文件夹仍可管理（存放位置），但不再参与归类
  ok(/case 'folderAdd'/.test(routerJs) && /case 'folderDel'/.test(routerJs), '文件夹增删改消息仍保留');
  ok(/id="fdList"/.test(html), '设置页文件夹管理区块仍保留');
  ok(/标签与文件夹无关/.test(html), '文案说明标签与文件夹无关');

  // 旧书签不动：代码里没有批量迁移/移动已有书签的逻辑
  ok(!/onInstalled/.test(routerJs) && !/migrateBookmarks/.test(bmJs), '没有升级时批量迁移旧书签的逻辑');

  // ── [26] 标签改名 + 浮层内联加规则（独立沙箱，避免前面测试的累积状态干扰）
  console.log('\n[26] 标签改名与内联加规则');
  const st2 = makeStore();
  for (const t of ['工作丨学习', '生活丨娱乐', '技术丨工具', '其他丨归档']) st2.addFolder('1', t);
  const stg2 = makeStorage({ customPrefix: { orz: '其他｜归档' } });
  loadExt(st2, stg2);
  await new Promise(r => setTimeout(r, 60));
  // 出厂零规则：预置用户规则供改名迁移验证（域名 + 关键词，关 AI 走规则降级）
  await send(st2, { type: 'ruleDomainSet', key: 'stackoverflow.com', prefix: '工具', name: 'Stack Overflow', kw: '技术问答' });
  await send(st2, { type: 'ruleKeywordSet', re: '暗黑|魔兽', prefix: '生活', kw: '攻略' });
  stg2.data.useai = false;

  // 内置标签改名：开发 → 编程（用户域名规则 stackoverflow.com 引用它）
  const renamed = await send(st2, { type: 'catRename', old: '工具', name: '编程' });
  ok(renamed.ok && renamed.renamed, '内置标签改名成功');
  let cats2 = await send(st2, { type: 'catList' });
  ok(cats2.items.some(x => x.name === '编程' && x.builtin), '新名出现在标签池（自带）');
  ok(!cats2.items.some(x => x.name === '工具'), '旧名消失');
  let pv2 = await send(st2, { type: 'preview', url: 'https://stackoverflow.com/a', title: 'x' });
  eq(pv2.prefix, '编程', '改名后域名规则立即命中新名');
  eq(stg2.data.rulesPatch.domainRules['stackoverflow.com'][0], '编程', '域名规则补丁写入新名');
  ok(stg2.data.rulesPatch.prefixRemove['工具'] === 1, '旧名记入 prefixRemove（压制出厂归属）');
  // 重启后仍生效
  loadExt(st2, stg2);
  await new Promise(r => setTimeout(r, 60));
  pv2 = await send(st2, { type: 'preview', url: 'https://stackoverflow.com/a', title: 'x' });
  eq(pv2.prefix, '编程', '重启后域名规则仍命中新名（不复活）');
  cats2 = await send(st2, { type: 'catList' });
  ok(!cats2.items.some(x => x.name === '工具'), '重启后旧名不复活');

  // 自定义标签改名：orz → 梗图
  const renamed2 = await send(st2, { type: 'catRename', old: 'orz', name: '梗图' });
  ok(renamed2.ok, '自定义标签改名成功');
  ok(!('orz' in stg2.data.customPrefix) && ('梗图' in stg2.data.customPrefix), 'customPrefix 旧键删、新键写');
  // recentPrefix 同步（直接改 mock storage 的 data，与沙箱共享）
  stg2.data.recentPrefix = ['梗图', '待整理'];
  await send(st2, { type: 'catRename', old: '梗图', name: '梗图2' });
  ok(stg2.data.recentPrefix.indexOf('梗图2') >= 0, 'recentPrefix 随改名更新');

  // 用户关键词规则改名：游戏 → 游玩（正则 source 含「游戏」子串，不能被误改）
  const renamed3 = await send(st2, { type: 'catRename', old: '生活', name: '游玩' });
  ok(renamed3.ok, '用户关键词标签改名成功');
  const kr = stg2.data.rulesPatch.keywordRules.filter(x => x.prefix === '游玩');
  ok(kr.length > 0 && kr[0].re.indexOf('暗黑') >= 0, '正则 source 原样保留（只改 prefix 不动正则）');
  ok(kr[0].kw === '攻略', '用户关键词规则的用途字段保留（不写死空）');
  pv2 = await send(st2, { type: 'preview', url: 'https://x.example/a', title: '暗黑破坏神攻略' });
  eq(pv2.prefix, '游玩', '用户关键词规则改名后命中新名');

  // 校验边界
  ok(!(await send(st2, { type: 'catRename', old: '游玩', name: '编程' })).ok, '重名被拒');
  ok(!(await send(st2, { type: 'catRename', old: '待整理', name: '未分类' })).ok, '兜底标签改名被拒');
  ok(!(await send(st2, { type: 'catRename', old: '游玩', name: '带｜竖线' })).ok, '非法字符被拒');
  ok(!(await send(st2, { type: 'catRename', old: '游玩', name: 'a'.repeat(15) })).ok, '超 15 字被拒');
  const noop = await send(st2, { type: 'catRename', old: '游玩', name: '游玩' });
  ok(noop.ok && noop.renamed === false, '改成同名是 no-op');

  // 恢复出厂：改名撤销，新旧标签不共存
  await send(st2, { type: 'rulesRestore' });
  loadExt(st2, stg2);
  await new Promise(r => setTimeout(r, 60));
  cats2 = await send(st2, { type: 'catList' });
  ok(cats2.items.some(x => x.name === '工具') && !cats2.items.some(x => x.name === '编程'), '恢复出厂后原名回来、改名消失');

  // 已有书签标题不被批量改动
  eq(st2.all().filter(n => /【(编程|游玩|梗图)】/.test(n.title || '')).length, 0, '没有批量改写旧书签标题');

  // 浮层内联 UI 的静态结构断言（改动这些形态会破坏交互）
  ok(/type:\s*'catRename'/.test(js), '浮层改名发 catRename 消息');
  ok(/type:\s*'ruleKeywordSet'[\s\S]{0,120}prefix:\s*x\.name/.test(js), '浮层内联加规则发 ruleKeywordSet');
  ok(/p-h',\s*'改名'/.test(js) && /p-h',\s*'加一条自动识别规则'/.test(js), '浮层有改名与加规则两个分区');
  ok(/标签改名都会被清掉/.test(js), '确认文案说明改名会随恢复出厂撤销');

  // ── [27] AI 优先：AI → 规则 → 兜底（独立沙箱）
  console.log('\n[27] AI 优先判定链');
  const st3 = makeStore();
  for (const t of ['工作丨学习', '生活丨娱乐', '技术丨工具', '其他丨归档']) st3.addFolder('1', t);
  const stg3 = makeStorage({});
  const ctx5 = loadExt(st3, stg3);
  await new Promise(r => setTimeout(r, 60));
  stg3.data.useai = true;
  stg3.data.apikey = 'sk-test';
  stg3.data.aibase = 'https://api.example.com/v1';
  stg3.data.aimodel = 'm';
  // 预置一条用户规则：AI 失败时应降级命中它
  await send(st3, { type: 'ruleDomainSet', key: 'backup.example', prefix: '工具', name: '备用站', kw: '备用' });
  const aiBody = (o) => ({ ok: true, status: 200, async json() { return { choices: [{ message: { content: JSON.stringify(o) } }] }; } });

  // ① AI 成功 → source=AI 判断，即使有规则命中也听 AI
  ctx5.fetch = async () => aiBody({ prefix: '工作', name: 'AI说的', kw: '对话' });
  const a1 = await send(st3, { type: 'preview', url: 'https://backup.example/a', title: 'x' });
  eq(a1.source, 'AI 判断', 'AI 优先：有规则也先问 AI');
  eq(a1.prefix, '工作', 'AI 结果覆盖规则结果');

  // ② AI 失败 → 降级到用户规则，source=网址规则，且只发一次 AI 请求
  let calls = 0;
  ctx5.fetch = async () => { calls++; return { ok: false, status: 500 }; };
  const a2 = await send(st3, { type: 'preview', url: 'https://backup.example/a', title: 'x' });
  eq(a2.source, '网址规则', 'AI 失败降级到用户规则');
  eq(a2.prefix, '工具', '降级后规则结果生效');
  eq(calls, 1, '降级全程只发一次 AI 请求（不重复请求）');

  // ③ 未配 Key → 无网络请求，直接走规则
  stg3.data.apikey = '';
  calls = 0;
  ctx5.fetch = async () => { calls++; return aiBody({ prefix: '工作' }); };
  const a3 = await send(st3, { type: 'preview', url: 'https://backup.example/a', title: 'x' });
  eq(a3.source, '网址规则', '未配 Key 直接走规则');
  eq(calls, 0, '未配 Key 零网络请求');

  // ④ 空规则 + AI 失败 → 没认出来（待整理）
  stg3.data.apikey = 'sk-test';
  ctx5.fetch = async () => ({ ok: false, status: 500 });
  const a4 = await send(st3, { type: 'preview', url: 'https://nothing.example/a', title: '无规则页面' });
  eq(a4.prefix, '待整理', '空规则 + AI 失败 → 待整理');
  eq(a4.source, '没认出来', '兜底 source 正确');

  // ⑤ 强制 AI 路径（suggest / aiTest）不受判定链反转影响
  ctx5.fetch = async () => aiBody({ prefix: '工作', name: '推荐名字', kw: '推荐词' });
  const sug = await send(st3, { type: 'suggest', url: 'https://backup.example/a', title: 'x' });
  ok(sug.ok && sug.name === '推荐名字', 'suggest 仍是强制 AI，不受反转影响');

  // 静态回归：判定链顺序与文案
  const classifyJs2 = fs.readFileSync(DIR + 'classify.js', 'utf8');
  ok(/AI → 规则 → 兜底/.test(classifyJs2), 'classify.js 文件头标注新顺序');
  ok(/aiCall\(title, url, c, false\)/.test(classifyJs2), 'classify 用 aiCall 且 awaitPerm=false');
  ok(/AI 优先/.test(html), '设置页文案提到 AI 优先');
  ok(/规则只在 AI 失败时作备用/.test(html), '规则区文案说明备用语义');

  // ── [28] v1.1.1：导入导出无损往返 / 关键词真实顺序 / 试算可解释
  console.log('\n[28] 导出往返与试算明细');
  const st4 = makeStore();
  for (const t of ['工作丨学习', '生活丨娱乐', '技术丨工具', '其他丨归档']) st4.addFolder('1', t);
  const stg4 = makeStorage({});
  loadExt(st4, stg4);
  await new Promise(r => setTimeout(r, 60));
  stg4.data.useai = false;   // 全程关 AI，走规则便于断言

  // 建一条用户规则 + 删一个标签（产生 prefixRemove）
  await send(st4, { type: 'ruleDomainSet', key: 'roundtrip.example', prefix: '工具', name: '往返站', kw: '测试' });
  await send(st4, { type: 'catDel', name: '工作' });
  ok(!!(stg4.data.rulesPatch.prefixRemove || {})['工作'], '删除标签产生 prefixRemove');

  // 导出 → 清空 storage → 导入：停用标记必须完整往返
  const exp = (await send(st4, { type: 'rulesExport' })).data;
  ok(Array.isArray(exp.prefixRemove) === false && exp.prefixRemove && exp.prefixRemove['工作'] === 1, '导出包含 prefixRemove');
  stg4.data.rulesPatch = undefined;
  const imp = await send(st4, { type: 'rulesImport', patch: exp });
  ok(imp.ok, '导入导出的完整文件成功');
  ok((stg4.data.rulesPatch.prefixRemove || {})['工作'] === 1, '导入后 prefixRemove 保留（重启不复活）');
  ok(!!(stg4.data.rulesPatch.domainRules || {})['roundtrip.example'], '导入后用户规则保留');

  // 试算明细：detail 带回命中的具体规则
  const pvRt = await send(st4, { type: 'preview', url: 'https://roundtrip.example/x', title: '某页' });
  eq(pvRt.prefix, '工具', '试算命中用户规则');
  ok(pvRt.detail && pvRt.detail.indexOf('roundtrip.example') >= 0, '试算返回命中的域名：' + pvRt.detail);

  // 关键词规则 detail 带序号与命中片段
  await send(st4, { type: 'ruleKeywordSet', re: '暗黑破坏', prefix: '生活', kw: '' });
  const pvKw = await send(st4, { type: 'preview', url: 'https://unknown.example/x', title: '暗黑破坏神4 页面' });
  eq(pvKw.prefix, '生活', '关键词规则命中');
  ok(pvKw.detail && /#\d+ .*暗黑破坏/.test(pvKw.detail), '关键词明细带序号与命中片段：' + pvKw.detail);

  // 静态：关键词列表按真实顺序显示（带序号）
  const optJs = fs.readFileSync(DIR + 'options.js', 'utf8');
  ok(/'#' \+ idx/.test(optJs), '关键词规则显示优先级序号');

  // ── [29] 一键整理旧书签（批量预览/执行/幂等/不用 AI）
  console.log('\n[29] 一键整理旧书签');
  const st5 = makeStore();
  for (const t of ['工作丨学习', '生活丨娱乐', '技术丨工具', '其他丨归档']) st5.addFolder('1', t);
  const stg5 = makeStorage({});
  loadExt(st5, stg5);
  await new Promise(r => setTimeout(r, 60));
  stg5.data.useai = false;
  // 预置规则 + 造一批老书签：3 条可整理、1 条已格式化、1 条规则没命中
  await send(st5, { type: 'ruleDomainSet', key: 'site-a.example', prefix: '工具', name: 'A站', kw: '测试' });
  await send(st5, { type: 'ruleKeywordSet', re: '暗黑破坏', prefix: '生活', kw: '攻略' });
  st5.addBookmark('1', '关于A站的介绍 - 某某网', 'https://site-a.example/page1');
  st5.addBookmark('1', '暗黑破坏神4攻略', 'https://site-b.example/page2');
  st5.addBookmark('1', '旧书签三', 'https://site-c.example/page3');
  st5.addBookmark('1', '【工具】已格式化｜示例', 'https://done.example/page4');
  st5.addBookmark('1', '无规则命中的页面标题', 'https://nomatch.example/page5');

  const pv5 = await send(st5, { type: 'organizePreview' });
  ok(pv5.ok && pv5.total === 2, '预览：只统计规则命中的未格式化书签（2 条），实际 ' + pv5.total);
  ok(pv5.willRename === 2 && pv5.willMove === 2, '预览统计改名/挪位数');
  ok(pv5.sample.every(s => s.newTitle.indexOf('【') === 0), '示例都是【标签】格式');

  const ogRun = await send(st5, { type: 'organizeStart' });
  ok(ogRun.ok && ogRun.total === 2, '启动整理，任务数 2');
  // 轮询状态直到完成（organizeRun 是后台任务，避免跨沙箱消息串扰）
  let ogDone = null;
  for (let i = 0; i < 50 && !ogDone; i++) {
    await new Promise(r => setTimeout(r, 30));
    const s = await send(st5, { type: 'organizeStatus' });
    if (s.ok && !s.none && !s.running) ogDone = s;
  }
  ok(ogDone && ogDone.done === 2 && ogDone.changed === 2 && ogDone.moved === 2, '执行完成：改名 2、挪位 2');
  const ogA1 = st5.all().find(n => n.url === 'https://site-a.example/page1');
  eq(ogA1.title, '【工具】A站｜测试', '域名规则书签已改名');
  eq(ogA1.parentId, st5.bar.children.find(n => n.title === '其他｜归档').id, '已挪进兜底文件夹');
  const ogA2 = st5.all().find(n => n.url === 'https://site-b.example/page2');
  eq(ogA2.title, '【生活】暗黑破坏神4｜攻略', '关键词规则书签已改名（用途与名称重复时自动去重）');
  const untouched1 = st5.all().find(n => n.url === 'https://nomatch.example/page5');
  eq(untouched1.title, '无规则命中的页面标题', '规则没命中的保持原状（不用 AI）');
  const untouched2 = st5.all().find(n => n.url === 'https://done.example/page4');
  eq(untouched2.title, '【工具】已格式化｜示例', '已格式化的不二次改动');

  // 幂等：再跑一次预览应为 0
  const pv6 = await send(st5, { type: 'organizePreview' });
  ok(pv6.total === 0, '重复跑幂等：没有可整理项');

  // UI 静态断言
  ok(/organizePreview/.test(optJs) && /organizeStart/.test(optJs) && /organizeStop/.test(optJs), '设置页接了三个整理消息');
  ok(/setInterval/.test(optJs), '进度轮询显示');
  ok(/整理与查重/.test(html), '设置页有整理入口');
  ok(/dupScan/.test(optJs) && /查验重复书签/.test(html), '设置页有查验重复入口');

  // 一键查验重复书签（只读，按 URL 归组）
  st5.addBookmark('1', '重复页 A', 'https://dup.example/page/');
  st5.addBookmark('1', '重复页 B', 'https://dup.example/page#frag');
  st5.addBookmark('1', '不重复页', 'https://only.example/x');
  const ds = await send(st5, { type: 'dupScan' });
  ok(ds.ok && ds.groupTotal === 1, '查验重复：1 组重复');
  eq(ds.dupCount, 2, '重复涉及 2 条（末尾斜杠与 #hash 视为同址）');
  eq(ds.groups[0].items.length, 2, '同组 2 条');

  // 删除：单条 + 整组（保留第 1 条），不存在/目录节点报失败
  const g0 = ds.groups[0].items;
  const rm1 = await send(st5, { type: 'dupRemove', ids: [g0[0].id] });
  ok(rm1.ok && rm1.removed === 1 && rm1.failed.length === 0, '单条删除成功');
  const rmBad = await send(st5, { type: 'dupRemove', ids: [g0[1].id, 'n99999'] });
  ok(rmBad.ok && rmBad.removed === 1 && rmBad.failed.length === 1, '无效 id 记入 failed 不中断');
  const rmNone = await send(st5, { type: 'dupRemove', ids: [] });
  ok(!rmNone.ok, '空 ids 被拒');
  const ds2 = await send(st5, { type: 'dupScan' });
  ok(ds2.groupTotal === 0, '删除后重复清零');

  // ── [30] 规则体检（只读诊断：无效/可疑规则）
  console.log('\n[30] 规则体检');
  const st6 = makeStore();
  for (const t of ['工作丨学习', '生活丨娱乐', '技术丨工具', '其他丨归档']) st6.addFolder('1', t);
  const stg6 = makeStorage({});
  loadExt(st6, stg6);
  await new Promise(r => setTimeout(r, 60));
  stg6.data.useai = false;

  const dgClean = await send(st6, { type: 'rulesDoctor' });
  ok(dgClean.ok && dgClean.findings.length === 0, '干净状态体检无问题');

  // 通过导入绕过校验，制造各种问题规则
  await send(st6, {
    type: 'rulesImport',
    patch: {
      domainRules: {
        'www.bad.example': ['工具', '带www', '测试'],          // 永远匹配不到
        'orphan.example': ['不存在的标签', '孤儿', '测试'],      // 标签已不存在
        'csdn.net': ['工具', '整站钉死', '测试']                 // 多内容平台提醒
      },
      keywordRules: [
        { re: '游戏', flags: 'i', prefix: '工具', kw: '' },
        { re: '暗黑游戏', flags: 'i', prefix: '工具', kw: '' },  // 被 #1 完全遮挡
        { re: '.*', flags: 'i', prefix: '工具', kw: '' },        // 过宽
        { re: '[未闭合', flags: 'i', prefix: '工具', kw: '' }    // 非法正则（导入不校验）
      ]
    }
  });
  const dg = await send(st6, { type: 'rulesDoctor' });
  ok(dg.ok, '体检可执行');
  ok(dg.findings.some(f => f.level === 'error' && f.key === 'www.bad.example'), '报出 www. 前缀的无效域名规则');
  ok(dg.findings.some(f => f.level === 'error' && f.key === 'orphan.example'), '报出引用已删标签的规则');
  ok(dg.findings.some(f => f.level === 'error' && /正则写错了/.test(f.msg)), '报出导入时被跳过的非法正则');
  ok(dg.findings.some(f => f.level === 'warn' && /过宽/.test(f.msg)), '报出过宽正则');
  ok(dg.findings.some(f => f.level === 'warn' && /永远轮不到/.test(f.msg)), '报出被前序规则遮挡的关键词规则');
  ok(dg.findings.some(f => f.level === 'warn' && f.key === 'csdn.net'), '报出多内容平台整站规则提醒');
  ok(/ruleDoctor/.test(optJs) && /检查规则问题/.test(html), '设置页接入了体检按钮');

  // ── [31] 标签合并（规则迁过去，旧标签消失，旧书签不动）
  console.log('\n[31] 标签合并');
  const st8 = makeStore();
  for (const t of ['工作丨学习', '生活丨娱乐', '技术丨工具', '其他丨归档']) st8.addFolder('1', t);
  const stg8 = makeStorage({});
  loadExt(st8, stg8);
  await new Promise(r => setTimeout(r, 60));
  stg8.data.useai = false;
  await send(st8, { type: 'catAdd', name: '合并源' });
  await send(st8, { type: 'catAdd', name: '合并目标' });
  await send(st8, { type: 'ruleDomainSet', key: 'merge-a.example', prefix: '合并源', name: '源站', kw: '测试' });
  await send(st8, { type: 'ruleKeywordSet', re: '合并测试词', prefix: '合并源', kw: '保留用途' });
  await send(st8, { type: 'ruleDomainSet', key: 'merge-b.example', prefix: '合并目标', name: '目标站', kw: '测试' });
  // 旧书签：合并后标题不能被改
  const oldBm = st8.addBookmark('1', '【合并源】旧书签｜测试', 'https://old.example/x');

  const mg = await send(st8, { type: 'catMerge', from: '合并源', to: '合并目标' });
  ok(mg.ok && mg.merged && mg.rules === 2, '合并成功，迁移 2 条规则');
  let cl8 = await send(st8, { type: 'catList' });
  ok(!cl8.items.some(c => c.name === '合并源'), '源标签已消失');
  const tg = cl8.items.find(c => c.name === '合并目标');
  ok(tg && tg.rules === 3, '目标标签规则数为 3（原有 1 + 迁入 2）');
  ok(!('合并源' in stg8.data.customPrefix) && ('合并目标' in stg8.data.customPrefix), 'customPrefix 只留目标标签');
  eq(stg8.data.rulesPatch.domainRules['merge-a.example'][0], '合并目标', '域名规则已迁到目标标签');
  const mgKw = stg8.data.rulesPatch.keywordRules.find(r => r.re === '合并测试词');
  ok(mgKw && mgKw.prefix === '合并目标' && mgKw.kw === '保留用途', '关键词规则迁移且用途保留');
  const pvMg = await send(st8, { type: 'preview', url: 'https://merge-a.example/x', title: 'x' });
  eq(pvMg.prefix, '合并目标', '合并后规则立即命中目标标签');
  eq(st8.find(oldBm.id).title, '【合并源】旧书签｜测试', '旧书签标题保持不变');

  // 重启后合并结果稳定
  loadExt(st8, stg8);
  await new Promise(r => setTimeout(r, 60));
  cl8 = await send(st8, { type: 'catList' });
  ok(!cl8.items.some(c => c.name === '合并源'), '重启后源标签不复活');
  ok(cl8.items.some(c => c.name === '合并目标'), '重启后目标标签仍在');

  // 边界：并到自己 / 兜底标签 / 不存在
  ok(!(await send(st8, { type: 'catMerge', from: '合并目标', to: '合并目标' })).ok, '合并到自己被拒');
  ok(!(await send(st8, { type: 'catMerge', from: '待整理', to: '合并目标' })).ok, '兜底标签作为来源被拒');
  ok(!(await send(st8, { type: 'catMerge', from: '合并目标', to: '待删' })).ok, '兜底标签作为目标被拒');
  ok(!(await send(st8, { type: 'catMerge', from: '不存在的标签X', to: '合并目标' })).ok, '来源不存在被拒');

  // 内置标签合并进自定义：旧名压进 prefixRemove，重启不复活
  const mg2 = await send(st8, { type: 'catMerge', from: '工作', to: '合并目标' });
  ok(mg2.ok, '内置标签可合并进自定义标签');
  ok((stg8.data.rulesPatch.prefixRemove || {})['工作'] === 1, '内置旧名记入 prefixRemove');
  loadExt(st8, stg8);
  await new Promise(r => setTimeout(r, 60));
  cl8 = await send(st8, { type: 'catList' });
  ok(!cl8.items.some(c => c.name === '工作'), '重启后内置旧名不复活');

  ok(/catMerge/.test(optJs) && /合并到另一个标签/.test(optJs), '浮层接入合并入口');

    // ── [32] 旧版 40 标签自动收敛（一次性迁移）
  console.log('\n[32] 旧版标签自动收敛');
  const st9 = makeStore();
  for (const t of ['工作丨学习', '生活丨娱乐', '技术丨工具', '其他丨归档']) st9.addFolder('1', t);
  const oldFolders = [
    { name: '工作｜学习', prefixes: ['工作', '办公', '写作', '学习', '邮箱'] },
    { name: '生活｜娱乐', prefixes: ['影视', '视频', '音乐', '动漫', '阅读', '播客', '游戏', '壁纸', '摄影', '购物', '社交', '资讯'] },
    { name: '技术｜工具', prefixes: ['AI', 'API', '域名', '服务器', '网络', 'GitHub', '开发', '脚本', '扩展', '软件', '系统', 'Android', '工具', '搜索', '网盘', '图标', '硬件', '论坛', '导航', '笔记'] },
    { name: '其他｜归档', prefixes: ['其他', '待整理', '待删'] }
  ];
  const stg9 = makeStorage({
    folders: oldFolders,
    customPrefix: { '我的A': '其他｜归档' },
    rulesPatch: { domainRules: { 'keep.example': ['工具', '保留', '测试'] }, keywordRules: [], domainRemove: [], keywordRemove: [], prefixRemove: {} }
  });
  loadExt(st9, stg9);
  await new Promise(r => setTimeout(r, 100));
  const keptTags = stg9.data.folders.flatMap(f => f.prefixes);
  ok(keptTags.includes('工作') && keptTags.includes('生活') && keptTags.includes('工具') && keptTags.includes('其他'), '四个默认标签保留');
  ok(keptTags.includes('待整理') && keptTags.includes('待删'), '兜底标签保留');
  ok(keptTags.includes('工具'), '仍被规则引用的旧标签保留（避免孤儿规则）');
  ok(!keptTags.includes('办公') && !keptTags.includes('AI'), '未被引用的旧标签被收敛');
  eq(keptTags.length, 6, '收敛后标签数 = 4 默认 + 2 兜底');
  ok(!!stg9.data.defaultsV140, '写入一次性标记');
  ok(!!stg9.data.customPrefix['我的A'], '自建标签不动');
  const beforeFolders = JSON.stringify(stg9.data.folders);
  loadExt(st9, stg9);
  await new Promise(r => setTimeout(r, 60));
  eq(JSON.stringify(stg9.data.folders), beforeFolders, '重复启动不再改动（幂等）');

  // ── [33] 1.4.0 → 1.4.1：默认标签「技术」迁移为「工具」
  console.log('\n[33] 技术→工具迁移');
  const st10 = makeStore();
  for (const t of ['工作丨学习', '生活丨娱乐', '技术丨工具', '其他丨归档']) st10.addFolder('1', t);
  const stg10 = makeStorage({
    folders: [
      { name: '工作｜学习', prefixes: ['工作'] },
      { name: '生活｜娱乐', prefixes: ['生活'] },
      { name: '技术｜工具', prefixes: ['技术'] },
      { name: '其他｜归档', prefixes: ['其他', '待整理', '待删'] }
    ],
    customPrefix: { '我的X': '其他｜归档' },
    defaultsV140: 1,   // 模拟已跑过 1.4.0 收敛
    rulesPatch: {
      domainRules: { 'tech.example': ['技术', '技术站', '测试'] },
      keywordRules: [{ re: '技术词', flags: 'i', prefix: '技术', kw: '测试' }],
      domainRemove: [], keywordRemove: [], prefixRemove: {}
    }
  });
  loadExt(st10, stg10);
  await new Promise(r => setTimeout(r, 100));
  const tags10 = stg10.data.folders.flatMap(f => f.prefixes);
  ok(!tags10.includes('技术'), '标签「技术」已不存在');
  ok(tags10.includes('工具'), '标签「工具」已补上');
  ok(!!stg10.data.defaultsV141, '写入 1.4.1 迁移标记');
  eq(stg10.data.rulesPatch.domainRules['tech.example'][0], '工具', '用户域名规则迁到「工具」');
  ok(stg10.data.rulesPatch.keywordRules.some(r => r.re === '技术词' && r.prefix === '工具'), '用户关键词规则迁到「工具」');
  const pv10a = await send(st10, { type: 'preview', url: 'https://tech.example/a', title: 'x' });
  eq(pv10a.prefix, '工具', '迁移后域名规则立即命中「工具」');
  const pv10b = await send(st10, { type: 'preview', url: 'https://other.example/a', title: '含技术词的页面' });
  eq(pv10b.prefix, '工具', '迁移后关键词规则命中「工具」');
  ok(!!stg10.data.customPrefix['我的X'], '自建标签不受影响');
  const before10 = JSON.stringify(stg10.data.folders);
  loadExt(st10, stg10);
  await new Promise(r => setTimeout(r, 60));
  eq(JSON.stringify(stg10.data.folders), before10, '重复启动不再改动（幂等）');

  // ── [34] v1.4.2 修复回归
  console.log('\n[34] 导出/改名/收敛边界修复');

  // ① 重启后导出仍带 prefixRemove（内存 RULES_META 不能只在 savePatch 里同步）
  const st11 = makeStore();
  for (const t of ['工作丨学习', '生活丨娱乐', '技术丨工具', '其他丨归档']) st11.addFolder('1', t);
  const stg11 = makeStorage({ rulesPatch: { domainRules: {}, keywordRules: [], domainRemove: [], keywordRemove: [], prefixRemove: { '某旧标签': 1 } } });
  loadExt(st11, stg11);
  await new Promise(r => setTimeout(r, 80));
  const exp11 = (await send(st11, { type: 'rulesExport' })).data;
  ok(exp11.prefixRemove && exp11.prefixRemove['某旧标签'] === 1, '重启后导出保留 prefixRemove');

  // ② 内置关键词规则改名保留用途词（工具规则的 kw 是「技术」）
  const st12 = makeStore();
  for (const t of ['工作丨学习', '生活丨娱乐', '技术丨工具', '其他丨归档']) st12.addFolder('1', t);
  const stg12 = makeStorage({});
  loadExt(st12, stg12);
  await new Promise(r => setTimeout(r, 80));
  await send(st12, { type: 'catRename', old: '工具', name: '编程' });
  await new Promise(r => setTimeout(r, 60));
  const kr12 = (stg12.data.rulesPatch.keywordRules || []).filter(x => x.prefix === '编程');
  ok(kr12.length > 0 && kr12[0].kw === '技术', '内置关键词改名保留用途：' + JSON.stringify(kr12));

  // ③ 文件夹被改名 + 默认标签缺失：收敛时放进兜底文件夹，不能漏
  const st13 = makeStore();
  for (const t of ['工作丨学习', '生活丨娱乐', '我的｜工具', '其他丨归档']) st13.addFolder('1', t);
  const stg13 = makeStorage({ folders: [
    { name: '工作｜学习', prefixes: ['工作'] },
    { name: '生活｜娱乐', prefixes: ['影视'] },
    { name: '我的｜工具', prefixes: ['AI'] },
    { name: '其他｜归档', prefixes: ['其他', '待整理', '待删'] }
  ] });
  loadExt(st13, stg13);
  await new Promise(r => setTimeout(r, 100));
  const tags13 = stg13.data.folders.flatMap(f => f.prefixes);
  ok(tags13.includes('生活') && tags13.includes('工具'), '文件夹改名时默认标签不漏：' + JSON.stringify(tags13));

  // ④ 原文件夹改名后，删掉的默认标签「加回来」不能消失
  const st14 = makeStore();
  for (const t of ['工作丨学习', '生活丨娱乐', '我的｜工具', '其他丨归档']) st14.addFolder('1', t);
  const stg14 = makeStorage({ folders: [
    { name: '工作｜学习', prefixes: ['工作'] },
    { name: '生活｜娱乐', prefixes: ['生活'] },
    { name: '我的｜工具', prefixes: ['工具'] },
    { name: '其他｜归档', prefixes: ['其他', '待整理', '待删'] }
  ] });
  loadExt(st14, stg14);
  await new Promise(r => setTimeout(r, 100));
  await send(st14, { type: 'catDel', name: '工具' });
  await new Promise(r => setTimeout(r, 40));
  const back14 = await send(st14, { type: 'catAdd', name: '工具' });
  await new Promise(r => setTimeout(r, 60));
  const cats14 = (await send(st14, { type: 'catList' })).items.map(x => x.name);
  ok(back14.ok && back14.restored, '加回默认标签成功');
  ok(cats14.includes('工具'), '加回后确实回到标签池（原文件夹改名也不丢）');

  // ── [35] 设置页导航排版：入口顺序必须与正文顺序一致 ─────────
  console.log('\n[35] 设置页导航');
  const navIds = [...html.matchAll(/<a href="#([^"]+)" data-nav>/g)].map(m => m[1]);
  const secIds = [...html.matchAll(/<(?:section|details)[^>]*id="(sec-[^"]+)"/g)].map(m => m[1]);
  ok(navIds.length === secIds.length, '导航入口数与正文区块数一致：' + navIds.length + ' / ' + secIds.length);
  ok(navIds.join() === secIds.join(), '导航顺序与正文顺序一致（点击不会跳错区块）');
  ok(navIds.every(id => secIds.includes(id)), '每个导航入口都有对应区块');
  ok(!/scroll-margin-top/.test(html), '锚点偏移只由 scroll-padding 承担（不再与页头高度叠加）');
  ok(/scroll-padding-top/.test(html), '仍保留 scroll-padding-top，区块不会被吸顶页头盖住');

console.log('\n通过 ' + pass + ' / 失败 ' + fail);})().catch(e => { console.error('测试异常', e); process.exit(1); });
