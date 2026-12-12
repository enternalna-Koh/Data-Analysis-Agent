import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import vm from 'node:vm';
import YAML from 'yaml';
import {
  BRAND_NAME,
  FAVICON_DARK_SVG,
  FAVICON_LIGHT_SVG,
  MANIFEST_JSON,
  installWebBranding,
  replaceBrandText,
  replaceChromeCopy,
  rewriteBrandIndexHtml,
} from '../graphic-analysis/dsh-adapter/branding.mjs';
import {
  adaptMetricInsertionEditor,
  adaptMetricInsertionMenu,
} from '../briefer-integration/native-ui/metric-insertion-adapter.mjs';
import { localizeNotebookChrome } from '../briefer-integration/native-ui/ui-chinese.mjs';

const root = resolve(import.meta.dirname, '..');

test('rewriteBrandIndexHtml replaces DeepSeek title and whale favicons idempotently', () => {
  const upstreamHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <link rel="manifest" href="./manifest.webmanifest" />
    <link rel="icon" type="image/svg+xml" href="./favicon-dark.svg" media="(prefers-color-scheme: dark)" />
    <link rel="icon" type="image/svg+xml" href="./favicon.svg" media="(prefers-color-scheme: light)" />
    <title>DeepSeek Harness</title>
  </head>
  <body><div id="root"></div></body>
</html>`;

  const once = rewriteBrandIndexHtml(upstreamHtml);
  assert.match(once, /<title>Analysis<\/title>/);
  assert.doesNotMatch(once, /DeepSeek/i);
  assert.doesNotMatch(once, /href="\.\/favicon(?:-dark)?\.svg"/);
  assert.match(once, /data:image\/svg\+xml;charset=utf-8,/);
  assert.match(once, /<style id="daa-brand-override">/);
  assert.match(once, /_runningWhaleAnimated/);
  assert.match(once, /_brandMark"\]:empty/);
  assert.match(once, /_brandMark"\]:has\(>\[data-slot="sidebar\.brand\.mark"\]:empty\)/);
  assert.match(once, /_fishHitbox"\]:has\(>\[data-slot="conversation\.hero\.brand\.mark"\]:empty\)/);

  const twice = rewriteBrandIndexHtml(once);
  assert.equal((twice.match(/id="daa-brand-override"/g) ?? []).length, 1);
  assert.equal((twice.match(/<link rel="shortcut icon"/g) ?? []).length, 1);
});

test('brand favicons and manifest contain no whale paths or DeepSeek strings', () => {
  for (const svg of [FAVICON_LIGHT_SVG, FAVICON_DARK_SVG]) {
    assert.match(svg, /^<svg\b/);
    assert.doesNotMatch(svg, /48\.8354|23\.0584|whale|deepseek/i);
  }
  const manifest = JSON.parse(MANIFEST_JSON);
  assert.equal(manifest.name, BRAND_NAME);
  assert.equal(manifest.short_name, BRAND_NAME);
  assert.doesNotMatch(MANIFEST_JSON, /deepseek|dsh/i);
});

test('replaceBrandText rewrites DeepSeek Harness product brand without altering model names, third-party accounts, or user prose', () => {
  assert.equal(replaceBrandText('DeepSeek Harness'), 'Analysis');
  assert.equal(replaceBrandText('欢迎使用 DeepSeek Harness'), '欢迎使用 Analysis');
  assert.equal(replaceBrandText('当前未登录 DeepSeek Harness 账号'), '当前未登录 Analysis 账号');
  assert.equal(replaceBrandText('DeepSeek Harness’s product features'), 'Analysis’s product features');
  assert.equal(replaceBrandText('比较 DeepSeek 与本地模型 — DeepSeek Harness'), '比较 DeepSeek 与本地模型 — Analysis');

  // Real model names, third-party account copy, user prose, and technical identifiers stay untouched.
  assert.equal(replaceBrandText('DeepSeek-V41-Flash'), 'DeepSeek-V41-Flash');
  assert.equal(replaceBrandText('登录 DeepSeek 账号以开始使用'), '登录 DeepSeek 账号以开始使用');
  assert.equal(replaceBrandText('比较 DeepSeek 与本地模型'), '比较 DeepSeek 与本地模型');
  assert.equal(replaceBrandText('@deepseek-ai/dsh-client-ui-sidebar'), '@deepseek-ai/dsh-client-ui-sidebar');
  assert.equal(replaceBrandText('DEEPSEEK_API_KEY'), 'DEEPSEEK_API_KEY');
  assert.equal(replaceBrandText('https://api.deepseek.com/v1'), 'https://api.deepseek.com/v1');
});

test('replaceChromeCopy normalizes Bot mode and session-log opt-in copy without touching models or user text', () => {
  assert.equal(replaceChromeCopy('Bot 模式'), '机器人模式');
  assert.equal(replaceChromeCopy('设置 Bot 模式列表的默认排序方式'), '设置机器人模式列表的默认排序方式');
  assert.equal(replaceChromeCopy('帮助改进 DeepSeek 模型与产品'), '帮助改进 Analysis 产品');
  assert.equal(replaceChromeCopy('Help improve DeepSeek models and products.'), 'Help improve Analysis products.');
  assert.equal(replaceChromeCopy('DeepSeek Harness'), 'Analysis');
  assert.equal(replaceChromeCopy('DeepSeek-V41-Flash'), 'DeepSeek-V41-Flash');
  assert.equal(replaceChromeCopy('登录 DeepSeek 账号以开始使用'), '登录 DeepSeek 账号以开始使用');
});

test('installWebBranding registers non-whale favicon, manifest routes, and index tap', () => {
  const routes = new Map();
  const taps = [];
  const ctx = {
    effect: fn => fn(),
    webServer: {
      tapIndex: fn => { taps.push(fn); return () => {}; },
      register: route => { routes.set(route.path, route); return () => {}; },
    },
  };
  installWebBranding(ctx);

  assert.equal(taps.length, 1);
  assert.deepEqual([...routes.keys()].sort(), ['/favicon-dark.svg', '/favicon.ico', '/favicon.svg', '/manifest.webmanifest']);

  const callRoute = (path, method = 'GET') => {
    let status, headers, body;
    routes.get(path).handler({ method }, {
      writeHead(s, h) { status = s; headers = h; },
      end(b) { body = b; },
    });
    return { status, headers, body: body ? body.toString('utf8') : '' };
  };

  const light = callRoute('/favicon.svg');
  assert.equal(light.status, 200);
  assert.match(light.headers['content-type'], /^image\/svg\+xml/);
  assert.equal(light.body, FAVICON_LIGHT_SVG);

  const dark = callRoute('/favicon-dark.svg');
  assert.equal(dark.status, 200);
  assert.equal(dark.body, FAVICON_DARK_SVG);

  const manifest = callRoute('/manifest.webmanifest');
  assert.equal(manifest.status, 200);
  assert.equal(JSON.parse(manifest.body).name, 'Analysis');

  assert.equal(callRoute('/favicon.svg', 'POST').status, 405);
});

test('cordis.patch.yml disables upstream ui-brand-official plugin', async () => {
  const patch = YAML.parse(await readFile(resolve(root, 'deploy/codespaces/cordis.patch.yml'), 'utf8'), {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }],
  });
  const entry = patch.find(item => item?.id === 'ui-brand-official');
  assert.deepEqual(entry, { id: 'ui-brand-official', disabled: true });
});

test('graphic-analysis client plugin shadows brand slots, removes whale icons, and scrubs chrome brand text', async () => {
  const source = (await readFile(resolve(root, 'integrations/dsh-plugins/graphic-analysis/client.js'), 'utf8'))
    .replaceAll('import(', '__import(');

  let plugin;
  const slots = new Map();
  const effects = new Map();
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef: init => ({ current: init }),
    useEffect: () => {},
    useSyncExternalStore: () => {},
  };

  // Minimal DOM tree to verify title & chrome text scrubbing without touching code/input/analysis panels.
  function makeText(val) {
    return { nodeType: 3, nodeValue: val, parentElement: null, nextSibling: null };
  }
  function makeEl(tag, attrs = {}, children = []) {
    const attrMap = new Map(Object.entries(attrs));
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      style: {},
      classList: { contains: cls => (attrs.class ?? '').split(/\s+/).includes(cls) },
      getAttribute: k => attrMap.get(k) ?? null,
      setAttribute: (k, v) => attrMap.set(k, v),
      querySelector: sel => (attrs['data-has-whale'] && sel.includes('M48.8354') ? {} : null),
      parentElement: null,
      firstChild: children[0] ?? null,
      nextSibling: null,
    };
    children.forEach((child, idx) => {
      child.parentElement = el;
      child.nextSibling = children[idx + 1] ?? null;
    });
    return el;
  }

  const labelText = makeText('当前未登录 DeepSeek Harness 账号');
  const botModeText = makeText('Bot 模式');
  const sessionLogText = makeText('帮助改进 DeepSeek 模型与产品');
  const modelText = makeText('DeepSeek-V41-Flash');
  const userChatText = makeText('比较 DeepSeek Harness 与本地模型，或切换到 Bot 模式：帮助改进 DeepSeek 模型与产品');
  const codeText = makeText('DeepSeek Harness model: deepseek-chat // Bot 模式');
  const panelText = makeText('DeepSeek Harness 数据集样本 · Bot 模式');
  const btn = makeEl('button', { title: '返回 DeepSeek Harness', 'aria-label': 'DeepSeek Harness 设置' }, [labelText]);
  const navBtn = makeEl('button', { title: 'Bot 模式' }, [botModeText]);
  const settingsDesc = makeEl('p', {}, [sessionLogText]);
  const modelBtn = makeEl('button', {}, [modelText]);
  const chatMsg = makeEl('div', { 'data-message-id': 'm1' }, [userChatText]);
  const whaleSvg = makeEl('svg', { 'data-has-whale': '1' });
  const codeEl = makeEl('code', {}, [codeText]);
  const panelEl = makeEl('div', { 'data-testid': 'dsh-analysis-panel' }, [panelText]);
  const body = makeEl('body', {}, [btn, navBtn, settingsDesc, modelBtn, chatMsg, whaleSvg, codeEl, panelEl]);

  const observers = [];
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this); }
    observe() {}
    disconnect() { this.disconnected = true; }
  }

  const doc = { title: 'DeepSeek Harness', head: {}, body };
  let capturedSetNotebookTitle;
  const workspaceReact = {
    ...React,
    useEffect: fn => { fn(); },
  };
  const window = {
    location: { href: 'http://127.0.0.1:3081/' },
    __ModuleLoader__: { load: def => { plugin = def.factory(() => workspaceReact); } },
    dispatchEvent: () => {},
  };

  vm.runInNewContext(source, {
    window,
    URL,
    console,
    Promise,
    Date,
    CustomEvent,
    AbortController,
    MutationObserver: FakeMutationObserver,
    document: doc,
    HTMLElement: class {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    __import: async url => {
      if (url.includes('/workspace.js')) {
        return {
          analysisSessionOwner: (_s, id) => id,
          createAnalysisSessionView: () => ({ clear() {}, list: { subscribe: () => () => {}, getSnapshot: () => ({}) }, reference: {} }),
          createWorkspace: (_r, adapter) => {
            capturedSetNotebookTitle = adapter.setNotebookTitle;
            return () => null;
          },
        };
      }
      return new Promise(() => {});
    },
  });

  const ctx = {
    sessions: {},
    workspaces: {},
    remote: {},
    conversation: {},
    layout: { selectPanel: () => {} },
    effect: (fn, label) => { effects.set(label, fn); },
    slots: {
      inject: (_name, fn) => { const r = fn(); if (r?.next) for (const _ of r) {} },
      register: (entry, component) => { slots.set(entry.name, { entry, component }); return () => {}; },
    },
  };
  plugin.apply(ctx);

  // 1. All 3 brand slots shadowed at priority -10; marks render null (no whale), wordmark renders 'Analysis'.
  assert.equal(slots.get('sidebar.brand.mark')?.entry.priority, -10);
  assert.equal(slots.get('sidebar.brand.mark')?.component({ size: 24 }), null);
  assert.equal(slots.get('conversation.hero.brand.mark')?.entry.priority, -10);
  assert.equal(slots.get('conversation.hero.brand.mark')?.component({ size: 34 }), null);
  assert.equal(slots.get('sidebar.brand.name')?.entry.priority, -10);
  const wordmark = slots.get('sidebar.brand.name')?.component({});
  assert.deepEqual(wordmark.children, ['Analysis']);

  // 2. Title effect replaces DeepSeek Harness suffix, keeps user session title intact, and restores base title when leaving notebook.
  const disposeTitle = effects.get('graphic-analysis: application title')();
  assert.equal(doc.title, 'Analysis');
  doc.title = '比较 DeepSeek 与本地模型 — DeepSeek Harness';
  observers[0].cb([]);
  assert.equal(doc.title, '比较 DeepSeek 与本地模型 — Analysis');
  slots.get('main')?.component({});
  await new Promise(setImmediate);
  assert.equal(typeof capturedSetNotebookTitle, 'function');
  capturedSetNotebookTitle('验收笔记本');
  assert.equal(doc.title, '验收笔记本 | Analysis');
  capturedSetNotebookTitle(null);
  assert.equal(doc.title, '比较 DeepSeek 与本地模型 — Analysis');
  disposeTitle();

  // 3. Brand text effect scrubs product chrome & hides stray whale SVG, leaving model names, chat messages, code & analysis panel intact.
  const disposeBrand = effects.get('graphic-analysis: brand text')();
  assert.equal(labelText.nodeValue, '当前未登录 Analysis 账号');
  assert.equal(btn.getAttribute('title'), '返回 Analysis');
  assert.equal(btn.getAttribute('aria-label'), 'Analysis 设置');
  assert.equal(botModeText.nodeValue, '机器人模式');
  assert.equal(navBtn.getAttribute('title'), '机器人模式');
  assert.equal(sessionLogText.nodeValue, '帮助改进 Analysis 产品');
  assert.equal(modelText.nodeValue, 'DeepSeek-V41-Flash');
  assert.equal(userChatText.nodeValue, '比较 DeepSeek Harness 与本地模型，或切换到 Bot 模式：帮助改进 DeepSeek 模型与产品');
  assert.equal(whaleSvg.style.display, 'none');
  assert.equal(codeText.nodeValue, 'DeepSeek Harness model: deepseek-chat // Bot 模式');
  assert.equal(panelText.nodeValue, 'DeepSeek Harness 数据集样本 · Bot 模式');
  disposeBrand();
});

test('localizeNotebookChrome translates AI suggestion labels without renaming callback props', () => {
  const source = [
    'interface Props { onAccept: () => void; onReject: () => void }',
    '<button onClick={props.onReject}>',
    '  <XMarkIcon className="h-3 w-3" /> Reject',
    '</button>',
    '<button onClick={props.onAccept}>',
    '  <CheckIcon className="h-3 w-3" /> Accept',
    '</button>',
    '<CommandLineIcon className="h-3 w-3" /> Try suggestion',
  ].join('\n');

  const out = localizeNotebookChrome(
    '/opt/briefer/apps/web/src/components/v2Editor/ApproveDiffButtons.tsx',
    source
  );

  assert.match(out, /onClick=\{props\.onReject\}/);
  assert.match(out, /onClick=\{props\.onAccept\}/);
  assert.match(out, /\/\> 拒绝/);
  assert.match(out, /\/\> 采纳/);
  assert.match(out, /\/\> 试运行建议/);
  assert.doesNotMatch(out, /on拒绝|on采纳/);
});

test('localizeNotebookChrome closes remaining English gaps in SQL, upload, schema and chart controls', () => {
  const dataframe = localizeNotebookChrome(
    '/opt/briefer/apps/web/src/components/v2Editor/customBlocks/sql/DataframeNameInput.tsx',
    [
      'The dataframe name must be a valid Python variable name:',
      'It should start with a letter or underscore, followed by letters,',
      'digits, or underscores. Spaces are not allowed.',
      'Unexpected error occurred while renaming the dataframe. Click this\n          icon to retry.',
      '<div>Missing dataframe name in block</div>',
      'placeholder="DataFrame name"',
    ].join('\n')
  );
  assert.match(dataframe, /重命名数据表时发生错误.*点击图标重试/s);
  assert.match(dataframe, /此单元格缺少数据表名称.*placeholder="数据表名称"/s);

  const upload = localizeNotebookChrome(
    '/opt/briefer/apps/web/src/components/v2Editor/customBlocks/fileUpload/FilesTable.tsx',
    [
      'already exists. Do you want to replace it?',
      '                  Yes\n',
      '                  Yes to all\n',
      '                  No\n',
      "{okFiles} {okFiles < totalFiles ? `out of ${totalFiles} ` : ''}",
      "{okFiles === 1 ? 'file' : 'files'} uploaded into{' '}",
      "{errFiles} {errFiles === 1 ? 'error' : 'errors'}.",
      "Drag and drop to{' '}",
      'upload more',
      'These files are in your disk.',
      '/home/jupyteruser. Use this path in your Python code to read\n                them.',
      'Processing...',
      "return 'file already exists'",
      "return 'upload aborted'",
      "return 'unexpected error, please try again'",
    ].join('\n')
  );
  assert.match(upload, /是否替换.*全部替换.*已上传.*保存路径.*个文件上传失败/s);
  assert.match(upload, /拖放文件.*继续上传.*这些文件已保存到磁盘/s);
  assert.match(upload, /正在处理.*文件已存在.*已取消上传.*发生未知错误/s);

  const schema = localizeNotebookChrome(
    '/opt/briefer/apps/web/src/components/schemaExplorer/SchemaInfo.tsx',
    [
      "<span>{refreshing ? 'Refreshing' : 'Loading'} schema...</span>",
      '<span>Briefer failed to refresh the schema.</span>',
      'Failed while refreshing',
      '\n                        schema.',
      "'We tried to fetch your data source schema but we got an error.'",
      'Please double check your credentials and permissions.',
      '\n                      Close\n',
      '\n                      Retry\n',
    ].join('\n')
  );
  assert.match(schema, /正在刷新.*刷新数据结构失败.*获取数据源结构时发生错误/s);
  assert.match(schema, /检查数据源凭据和访问权限.*关闭.*重试/s);

  const chartTabs = localizeNotebookChrome(
    '/opt/briefer/apps/web/src/components/v2Editor/customBlocks/visualizationV2/VisualizationSettingTabs.tsx',
    ["return 'General'", "return 'Display'", "return 'X-Axis'", "return 'Y-Axis'", "return 'Labels'"].join('\n')
  );
  assert.match(chartTabs, /常规.*显示.*X 轴.*Y 轴.*标签/s);

  const filters = localizeNotebookChrome(
    '/opt/briefer/apps/web/src/components/v2Editor/customBlocks/visualizationV2/FilterSelector.tsx',
    [
      "return 'Equals'",
      "return 'Not Equals'",
      "return 'Greater Than'",
      "return 'Less Than'",
      "return 'Greater Than or Equals'",
      "return 'Less Than or Equals'",
      "return 'Is Null'",
      "return 'Is Not Null'",
      "return 'Contains'",
      "return 'Not Contains'",
      "return 'Starts With'",
      "return 'Ends With'",
      "return 'In'",
      "return 'Not In'",
      "return 'contains'",
      "return 'not contains'",
      "return 'starts with'",
      "return 'ends with'",
      "return 'in'",
      "return 'not in'",
      "return 'is null'",
      "return 'is not null'",
    ].join('\n')
  );
  assert.match(filters, /大于或等于.*不包含.*不属于/s);
});

test('localizeNotebookChrome translates SQL, Python, richText, Writeback, Inputs and panel labels cleanly', async () => {
  const hostSource = await readFile(resolve(root, 'briefer-integration/native-ui/host.tsx'), 'utf8');
  assert.match(hostSource, /disableCustomOpenAiKey:\s*false/);
  assert.match(hostSource, /hasOpenAiApiKey:\s*Boolean\(r\.context\?\.notebookAi\?\.available\)/);

  const sqlOut = localizeNotebookChrome('/opt/briefer/apps/web/src/components/v2Editor/customBlocks/sql/index.tsx', [
    "'SQL (click to add a title)'",
    '<span>Run query</span> <span>Variable</span> <span>Schema</span>',
    'title="Add a variable" message="Interpolate Python variables into this query"',
    "'Open AI edit form' 'Missing OpenAI API key' Admins can add an OpenAI key in settings. <span>Edit with AI</span>",
    '\'Copied!\' <span className="underline">Click to copy</span> <div className="text-gray-500">No query results</div>',
    'Pandas dataframe in further Python blocks.',
    "title: 'No data sources' message: 'Please add a data source to run this query.'",
    "title: 'This block is enqueud' 'When running entire documents, you cannot remove individual blocks from the queue.'",
    "'It will run once the previous blocks finish executing. Click to remove it from the queue.'",
    "title: 'Your environment is starting' 'Please hang tight. We need to save your query as a dataframe so you can use it in Python blocks.'",
    "title: 'This block is running.' 'When running entire documents, you cannot stop individual blocks.'",
  ].join('\n'));
  assert.match(sqlOut, /SQL（点击添加标题）/);
  assert.match(sqlOut, /运行查询.*变量.*数据结构/s);
  assert.match(sqlOut, /未配置 AI 模型 API.*AI 编辑.*已复制！.*点击复制/s);
  assert.match(sqlOut, /后续 Python 单元格中可使用的数据表/);

  const errOut = localizeNotebookChrome('/opt/briefer/apps/web/src/components/v2Editor/customBlocks/sql/SQLResult.tsx', [
    "{result.count} {result.count === 1 ? 'row' : 'rows'}",
    'title="Visualize results" message="Create a new tab with a visualization of this data." <span>Visualize</span> title="Download as CSV"',
    'contains errors Query aborted. Your query could not be executed Your code could not be executed',
    '<p>We received the following error:</p> title="Missing OpenAI API key" message="Admins can add an OpenAI key in settings." Fixing - click to cancel Fix with AI',
  ].join('\n'));
  assert.doesNotMatch(errOut, /contains errors|Your query could not be executed|We received the following error|Fix with AI|Visualize results|Download as CSV/);
  assert.match(errOut, /\{result\.count\} 行.*可视化.*导出 CSV.*存在错误.*查询执行失败.*错误信息：.*未配置 AI 模型 API.*AI 修复/s);

  const rtOut = localizeNotebookChrome('/opt/briefer/apps/web/src/components/v2Editor/customBlocks/richText/index.tsx',
    "placeholder: 'Click here to start adding content.'");
  assert.match(rtOut, /点击此处开始输入内容…/);

  const hsOut = localizeNotebookChrome('/opt/briefer/apps/web/src/components/v2Editor/customBlocks/sql/HeaderSelect.tsx',
    "label: 'Files (DuckDB)' 'No data source selected' 'No data sources'");
  assert.match(hsOut, /本地文件 \(DuckDB\)/);

  const wbIndex = localizeNotebookChrome('/opt/briefer/apps/web/src/components/v2Editor/customBlocks/writeback/index.tsx', [
    "title: 'This block is enqueud'",
    "'When running entire documents, you cannot remove individual blocks from the queue.'",
    "'It will run once the previous blocks finish executing. Click to remove it from the queue.'",
    "title: 'Your environment is starting'",
    "'Please hang tight. We need to start your environment before executing writeback.'",
    "title: 'This block is running.'",
    "'When running entire documents, you cannot stop individual blocks.'",
    '<span>Refresh</span>',
    'placeholder={props.isEditable ? "Writeback (click to add a title)" : "Writeback"}',
  ].join('\n'));
  assert.match(wbIndex, /数据回写（点击添加标题）/);
  assert.match(wbIndex, /执行回写/);

  const wbControls = localizeNotebookChrome('/opt/briefer/apps/web/src/components/v2Editor/customBlocks/writeback/WritebackControls/index.tsx',
    '            General\n            Settings\n');
  assert.match(wbControls, /常规/);
  assert.match(wbControls, /设置/);

  const wbTarget = localizeNotebookChrome('/opt/briefer/apps/web/src/components/v2Editor/customBlocks/writeback/WritebackControls/WritebackTarget.tsx',
    'label="Target" placeholder="Select a data source"');
  assert.match(wbTarget, /label="目标数据源".*placeholder="选择数据源"/);

  const wbTable = localizeNotebookChrome('/opt/briefer/apps/web/src/components/v2Editor/customBlocks/writeback/WritebackControls/WritebackTableName.tsx',
    '        Table\nplaceholder="table_{{you_can_use_vars}}"');
  assert.match(wbTable, /目标表名.*表名（支持 \{\{变量名\}\}）/s);

  const wbDf = localizeNotebookChrome('/opt/briefer/apps/web/src/components/v2Editor/customBlocks/writeback/WritebackControls/WritebackDataframe.tsx',
    "label=\"Dataframe\" 'No dataframes' 'Select a dataframe'");
  assert.match(wbDf, /数据表 \(DataFrame\).*暂无可用数据表.*选择数据表/);

  const wbResult = localizeNotebookChrome('/opt/briefer/apps/web/src/components/v2Editor/customBlocks/writeback/WritebackResult/index.tsx',
    '<p>Run this block to write data.</p>');
  assert.match(wbResult, /运行此单元格以写入数据。/);

  const envVars = localizeNotebookChrome('/opt/briefer/apps/web/src/pages/workspaces/[workspaceId]/environments/current/variables.tsx', [
    "return 'Invalid name, must start with a letter or underscore and contain only letters, numbers, and underscores.'",
    'return "Duplicated name, you can\'t have two variables with the same name."',
    'return "Invalid name, can\'t be empty."',
    "alert('Something went wrong')",
    '                Environment variables',
    '                    New variable',
    "? 'Back' : 'Cancel'",
    '                  Save',
    '            Name',
    'placeholder="MY_VARIABLE_NAME"',
    '            Value',
    '',
  ].join('\n'));
  assert.match(envVars, /环境变量.*新增变量.*返回.*取消.*保存.*变量名.*变量值/s);
});

test('adaptMetricInsertionEditor, adaptMetricInsertionMenu, and localizeNotebookChrome compose cleanly', async () => {
  const plusSnippet = [
    "import { useCallback, useEffect, useRef } from 'react'",
    'interface Props {',
    '  onAddBlock: (type: BlockType) => void',
    '}',
    '        <span>Add block</span>',
    '{props.isEditable && (showOptions || props.alwaysOpen) && (',
    '          onAddBlock={addBlockHandler}',
    ')}',
    'interface BlockListProps {',
    '  onAddBlock: (type: BlockType) => void',
    '}',
    'function BlockList(props: BlockListProps) {',
    '    <div className="w-full absolute z-30 -translate-y-2">',
    '        <TriangleUp />',
    '      <div className="w-full bg-white py-1 rounded-md border border-gray-200 flex items-center justify-center divide-x divide-gray-200 shadow-lg">',
    '        <BlockSuggestion text="Text" />',
    '        <BlockSuggestion text="Query" />',
    '        <BlockSuggestion text="Visualization" />',
    '        <BlockSuggestion text="Pivot" />',
    '        {props.writebackEnabled && (',
    '        <BlockSuggestion text="Writeback" />',
    '        )}',
    '        <MultiBlockSuggestion text="Input" options={[{ text: \'Text\' }, { text: \'Dropdown\' }, { text: \'Date\' }]} />',
    '      </div>',
    '    </div>',
    '  )',
    '}',
    'function BlockSuggestion(props: BlockSuggestionProps) {',
    '<div id={props.id} className="w-full text-sm px-1 relative z-30">',
    '        onClick={onClick}',
    '}',
    'function MultiBlockSuggestion(props: MultiBlockSuggestionProps) {',
    '<Menu.Button className="w-full transition-colors transition-100 flex items-center justify-center gap-x-2 p-2 rounded-md text-gray-400 bg-white hover:bg-gray-100 hover:text-gray-700 relative">',
    'className="absolute z-40 right-0"',
    '}',
  ].join('\n');

  const plusAdapted = adaptMetricInsertionMenu(plusSnippet);
  assert.match(plusAdapted, /export function BlockList/);
  assert.match(plusAdapted, /TopbarMenuContext/);
  assert.match(plusAdapted, /notebook-block-menu--topbar/);
  assert.match(plusAdapted, /notebook-block-submenu/);
  assert.doesNotMatch(plusAdapted, /\|\| props\.isLast/);
  const plusZh = localizeNotebookChrome('/opt/briefer/apps/web/src/components/v2Editor/PlusButton.tsx', plusAdapted);
  assert.match(plusZh, /添加单元格.*文本.*查询.*可视化.*透视表.*指标卡.*数据回写.*输入.*下拉选项.*日期/s);

  const editorSnippet = [
    "import PlusButton from './PlusButton'",
    '  onAddBlock,',
    '  writebackEnabled,',
    '  onAddBlock: (type: BlockType, index: number) => void',
    '  onAddBlock: (type: BlockType, index: number) => void',
    '        onAddBlock={addBlockHandler}',
    '          onAddBlock={props.onAddBlock}',
    '          onAddBlock={props.onAddBlock}',
    '<span>Run tab</span><span>Run onwards</span><span>Duplicate tab</span><span>Delete tab</span>',
    '<div>Block group is empty</div><div>Block not found</div>',
    '  const onAddBlock = useCallback(() => {}, [])',
    '          onAddBlock={onAddBlock}',
    '    onAddBlock,',
    '    props.isEditable,',
    '                        onAddBlock={addBlockToBottom}',
    '  const lastUpdatedAt = useLastUpdatedAt(props.yDoc)',
    "      {props.role !== 'viewer' && props.userId && (",
    '        <RunAllV2',
    '          disabled={false}',
    '          yDoc={props.yDoc}',
    '          primary={props.isApp}',
    '          userId={props.userId}',
    '          executionQueue={props.executionQueue}',
    '        />',
    '      )}',
    "            <div className={!props.isPDF ? 'pt-12' : ''}>",
    '                        isLast',
    '                        alwaysOpen',
  ].join('\n');

  const editorAdapted = adaptMetricInsertionEditor(editorSnippet, './metric-insertion');
  assert.match(editorAdapted, /resolveTopBarInsertionIndex/);
  assert.match(editorAdapted, /data-testid="notebook-top-block-toolbar"/);
  assert.match(editorAdapted, /topbar=\{true\}/);
  assert.match(editorAdapted, /inline=\{true\}/);
  assert.match(editorAdapted, /requestAnimationFrame\(\(\) =>/);
  assert.match(editorAdapted, /pt-6/);
  assert.match(editorAdapted, /alwaysOpen=\{false\}/);
  const editorZh = localizeNotebookChrome('/opt/briefer/apps/web/src/components/v2Editor/index.tsx', editorAdapted);
  assert.match(editorZh, /运行标签页.*从此处向下运行.*复制标签页.*删除标签页/);

  if (existsSync('/tmp/bsrc/v2Editor/PlusButton.tsx') && existsSync('/tmp/bsrc/v2Editor/index.tsx')) {
    const realPlus = await readFile('/tmp/bsrc/v2Editor/PlusButton.tsx', 'utf8');
    const realEditor = await readFile('/tmp/bsrc/v2Editor/index.tsx', 'utf8');
    const realPlusZh = localizeNotebookChrome(
      '/opt/briefer/apps/web/src/components/v2Editor/PlusButton.tsx',
      adaptMetricInsertionMenu(realPlus)
    );
    const realEditorZh = localizeNotebookChrome(
      '/opt/briefer/apps/web/src/components/v2Editor/index.tsx',
      adaptMetricInsertionEditor(realEditor, './metric-insertion')
    );
    assert.match(realPlusZh, /notebook-block-menu--topbar/);
    assert.match(realEditorZh, /data-testid="notebook-top-block-toolbar"/);
  }
});
