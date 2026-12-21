'use strict';
// 设置 V2 正式版端到端 UI 验收：覆盖默认直开与 12 个正式子页、跨页搜索跳转、二级编辑与脏状态拦截、四端响应式布局。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const staticRoot = path.join(root, 'static');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 基础引导夹具：沿用既有保存守卫测试的字段，并补充 V2 子页需要的初始数据。
const bootstrapBase = {
  ok: true,
  authenticated: true,
  auth_required: false,
  default_workspace: '/workspace/demo',
  workspaces: [{ id: 'demo', name: '默认空间', path: '/workspace/demo' }],
  threads: [{ id: 'abcdef123456', title: '设置 V2 实验验收', engine: 'agy', model: 'gemini-4-neon', status: 'idle', running: false, workspace_dir: '/workspace/demo', updated_at: 1796650000, created_at: 1796640000 }],
  engines: [
    { id: 'agy', name: 'AGY', installed: true, logged_in: true, default_model: 'gemini-4-neon', preset_models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] },
    { id: 'codex', name: 'Codex', installed: true, logged_in: true, default_model: 'gpt-5-codex', preset_models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }] },
  ],
  engine_accounts: {
    agy: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
    codex: { active: 'default', items: [{ id: 'default', name: '默认账号' }] },
  },
  custom_providers: [
    { id: 'demo-provider', name: '演示渠道', protocol: 'openai', base_url: 'https://api.example.test/v1', models: [{ id: 'demo-model' }], default_model: 'demo-model' },
  ],
  exits: [
    { id: 'auto', name: '智能分流', short_name: '智能分流', mode: 'direct' },
    { id: 'office', name: '办公出口', mode: 'socks5', upstream_host: '127.0.0.1', upstream_port: 1080 },
  ],
  pc_hosts: [],
  pc_sessions_deferred: true,
  context_windows: {},
  active_runs: [],
  local_gateways: [],
  gateway_plugin_config: {},
  custom_exits: {},
  workbench_customization: {
    translate_mode: 'google',
    translate_provider: '',
    translate_model: '',
    translate_exit: '',
    admin_panel_url: 'https://admin.example.test',
    extra_skill_dirs: [],
    custom_pty_logins: [],
  },
  ui_prefs: {
    browser_notify: false,
    task_popup_notify: false,
    show_unauth_engines: false,
    show_local_gateways: false,
    lab_settings_v2: true,
  },
};

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

// 按既有夹具的最小帧格式向事件 WebSocket 发送快照。
function sendWs(socket, value) {
  const body = Buffer.from(JSON.stringify(value));
  const head = body.length < 126
    ? Buffer.from([129, body.length])
    : Buffer.from([129, 126, body.length >> 8, body.length & 255]);
  socket.write(Buffer.concat([head, body]));
}

// 本地随机端口 HTTP Mock：同时提供静态资源、V2 子页接口与事件 WebSocket。
async function startServer() {
  const posts = [];
  const requests = [];
  const sockets = new Set();

  let uiPrefs = { ...bootstrapBase.ui_prefs };
  let wc = { ...bootstrapBase.workbench_customization };
  let exits = bootstrapBase.exits.map(item => ({ ...item }));
  let localGateways = [];
  let gatewayPluginConfig = {};
  let modelMetadata = {};
  // 自定义定时任务（/api/dots）内存态：供新建、编辑、启停、立即运行与删除全链路验收。
  let dotsTasks = [];
  let dotsSeq = 1;
  const dotsSummary = () => ({
    total: dotsTasks.length,
    enabled: dotsTasks.filter(task => task.enabled).length,
    running: dotsTasks.filter(task => task.last_status === 'running').length,
    needs_confirm: dotsTasks.filter(task => task.last_status === 'needs_confirm').length,
  });
  const validateDotRequired = body => {
    for (const key of ['title', 'goal_prompt', 'schedule_kind', 'schedule_expr']) {
      if (!String(body?.[key] ?? '').trim()) return `缺少必填字段：${key}`;
    }
    if (!['cron', 'daily', 'interval', 'once'].includes(String(body.schedule_kind).trim().toLowerCase())) {
      return '不支持的调度类型';
    }
    return '';
  };
  const buildDotTask = (body, existing = null) => {
    const now = Math.floor(Date.now() / 1000);
    const enabled = body.enabled !== undefined ? Boolean(body.enabled) : (existing ? existing.enabled !== false : true);
    return {
      ...(existing || {}),
      id: existing?.id || ('dot_' + dotsSeq++),
      title: String(body.title ?? existing?.title ?? '').trim().slice(0, 80),
      goal_prompt: String(body.goal_prompt ?? existing?.goal_prompt ?? '').trim(),
      workspace_dir: String(body.workspace_dir ?? existing?.workspace_dir ?? '/workspace/demo'),
      schedule_kind: String(body.schedule_kind ?? existing?.schedule_kind ?? 'cron').trim().toLowerCase(),
      schedule_expr: String(body.schedule_expr ?? existing?.schedule_expr ?? '').trim(),
      engine: String(body.engine ?? existing?.engine ?? 'agy'),
      account_id: String(body.account_id ?? existing?.account_id ?? 'default'),
      permission_mode: String(body.permission_mode ?? existing?.permission_mode ?? 'delegate'),
      default_subagent: String(body.default_subagent ?? existing?.default_subagent ?? ''),
      notify_policy: String(body.notify_policy ?? existing?.notify_policy ?? 'important'),
      thread_mode: String(body.thread_mode ?? existing?.thread_mode ?? 'reuse'),
      quota_guard_pct: body.quota_guard_pct !== undefined ? body.quota_guard_pct : (existing?.quota_guard_pct ?? 90),
      enabled,
      next_run_at: enabled ? now + 3600 : 0,
      last_status: existing?.last_status || '',
      created_at: existing?.created_at || now,
      updated_at: now,
    };
  };
  const parseNaturalMock = text => {
    const raw = String(text || '').trim();
    if (!raw) return { ok: false, error: '调度描述不能为空' };
    let kind = 'cron';
    let expr = '0 8 * * *';
    let desc = '每天 08:00';
    if (/每周[五5]/.test(raw)) { expr = '0 18 * * 5'; desc = '每周五 18:00'; }
    else if (/工作日/.test(raw)) { expr = '30 9 * * 1-5'; desc = '工作日 09:30'; }
    else if (/每\s*(\d+)\s*分钟/.test(raw)) { kind = 'interval'; expr = String(Number(RegExp.$1) || 60); desc = `每 ${expr} 分钟（自当前时刻起算）`; }
    else if (/每天|每日/.test(raw)) {
      const half = /8\s*点半/.test(raw);
      const colon = raw.match(/(\d{1,2})[:：](\d{1,2})/);
      const point = raw.match(/(\d{1,2})\s*点/);
      let hour = 8, minute = half ? 30 : 0;
      if (colon) { hour = Number(colon[1]); minute = Number(colon[2]); }
      else if (point) { hour = Number(point[1]); }
      expr = `${minute} ${hour} * * *`;
      desc = `每天 ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    }
    const base = Math.floor(Date.now() / 1000);
    const nextRuns = [1, 2, 3].map(offset => ({
      ts: base + offset * 3600,
      iso: new Date((base + offset * 3600) * 1000).toISOString(),
      local_text: `12-22 ${String(8 + offset).padStart(2, '0')}:00`,
    }));
    return { ok: true, text: raw, schedule_kind: kind, schedule_expr: expr, human_desc: desc, timezone: 'Asia/Shanghai', next_runs: nextRuns };
  };
  const previewMock = body => {
    const kind = String(body?.schedule_kind || '').trim().toLowerCase();
    if (!['cron', 'daily', 'interval', 'once'].includes(kind)) return { ok: false, error: '不支持的调度类型' };
    let expr = '';
    if (kind === 'cron') expr = String(body?.cron_expr || '').trim();
    else if (kind === 'daily') expr = String(body?.daily_time || '').trim();
    else if (kind === 'interval') expr = String(body?.interval_minutes ?? '').trim();
    else expr = String(body?.run_at ?? '').trim();
    if (!expr) return { ok: false, error: '调度参数缺失' };
    const base = Math.floor(Date.now() / 1000);
    const nextRuns = [1, 2, 3].map(offset => ({
      ts: base + offset * 3600,
      iso: new Date((base + offset * 3600) * 1000).toISOString(),
      local_text: `12-22 ${String(9 + offset).padStart(2, '0')}:00`,
    }));
    const desc = kind === 'cron' ? `Cron 调度 ${expr}` : kind === 'daily' ? `每天 ${expr}` : kind === 'interval' ? `每 ${expr} 分钟（自当前时刻起算）` : `单次运行 · ${expr}`;
    return { ok: true, schedule_kind: kind, schedule_expr: expr, human_desc: desc, timezone: 'Asia/Shanghai', next_runs: nextRuns };
  };

  let assistants = [
    {
      id: 'explorer', name: '探索者', icon: 'compass', description: '快速梳理代码库结构与调用关系。',
      system_prompt: '你是代码库探索助手，优先给出关键文件与证据。', default_skills: ['docx-writer'],
      recommended_mode: 'cowork', builtin: true, readonly: true, created_at: 1796600000, updated_at: 1796600000,
    },
    {
      id: 'reviewer', name: '代码审查', icon: 'shield-check', description: '聚焦风险、回归与测试缺口。',
      system_prompt: '你是严格的代码审查助手，指出可复现的问题。', default_skills: [],
      recommended_mode: 'review', builtin: true, readonly: true, created_at: 1796600000, updated_at: 1796600000,
    },
    {
      id: 'custom_note', name: '我的笔记助手', icon: 'notebook-pen', description: '整理会议纪要与待办事项。',
      system_prompt: '你是笔记整理助手。', default_skills: ['my-notes'],
      recommended_mode: 'docs', builtin: false, readonly: false, created_at: 1796610000, updated_at: 1796610000,
    },
  ];

  let skills = [
    {
      layer: 'builtin', id: 'docx-writer', slug: 'docx-writer', name: 'Word 文档', source: '内置',
      description: '生成与编辑 Word 文档。', tags: ['文档'], path: '/data/apps/crewdeck-hub/skills/builtin/docx-writer/SKILL.md',
      readonly: true, builtin: true, summary: '生成与编辑 Word 文档。',
    },
    {
      layer: 'builtin', id: 'mermaid-diagram', slug: 'mermaid-diagram', name: 'Mermaid 图表', source: '内置',
      description: '绘制流程图与时序图。', tags: ['图表'], path: '/data/apps/crewdeck-hub/skills/builtin/mermaid-diagram/SKILL.md',
      readonly: true, builtin: true, summary: '绘制流程图与时序图。',
    },
    {
      layer: 'custom', id: 'my-notes', slug: 'my-notes', name: '我的笔记技能', source: '自定义',
      description: '把会议内容整理成结构化笔记。', tags: ['笔记', '整理'], path: '/home/demo/.agents/skills/my-notes/SKILL.md',
      readonly: false, builtin: false, summary: '把会议内容整理成结构化笔记。', file_count: 2, synced_targets: ['codex'],
    },
  ];

  let mcpServers = [
    {
      id: 'filesystem', name: '本地文件系统', transport: 'stdio', command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace/demo'], url: '',
      headers: {}, env: {}, enabled: true, targets: ['codex', 'claude'],
      description: '安全访问当前工作区文件。', created_at: 1796600000, updated_at: 1796600000,
    },
  ];

  let relays = [];

  const skillTargetIds = ['agy', 'codex', 'droid', 'pi', 'claude', 'gemini', 'kimi', 'workbuddy'];
  const targetLabels = {
    agy: 'AGY', codex: 'Codex', droid: 'Droid', pi: 'Pi',
    claude: 'Claude Code', gemini: 'Gemini CLI', kimi: 'Kimi Code', workbuddy: 'WorkBuddy',
  };
  const skillTargets = () => skillTargetIds.map(id => ({
    id, label: targetLabels[id], installed: ['codex', 'claude'].includes(id),
    skill_dirs: [`/home/demo/.${id}/skills`],
  }));
  const mcpTargets = () => skillTargetIds.map(id => ({
    id, label: targetLabels[id], config_path: `/home/demo/.${id}/mcp.json`,
    installed: ['codex', 'claude'].includes(id), config_exists: false,
  }));

  const buildBootstrap = () => ({
    ...bootstrapBase,
    exits: exits.map(item => ({ ...item })),
    local_gateways: localGateways.map(item => ({ ...item })),
    gateway_plugin_config: { ...gatewayPluginConfig },
    workbench_customization: { ...wc },
    ui_prefs: { ...uiPrefs },
  });

  const buildPlugins = () => {
    const installed = [{
      id: 'superpowers', name: 'Superpowers', description: '面向复杂开发任务的工作流与技能增强。',
      engine: 'agy', installed: true, enabled: true, version: '1.2.0', scope: 'global',
      path: '/home/demo/.gemini/config/plugins/superpowers', source: 'superpowers',
      tags: ['工作流', '技能'], targets: ['agy'], install_target: 'superpowers',
    }];
    const curated = [{
      id: 'superpowers', name: 'Superpowers', description: '面向复杂开发任务的工作流与技能增强。',
      source: 'superpowers', tags: ['工作流', '技能'], scope: 'curated',
      install_target: 'superpowers', target: 'superpowers', engine: 'agy', installed: true,
    }, {
      id: 'agy-fast-io', name: 'Antigravity Fast IO', description: '提升原生工具输入输出与响应效率。',
      source: 'agy-fast-io', tags: ['性能'], scope: 'curated',
      install_target: 'agy-fast-io', target: 'agy-fast-io', engine: 'agy', installed: false,
    }];
    return {
      engines: {
        agy: { available: true, plugins: installed },
        codex: { available: true, plugins: [] },
        pi: { available: true, plugins: [] },
      },
      plugins: installed,
      curated,
      sync_status: { agy_accounts: 1, in_sync: true, missing_map: {} },
    };
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (body, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const readBody = () => new Promise(resolve => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); }
      });
    });

    try {
      if (req.method === 'POST') {
        const body = await readBody();
        posts.push({ path: url.pathname, body });
        requests.push({ method: 'POST', path: url.pathname, body });

        if (url.pathname === '/api/im/config') {
          assert.ok(!(body && body.feishu && body.feishu.feishu), 'IM 配置不得双层嵌套 feishu');
          return json({ ok: true });
        }
        if (url.pathname === '/api/settings/workbench-customization') {
          wc = { ...wc, ...(body && typeof body === 'object' ? body : {}) };
          return json({ ok: true, workbench_customization: { ...wc } });
        }
        if (url.pathname === '/api/ui-prefs') {
          const raw = body && typeof body === 'object' ? body : {};
          const patch = raw.ui_prefs && typeof raw.ui_prefs === 'object' ? raw.ui_prefs : raw;
          const removeKeys = Array.isArray(raw.remove_keys) ? raw.remove_keys : [];
          for (const key of removeKeys) delete uiPrefs[key];
          const next = { ...patch };
          delete next.remove_keys;
          delete next.ui_prefs;
          uiPrefs = { ...uiPrefs, ...next };
          return json({ ok: true, ui_prefs: { ...uiPrefs } });
        }
        if (url.pathname === '/api/push/config') return json({ ok: true });
        if (url.pathname === '/api/assistants') {
          const raw = body && typeof body === 'object' ? body : {};
          let id = String(raw.id || '').trim();
          const isBuiltin = candidate => assistants.some(item => item.id === candidate && item.builtin);
          if (!id || isBuiltin(id)) {
            const base = (id || String(raw.name || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'custom-role');
            let candidate = base.includes('custom') ? base : base + '-copy';
            while (assistants.some(item => item.id === candidate)) candidate = candidate + '-' + Math.random().toString(36).slice(2, 5);
            id = candidate;
          }
          const index = assistants.findIndex(item => item.id === id);
          const old = index >= 0 ? assistants[index] : {};
          const entry = {
            id,
            name: String(raw.name || old.name || id).trim(),
            icon: String(raw.icon || old.icon || 'sparkles'),
            description: String(raw.description ?? old.description ?? '').trim(),
            system_prompt: String(raw.system_prompt ?? old.system_prompt ?? '').trim(),
            default_skills: Array.isArray(raw.default_skills) ? raw.default_skills : (Array.isArray(old.default_skills) ? old.default_skills : []),
            recommended_mode: String(raw.recommended_mode || old.recommended_mode || 'cowork'),
            builtin: false,
            readonly: false,
            created_at: old.created_at || Math.floor(Date.now() / 1000),
            updated_at: Math.floor(Date.now() / 1000),
          };
          if (index >= 0) assistants[index] = entry; else assistants.push(entry);
          return json(entry);
        }
        if (url.pathname === '/api/skills/custom') {
          const raw = body && typeof body === 'object' ? body : {};
          const slug = String(raw.slug || raw.id || '').trim() || ('custom-' + Date.now().toString(36));
          const content = String(raw.body ?? raw.content ?? '');
          const entry = {
            layer: 'custom', id: slug, slug, name: String(raw.name || slug).trim(), source: '自定义',
            description: String(raw.description || '').trim(), tags: Array.isArray(raw.tags) ? raw.tags : [],
            path: `/home/demo/.agents/skills/${slug}/SKILL.md`, readonly: false, builtin: false,
            summary: content.slice(0, 120), file_count: 1, synced_targets: Array.isArray(raw.sync_targets) ? raw.sync_targets : [],
            body: content, content,
          };
          const index = skills.findIndex(item => item.layer === 'custom' && (item.slug === slug || item.id === slug));
          if (index >= 0) skills[index] = { ...skills[index], ...entry }; else skills.push(entry);
          return json({ ...entry, links: {} });
        }
        if (url.pathname.startsWith('/api/skills/custom/') && url.pathname.endsWith('/sync')) {
          return json({ ok: true, targets: Array.isArray(body?.targets) ? body.targets : [], links: {} });
        }
        if (url.pathname === '/api/mcp/servers') {
          const raw = body && typeof body === 'object' ? body : {};
          const id = String(raw.id || '').trim() || ('mcp-' + Date.now().toString(36));
          const index = mcpServers.findIndex(item => item.id === id);
          const old = index >= 0 ? mcpServers[index] : {};
          const entry = {
            id, name: String(raw.name || old.name || id).trim(),
            transport: String(raw.transport || old.transport || 'stdio'),
            command: String(raw.command ?? old.command ?? ''), args: Array.isArray(raw.args) ? raw.args : (old.args || []),
            url: String(raw.url ?? old.url ?? ''), headers: raw.headers || old.headers || {}, env: raw.env || old.env || {},
            enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : (old.enabled !== false),
            targets: Array.isArray(raw.targets) ? raw.targets : (old.targets || []),
            description: String(raw.description ?? old.description ?? ''),
            created_at: old.created_at || Math.floor(Date.now() / 1000), updated_at: Math.floor(Date.now() / 1000),
          };
          if (index >= 0) mcpServers[index] = entry; else mcpServers.push(entry);
          return json(entry);
        }
        if (url.pathname === '/api/settings/exits') {
          const raw = body && typeof body === 'object' ? body : {};
          if (raw.id) {
            exits = [...exits.filter(item => item.id !== raw.id), { ...raw, name: raw.name || raw.id, mode: raw.mode || 'socks5' }];
          }
          return json({ ok: true, exits: exits.map(item => ({ ...item })), custom_exits: {} });
        }
        if (url.pathname === '/api/settings/model-metadata') {
          const raw = body && typeof body === 'object' ? body : {};
          if (raw.model_id) modelMetadata = { ...modelMetadata, [raw.model_id]: raw };
          return json({ ok: true, overrides: { ...modelMetadata }, context_windows: {}, model_pricing: {} });
        }
        if (url.pathname === '/api/settings/local-gateways') {
          const raw = body && typeof body === 'object' ? body : {};
          if (Array.isArray(raw.local_gateways)) localGateways = raw.local_gateways.map(item => ({ ...item }));
          if (raw.gateway_plugin_config && typeof raw.gateway_plugin_config === 'object') {
            gatewayPluginConfig = { ...gatewayPluginConfig, ...raw.gateway_plugin_config };
          }
          return json({ ok: true, local_gateways: localGateways.map(item => ({ ...item })), gateway_plugin_config: { ...gatewayPluginConfig } });
        }
        if (url.pathname === '/api/relays') {
          const raw = body && typeof body === 'object' ? body : {};
          const relay = { id: 'relay_' + Date.now().toString(36), status: 'waiting', ...raw };
          relays.push(relay);
          return json({ ok: true, relay, target_thread: bootstrapBase.threads[0] });
        }
        if (url.pathname === '/api/cron/parse-natural') {
          return json(parseNaturalMock(body?.text));
        }
        if (url.pathname === '/api/cron/preview') {
          const result = previewMock(body);
          return json(result, result.ok ? 200 : 400);
        }
        if (url.pathname === '/api/dots') {
          const raw = body && typeof body === 'object' ? body : {};
          const invalid = validateDotRequired(raw);
          if (invalid) return json({ ok: false, error: invalid }, 400);
          const task = buildDotTask(raw);
          dotsTasks.push(task);
          return json({ ok: true, task: { ...task }, summary: dotsSummary() });
        }
        if (/^\/api\/dots\/[^/]+\/run-now$/.test(url.pathname)) {
          const id = decodeURIComponent(url.pathname.split('/')[3]);
          const task = dotsTasks.find(item => item.id === id);
          if (!task) return json({ ok: false, error: '常驻任务不存在' }, 404);
          task.last_status = 'running';
          task.updated_at = Math.floor(Date.now() / 1000);
          return json({ ok: true, task: { ...task }, summary: dotsSummary() });
        }
        return json({ ok: true });
      }

      if (req.method === 'PATCH') {
        const body = await readBody();
        requests.push({ method: 'PATCH', path: url.pathname, body });
        if (/^\/api\/dots\/[^/]+$/.test(url.pathname)) {
          const id = decodeURIComponent(url.pathname.slice('/api/dots/'.length));
          const existing = dotsTasks.find(item => item.id === id);
          if (!existing) return json({ ok: false, error: '常驻任务不存在' }, 404);
          const merged = { ...existing, ...(body && typeof body === 'object' ? body : {}) };
          const invalid = validateDotRequired(merged);
          if (invalid) return json({ ok: false, error: invalid }, 400);
          const next = buildDotTask(merged, existing);
          Object.assign(existing, next);
          return json({ ok: true, task: { ...existing }, summary: dotsSummary() });
        }
        return json({ ok: true });
      }

      if (req.method === 'DELETE') {
        requests.push({ method: 'DELETE', path: url.pathname, body: {} });
        if (url.pathname.startsWith('/api/assistants/')) {
          const id = decodeURIComponent(url.pathname.slice('/api/assistants/'.length));
          assistants = assistants.filter(item => item.builtin || item.id !== id);
          return json({ ok: true });
        }
        if (url.pathname.startsWith('/api/skills/custom/')) {
          const slug = decodeURIComponent(url.pathname.slice('/api/skills/custom/'.length));
          skills = skills.filter(item => !(item.layer === 'custom' && (item.slug === slug || item.id === slug)));
          return json({ ok: true });
        }
        if (url.pathname.startsWith('/api/mcp/servers/')) {
          const id = decodeURIComponent(url.pathname.slice('/api/mcp/servers/'.length));
          mcpServers = mcpServers.filter(item => item.id !== id);
          return json({ ok: true });
        }
        if (/^\/api\/dots\/[^/]+$/.test(url.pathname)) {
          const id = decodeURIComponent(url.pathname.slice('/api/dots/'.length));
          const index = dotsTasks.findIndex(item => item.id === id);
          if (index < 0) return json({ ok: false, error: '常驻任务不存在' }, 404);
          dotsTasks.splice(index, 1);
          return json({ ok: true, summary: dotsSummary() });
        }
        return json({ ok: true });
      }

      // 以下为 GET 路由。
      if (url.pathname === '/api/bootstrap') return json(buildBootstrap());
      if (url.pathname === '/api/auth/status') {
        return json({ access_mode: 'private', has_password: false, username: 'admin', min_password_len: 8, can_disable_password: true, unlocked: true });
      }
      if (url.pathname === '/api/ui-prefs') return json({ ok: true, ui_prefs: { ...uiPrefs } });
      if (url.pathname === '/api/push/config') return json({ ok: true });
      if (url.pathname === '/api/im/config') {
        return json({ ok: true, config: { defaults: { engine: 'auto', workspace_dir: '/workspace/demo', permission_mode: 'auto' }, channels: {} }, status: {} });
      }
      if (url.pathname === '/api/client/releases') return json({ platforms: {} });
      if (url.pathname === '/api/client/config') {
        return json({ github_repo: 'tailaihq/tail-ai', mirror_mode: 'github_mirror', auto_sync_assets: true, ios_testflight_url: '', harmony_store_url: '' });
      }
      if (url.pathname === '/api/settings/workbench-customization') {
        return json({ ok: true, workbench_customization: { ...wc } });
      }
      if (url.pathname === '/api/settings/exits') {
        return json({ ok: true, exits: exits.map(item => ({ ...item })), custom_exits: {} });
      }
      if (url.pathname === '/api/settings/model-metadata') {
        return json({ ok: true, overrides: { ...modelMetadata }, context_windows: {}, model_pricing: {} });
      }
      if (url.pathname === '/api/settings/local-gateways') {
        return json({ ok: true, local_gateways: localGateways.map(item => ({ ...item })), gateway_plugin_config: { ...gatewayPluginConfig } });
      }
      if (url.pathname === '/api/assistants') return json({ assistants: assistants.map(item => ({ ...item })) });
      if (url.pathname === '/api/skills/targets') return json({ targets: skillTargets() });
      if (url.pathname === '/api/skills') return json({ skills: skills.map(item => ({ ...item })) });
      if (url.pathname.startsWith('/api/skills/')) {
        const slug = decodeURIComponent(url.pathname.slice('/api/skills/'.length));
        const skill = skills.find(item => item.slug === slug || item.id === slug);
        if (!skill) return json({ ok: false, detail: '技能不存在' }, 404);
        const body = skill.body ?? skill.summary ?? skill.description ?? '';
        return json({
          ...skill,
          body,
          content: body,
          files: [{ name: 'SKILL.md', path: skill.path, content: body }],
        });
      }
      if (url.pathname === '/api/mcp/servers') {
        return json({
          targets: [...skillTargetIds],
          target_labels: { ...targetLabels },
          servers: mcpServers.map(item => ({ ...item })),
        });
      }
      if (url.pathname === '/api/mcp/targets') return json({ targets: mcpTargets() });
      if (url.pathname === '/api/plugins') return json(buildPlugins());
      if (url.pathname === '/api/relays') return json({ relays: relays.map(item => ({ ...item })), titles: {} });
      if (url.pathname === '/api/dots') return json({ ok: true, tasks: dotsTasks.map(item => ({ ...item })), summary: dotsSummary() });
      if (url.pathname.startsWith('/api/threads/')) {
        return json({ thread: bootstrapBase.threads[0], messages: [], has_more_messages: false, queued_prompts: [] });
      }
      if (url.pathname === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': mime['.html'] });
        return res.end(fs.readFileSync(path.join(staticRoot, 'index.html')));
      }
      if (url.pathname.startsWith('/static/')) {
        const file = path.resolve(staticRoot, '.' + url.pathname.slice('/static'.length));
        if (file.startsWith(staticRoot + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
          res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
          return res.end(fs.readFileSync(file));
        }
      }
      if (url.pathname.startsWith('/api/')) return json({ ok: true });
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
    } catch (error) {
      if (!res.headersSent) {
        try { json({ ok: false, error: error?.message || String(error) }, 500); } catch {}
      } else {
        try { res.end(); } catch {}
      }
    }
  });

  server.on('upgrade', (req, socket) => {
    if (new URL(req.url, 'http://127.0.0.1').pathname !== '/ws/events') return socket.destroy();
    const key = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    sockets.add(socket);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
    socket.on('data', data => { if ((data[0] & 15) === 8) socket.end(Buffer.from([136, 2, 3, 232])); });
    sendWs(socket, { type: 'events_snapshot', threads: bootstrapBase.threads, context_windows: {} });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    port: server.address().port,
    posts,
    requests,
    close() {
      for (const socket of sockets) { try { socket.destroy(); } catch {} }
      try { server.closeAllConnections?.(); } catch {}
      return new Promise(resolve => {
        try { server.close(() => resolve()); } catch { resolve(); }
      });
    },
  };
}

// 按既有测试顺序查找可用的无头 Chromium 可执行文件。
function findChromium() {
  return [
    process.env.CHROMIUM_BIN,
    process.env.TAILAI_CHROMIUM,
    '/tmp/chromium',
    '/data/apps/tail-ai-hub/home/.cache/ms-playwright/chromium-1179/chrome-linux/chrome',  // privacy-audit: ignore
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ].find(file => file && fs.existsSync(file));
}

// 终止 Chromium 进程组，避免渲染子进程残留成孤儿。
function killChild(child) {
  if (!child) return;
  try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch {}
  try { child.kill('SIGKILL'); } catch {}
}

// 启动无头 Chromium 并建立 CDP WebSocket 客户端，返回独立可清理的句柄。
async function launchChromium() {
  const binary = findChromium();
  assert.ok(binary, '未找到 Chromium 可执行文件');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crewdeck-settings-v2-'));
  let child = null;
  let ws = null;
  try {
    child = spawn(binary, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-proxy-server', '--remote-debugging-port=0',
      '--user-data-dir=' + profile, 'about:blank',
    ], { stdio: 'ignore', detached: process.platform !== 'win32' });

    let port;
    for (let i = 0; i < 150 && !port; i++, await sleep(40)) {
      const file = path.join(profile, 'DevToolsActivePort');
      if (fs.existsSync(file)) port = Number(fs.readFileSync(file, 'utf8').split('\n')[0]);
    }
    assert.ok(port, 'Chromium 调试端口启动超时');

    const tabs = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json());
    const page = tabs.find(tab => tab.type === 'page');
    assert.ok(page?.webSocketDebuggerUrl, '未找到可用的页面调试目标');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let serial = 0;
    const pending = new Map();
    const errors = [];
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method === 'Runtime.exceptionThrown') {
        errors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || 'pageerror');
      }
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
      }
      if (message.id && pending.has(message.id)) {
        const callbacks = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) callbacks.reject(new Error(message.error.message));
        else callbacks.resolve(message.result);
      }
    });

    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++serial;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

    const evalJs = async expression => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || expression);
      }
      return result.result.value;
    };

    const waitFor = async (expression, label, timeout = 8000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (await evalJs(expression)) return;
        await sleep(50);
      }
      throw new Error(`等待超时：${label}`);
    };

    // 优先点击可见匹配项；若控件位于折叠块内则先展开祖先折叠块再点击。
    const click = async selector => {
      const point = await evalJs(`(() => {
        const selector = ${JSON.stringify(selector)};
        const list = Array.from(document.querySelectorAll(selector));
        if (!list.length) throw new Error('缺少元素 ' + selector);
        const visible = el => {
          const style = getComputedStyle(el), rect = el.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        };
        let element = list.find(visible);
        if (!element) {
          element = list[0];
          let fold = element.closest('details');
          while (fold) {
            fold.open = true;
            const parent = fold.parentElement;
            fold = parent ? parent.closest('details') : null;
          }
        }
        element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        const rect = element.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      })()`);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Network.setCacheDisabled', { cacheDisabled: true });

    const cdp = {
      send, evalJs, waitFor, click, errors,
      close() { try { ws.close(); } catch {} },
    };
    return { cdp, child, profile };
  } catch (error) {
    try { if (ws) ws.close(); } catch {}
    try { killChild(child); } catch {}
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
    throw error;
  }
}

// 元素可见性表达式：同时要求未隐藏、有布局尺寸且未被样式隐藏。
function visibleExpression(selector) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const style = getComputedStyle(el), rect = el.getBoundingClientRect();
    return !el.hidden && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  })()`;
}

// 轮询 Node 侧条件，用于等待服务端收到指定请求等跨进程状态。
async function waitUntil(check, label, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await sleep(60);
  }
  throw new Error(`等待超时：${label}`);
}

// 稳定的「打开设置」入口：直接触发侧栏按钮并等待弹窗打开且停在默认 general 页。
async function openSettings(cdp) {
  await cdp.evalJs(`document.getElementById('sideSettingsBtn').click()`);
  await cdp.waitFor(`document.getElementById('sheetOverlay')?.hidden === false && document.getElementById('settingsPane')?.dataset.tab === 'general'`, '设置弹窗打开且停在 general');
}

// 用例 1：正式版默认直开新版双栏设置，校验无实验室入口/无作用域头/无角色预留位与 12 个正式导航项。
async function runCase1LabToggle(cdp) {
  await openSettings(cdp);
  const structure = await cdp.evalJs(`(() => {
    const panel = document.getElementById('sheetPanel');
    const pref = document.querySelector('[data-v2-domain="preferences"]');
    const runtime = document.querySelector('[data-v2-domain="runtime"]');
    const readTabs = root => Array.from(root?.querySelectorAll('.v2-nav-item[data-v2-tab]') || []).map(el => el.dataset.v2Tab);
    const allTabs = Array.from(document.querySelectorAll('.v2-nav-item[data-v2-tab]')).map(el => el.dataset.v2Tab);
    const railGroupTitles = Array.from(document.querySelectorAll('.settings-rail-group-title')).map(el => (el.textContent || '').trim());
    return {
      hasSettings: Boolean(panel?.classList.contains('is-settings')),
      hasV2: Boolean(panel?.classList.contains('is-settings-v2')),
      prefTabs: readTabs(pref),
      runtimeTabs: readTabs(runtime),
      allTabs,
      railGroupTitles,
      scopeBarExists: Boolean(document.querySelector('.settings-v2-scope-bar')),
      rolesTabExists: Boolean(document.querySelector('[data-v2-tab="roles"]')),
      labToggleExists: Boolean(document.querySelector('[data-toggle-settings-v2]')),
      labCardExists: Boolean(document.querySelector('.settings-lab-entry-card, .v2-lab-card')),
      legacyEntryText: /实验室预览|测试版/.test(panel?.textContent || ''),
      oldTabCount: document.querySelectorAll('[data-settings-tab]').length,
    };
  })()`);

  assert.ok(structure.hasSettings, '设置弹窗应带 is-settings 类');
  assert.equal(structure.hasV2, true, '正式版默认应直接启用 is-settings-v2，无需点击实验室开关');
  assert.equal(structure.scopeBarExists, false, '不应渲染 .settings-v2-scope-bar 作用域条');
  assert.equal(structure.rolesTabExists, false, '不应渲染已隐藏的 roles 子页导航');
  assert.equal(structure.labToggleExists, false, '不应存在 [data-toggle-settings-v2] 实验室开关');
  assert.equal(structure.labCardExists, false, '不应存在实验室预览/测试版入口卡片');
  assert.equal(structure.legacyEntryText, false, '设置面板内不应出现实验室预览或测试版入口文案');
  assert.deepEqual(
    structure.prefTabs,
    ['general', 'appearance', 'dialog', 'notify', 'shortcuts', 'security'],
    '上半区 preferences 应包含 6 个正式偏好子页且顺序正确',
  );
  assert.deepEqual(
    structure.runtimeTabs,
    ['agents', 'model_api', 'extensions', 'workflows', 'bots', 'network_local'],
    '下半区 runtime 应包含 6 个正式运行类子页且顺序正确',
  );
  assert.equal(structure.allTabs.length, 12, 'V2 导航项总数应为 12');
  assert.equal(new Set(structure.allTabs).size, 12, '12 个 V2 导航项不应重复');
  assert.deepEqual(
    structure.railGroupTitles,
    ['界面与偏好', '模型、扩展与连接'],
    '左栏两个 .settings-rail-group-title 应分别为「界面与偏好」与「模型、扩展与连接」',
  );
}

// 用例 2：逐页切换 12 个正式子页，校验标题、存储路径说明、只读克隆按钮与新标签页外链契约。
async function runCase2NavigationAndContracts(cdp) {
  const tabs = [
    'general', 'appearance', 'dialog', 'notify', 'shortcuts', 'security',
    'agents', 'model_api', 'extensions', 'workflows', 'bots', 'network_local',
  ];
  const expectedTitles = {
    general: '工作台',
    appearance: '外观',
    dialog: '对话与思考',
    notify: '提醒与推送',
    shortcuts: '快捷键',
    security: '安全与客户端',
    agents: '引擎与账号',
    model_api: 'API 与网关',
    extensions: '技能与 MCP',
    workflows: '定时与接力',
    bots: 'IM 机器人',
    network_local: '连接与代理',
  };
  const externalLinks = [];

  for (const tab of tabs) {
    await cdp.click(`.v2-nav-item[data-v2-tab="${tab}"]`);
    await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === ${JSON.stringify(tab)}`, `V2 子页 ${tab} 切换`);
    await cdp.waitFor(`Boolean((document.querySelector('#settingsPane .v2-pane-header h3') || document.querySelector('.v2-pane-header h3'))?.textContent.trim())`, `V2 子页 ${tab} 标题渲染`);
    const heading = await cdp.evalJs(`(document.querySelector('#settingsPane .v2-pane-header h3') || document.querySelector('.v2-pane-header h3'))?.textContent.trim() || ''`);
    assert.equal(heading, expectedTitles[tab], `V2 子页 ${tab} 标题应为「${expectedTitles[tab]}」`);

    if (tab === 'general') {
      const generalCheck = await cdp.evalJs(`(() => {
        const pane = document.getElementById('settingsPane');
        return {
          text: (pane?.textContent || ''),
          hasLanPairingCard: Boolean(pane?.querySelector('#lanPairingCard')),
          hasLanPairingAnchor: Boolean(pane?.querySelector('[data-v2-anchor="lan_pairing"]')),
        };
      })()`);
      assert.ok(generalCheck.text.includes('外链、技能目录与子代理别名'), '工作台页应包含「外链、技能目录与子代理别名」卡片');
      assert.equal(generalCheck.hasLanPairingCard, false, '工作台页不应重复渲染 #lanPairingCard 手机扫码接力卡片');
      assert.equal(generalCheck.hasLanPairingAnchor, false, '工作台页不应存在 [data-v2-anchor="lan_pairing"] 锚点');
    }
    if (tab === 'dialog') {
      const dialogCheck = await cdp.evalJs(`(() => {
        const pane = document.getElementById('settingsPane');
        return {
          hasEnter: Boolean(pane?.querySelector('[data-v2-anchor="enter"]')),
          hasSendNext: Boolean(pane?.querySelector('[data-v2-anchor="send_next_mode"]')),
        };
      })()`);
      assert.equal(dialogCheck.hasEnter, true, '对话与思考页应存在 [data-v2-anchor="enter"] 发送方式设置');
      assert.equal(dialogCheck.hasSendNext, true, '对话与思考页应存在 [data-v2-anchor="send_next_mode"] 待办发送后切换设置');
    }
    if (tab === 'shortcuts') {
      const shortcutsCheck = await cdp.evalJs(`(() => {
        const pane = document.getElementById('settingsPane');
        return {
          hasEnter: Boolean(pane?.querySelector('[data-v2-anchor="enter"]')),
          hasSendNext: Boolean(pane?.querySelector('[data-v2-anchor="send_next_mode"]')),
          hasCheatsheet: Boolean(pane?.querySelector('[data-v2-anchor="shortcuts_cheatsheet"]')),
        };
      })()`);
      assert.equal(shortcutsCheck.hasEnter, false, '快捷键页不应再包含 [data-v2-anchor="enter"]');
      assert.equal(shortcutsCheck.hasSendNext, false, '快捷键页不应再包含 [data-v2-anchor="send_next_mode"]');
      assert.equal(shortcutsCheck.hasCheatsheet, true, '快捷键页应保留 [data-v2-anchor="shortcuts_cheatsheet"] 速查分组');
    }

    if (tab === 'extensions' || tab === 'model_api') {
      const label = tab === 'extensions' ? '扩展' : '模型 API';
      await cdp.waitFor(`Boolean(document.querySelector('#settingsPane .v2-storage-path-note') || document.querySelector('.v2-storage-path-note'))`, `${label}页出现存储路径说明`);
      await cdp.waitFor(`document.querySelectorAll('#settingsPane .v2-entity-card, .v2-entity-card').length > 0`, `${label}页出现实体卡片`);
      if (tab === 'extensions') {
        await cdp.waitFor(`document.querySelectorAll('#settingsPane [data-v2-skill-clone], [data-v2-skill-clone]').length > 0`, '扩展页出现内置只读 Skill 复制按钮');
      }

      const detail = await cdp.evalJs(`(() => {
        const pane = document.getElementById('settingsPane') || document;
        const note = pane.querySelector('.v2-storage-path-note') || document.querySelector('.v2-storage-path-note');
        const paneCards = Array.from(pane.querySelectorAll('.v2-entity-card'));
        const cards = paneCards.length ? paneCards : Array.from(document.querySelectorAll('.v2-entity-card'));
        const cloneSelector = '[data-v2-skill-clone]';
        const paneClones = Array.from(pane.querySelectorAll(cloneSelector));
        const cloneButtons = paneClones.length ? paneClones : Array.from(document.querySelectorAll(cloneSelector));
        const noteStyle = note ? getComputedStyle(note) : null;
        const noteRect = note ? note.getBoundingClientRect() : null;
        const cardClone = cards.some(card => Boolean(card.querySelector(cloneSelector)));
        const readonlyClone = cloneButtons.some(button => {
          const card = button.closest('.v2-entity-card');
          if (!card) return false;
          const text = card.textContent || '';
          const className = card.className || '';
          const hasFlag = card.hasAttribute('data-builtin') || card.hasAttribute('data-readonly') || /builtin|readonly|locked/i.test(className);
          return hasFlag || /内置|只读/.test(text);
        });
        const cloneTextOk = cloneButtons.some(button => {
          const text = [button.textContent || '', button.getAttribute('aria-label') || '', button.title || ''].join(' ');
          return /复制/.test(text);
        });
        return {
          noteText: (note?.textContent || '').trim(),
          noteVisible: Boolean(note && noteStyle && noteStyle.display !== 'none' && noteStyle.visibility !== 'hidden' && noteRect.width > 0 && noteRect.height > 0),
          cardCount: cards.length,
          cloneCount: cloneButtons.length,
          cardClone,
          readonlyClone,
          cloneTextOk,
        };
      })()`);

      assert.ok(detail.noteText.length > 0, `${label}页存储路径说明不应为空`);
      assert.ok(detail.noteVisible, `${label}页 .v2-storage-path-note 应可见`);
      assert.ok(detail.cardCount > 0, `${label}页应渲染 .v2-entity-card 列表卡片`);
      if (tab === 'extensions') {
        assert.ok(detail.cloneCount > 0, '扩展页应存在 [data-v2-skill-clone] 复制按钮');
        assert.ok(detail.cardClone, '扩展页复制按钮应位于 .v2-entity-card 卡片内');
        assert.ok(detail.cloneTextOk, '扩展页只读项复制按钮应体现「复制」语义');
        assert.ok(detail.readonlyClone, '扩展页内置只读 Skill 应提供「复制为自定义」按钮');
      }
    }

    // 给异步数据加载留出短暂稳定时间，再收集当前页全部非锚点/非脚本外链。
    await sleep(120);
    const links = await cdp.evalJs(`(() => Array.from(document.querySelectorAll('#sheetPanel a[href]'))
      .filter(link => !link.closest('.v2-nav-item') && !link.closest('.settings-v2-rail'))
      .map(link => ({
        href: (link.getAttribute('href') || '').trim(),
        target: (link.getAttribute('target') || '').trim(),
        rel: (link.getAttribute('rel') || '').trim(),
        text: (link.textContent || '').trim().slice(0, 40),
      })))()`);
    for (const link of links) {
      if (!link.href || /^[#?]/.test(link.href) || /^(javascript|mailto|tel):/i.test(link.href)) continue;
      externalLinks.push({ ...link, tab });
    }
  }

  assert.ok(externalLinks.length > 0, 'V2 各子页应至少存在一个外链或文件预览链接供契约校验');
  for (const link of externalLinks) {
    assert.equal(link.target, '_blank', `子页 ${link.tab} 链接 ${link.href} 应使用 target="_blank"`);
    assert.match(link.rel.toLowerCase(), /(?:^|\s)noopener(?:\s|$)/, `子页 ${link.tab} 链接 ${link.href} 的 rel 应包含 noopener`);
  }
}

// 用例 3：跨页 Ctrl+F 聚焦搜索框、输入关键词渲染跨页结果并点击跳转高亮定位。
async function runCase3SearchJump(cdp) {
  await cdp.click('.v2-nav-item[data-v2-tab="general"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'general'`, '搜索前回到 general 子页');

  const keyResult = await cdp.evalJs(`(() => {
    const event = new KeyboardEvent('keydown', {
      key: 'f', code: 'KeyF', keyCode: 70, which: 70, ctrlKey: true, bubbles: true, cancelable: true,
    });
    document.dispatchEvent(event);
    const active = document.activeElement;
    const input = document.querySelector('[data-settings-search]');
    const activeIsSearch = Boolean(active && input && (active === input || input.contains(active) || active.contains?.(input)));
    return {
      defaultPrevented: event.defaultPrevented,
      activeIsSearch,
      activeTag: active?.tagName || '',
      activeDescription: (active?.outerHTML || '').slice(0, 120),
    };
  })()`);
  assert.equal(keyResult.defaultPrevented, true, 'Ctrl+F 应被设置页拦截并 preventDefault');
  assert.ok(keyResult.activeIsSearch, `Ctrl+F 后焦点应落在 [data-settings-search]，实际焦点：${keyResult.activeTag} ${keyResult.activeDescription}`);

  await cdp.evalJs(`(() => {
    const input = document.querySelector('[data-settings-search]');
    if (!input) throw new Error('缺少 [data-settings-search] 搜索输入框');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(input, '思考翻译'); else input.value = '思考翻译';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);

  await cdp.waitFor(`(() => {
    const view = document.querySelector('.v2-search-results-view');
    if (!view) return false;
    const style = getComputedStyle(view), rect = view.getBoundingClientRect();
    return !view.hidden && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  })()`, '跨页搜索结果视图 .v2-search-results-view 可见');
  await cdp.waitFor(`document.querySelectorAll('.v2-search-hit-card').length > 0`, '渲染跨页匹配卡片 .v2-search-hit-card');

  const hitInfo = await cdp.evalJs(`(() => {
    const cards = Array.from(document.querySelectorAll('.v2-search-hit-card'));
    const visible = card => {
      const style = getComputedStyle(card), rect = card.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const target = cards.find(card => visible(card) && (card.textContent || '').includes('思考翻译'))
      || cards.find(visible) || cards[0];
    if (!target) throw new Error('缺少 .v2-search-hit-card');
    document.querySelectorAll('[data-e2e-search-hit]').forEach(el => el.removeAttribute('data-e2e-search-hit'));
    target.setAttribute('data-e2e-search-hit', '1');
    return { count: cards.length, text: (target.textContent || '').trim().slice(0, 120) };
  })()`);
  assert.ok(hitInfo.count > 0, '应至少渲染一张搜索命中卡片');

  await cdp.click('[data-e2e-search-hit="1"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'dialog'`, '点击搜索卡片后跳转到 dialog 子页');
  await cdp.waitFor(`document.querySelectorAll('.is-v2-search-highlight').length > 0`, '跳转后出现 .is-v2-search-highlight 高亮定位元素');
  const highlight = await cdp.evalJs(`(() => {
    const el = document.querySelector('.is-v2-search-highlight');
    const pane = document.getElementById('settingsPane');
    return {
      exists: Boolean(el),
      inPane: Boolean(el && pane && pane.contains(el)),
      text: (el?.textContent || '').trim().slice(0, 80),
    };
  })()`);
  assert.ok(highlight.exists, '跳转后应存在 .is-v2-search-highlight 高亮元素');
  assert.ok(highlight.inPane, '高亮定位元素应位于当前设置面板 #settingsPane 内');

  // 搜索已隐藏的「角色」不应出现 roles 子页跳转项。
  await cdp.evalJs(`(() => {
    const input = document.querySelector('[data-settings-search]');
    if (!input) throw new Error('缺少 [data-settings-search] 搜索输入框');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(input, '角色'); else input.value = '角色';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await cdp.waitFor(`(() => {
    const view = document.querySelector('.v2-search-results-view');
    if (!view) return false;
    const style = getComputedStyle(view), rect = view.getBoundingClientRect();
    return !view.hidden && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  })()`, '搜索角色后跨页搜索结果视图可见');
  const hiddenRoleSearch = await cdp.evalJs(`(() => ({
    rolesJump: document.querySelectorAll('.v2-search-hit-card[data-v2-search-jump="roles"]').length,
    rolesGroup: document.querySelectorAll('.v2-search-result-group[data-v2-search-group="roles"]').length,
    rolesTabLabel: Array.from(document.querySelectorAll('.v2-search-hit-tab')).filter(el => (el.textContent || '').trim() === '角色').length,
  }))()`);
  assert.equal(hiddenRoleSearch.rolesJump, 0, '搜索「角色」不应出现 roles 子页跳转卡片');
  assert.equal(hiddenRoleSearch.rolesGroup, 0, '搜索「角色」不应出现 roles 结果分组');
  assert.equal(hiddenRoleSearch.rolesTabLabel, 0, '搜索「角色」不应出现「角色」子页命中标签');
}

// 用例 4：扩展页内置 Skill 克隆二级编辑弹窗、未保存关闭拦截、保存回显，以及主表单脏状态保存拦截。
async function runCase4SubModalAndDirtyGuard(cdp, posts) {
  await cdp.click('.v2-nav-item[data-v2-tab="extensions"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'extensions'`, '切到 extensions 子页');
  await cdp.waitFor(`document.querySelectorAll('#settingsPane .v2-entity-card, .v2-entity-card').length > 0`, '扩展列表卡片加载完成');
  await cdp.waitFor(`document.querySelectorAll('#settingsPane [data-v2-skill-clone], [data-v2-skill-clone]').length > 0`, '内置只读 Skill 复制按钮就绪');

  const beforeCards = await cdp.evalJs(`document.querySelectorAll('#settingsPane .v2-entity-card, .v2-entity-card').length`);
  // 点击内置只读 Skill 卡片上的「复制为自定义」按钮。
  const cloneMarked = await cdp.evalJs(`(() => {
    const cards = Array.from(document.querySelectorAll('#settingsPane .v2-entity-card'));
    const readonlyCard = cards.find(card => /只读模板|内置|只读/.test(card.textContent || ''));
    const button = readonlyCard?.querySelector('[data-v2-skill-clone]') || document.querySelector('#settingsPane [data-v2-skill-clone], [data-v2-skill-clone]');
    if (!button) throw new Error('缺少内置只读 Skill 的 [data-v2-skill-clone] 按钮');
    button.setAttribute('data-e2e-skill-clone', '1');
    return Boolean(readonlyCard);
  })()`);
  assert.equal(cloneMarked, true, '应存在内置只读 Skill 卡片');
  await cdp.click('[data-e2e-skill-clone="1"]');
  await cdp.waitFor(`(() => {
    const modal = document.getElementById('settingsV2SubModal');
    if (!modal || modal.hidden) return false;
    const style = getComputedStyle(modal), rect = modal.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  })()`, '点击复制为自定义后打开 #settingsV2SubModal 二级编辑弹窗');
  await cdp.waitFor(`Boolean((document.getElementById('settingsV2SubModal') || document).querySelector('form[data-v2-entity-form="skill"]'))`, '二级编辑表单 form[data-v2-entity-form="skill"] 就绪');

  const edit = await cdp.evalJs(`(() => {
    const modal = document.getElementById('settingsV2SubModal');
    const form = (modal || document).querySelector('form[data-v2-entity-form="skill"]');
    if (!form) throw new Error('缺少技能二级编辑表单');
    const inputs = Array.from(form.querySelectorAll('input, textarea'));
    const editable = el => {
      if (el.disabled || el.readOnly || el.hidden) return false;
      const type = String(el.getAttribute('type') || 'text').toLowerCase();
      if (['hidden', 'checkbox', 'radio', 'file', 'submit', 'button', 'reset'].includes(type)) return false;
      const style = getComputedStyle(el), rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const preferred = form.querySelector('input[name="name"], input[name="title"], textarea[name="name"]');
    const el = (preferred && editable(preferred) ? preferred : inputs.find(editable)) || preferred || inputs[0];
    if (!el) throw new Error('缺少可编辑输入框');
    const next = (String(el.value || '').trim() || '验收技能') + '-验收';
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, next); else el.value = next;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { field: el.getAttribute('name') || '', value: el.value, expected: next };
  })()`);

  // 未保存直接点击二级弹窗关闭按钮，应触发统一的未保存拦截框。
  await cdp.click('[data-v2-submodal-close]');
  await cdp.waitFor(`(() => {
    const guard = document.getElementById('settingsUnsavedDialog');
    if (!guard) return false;
    const style = getComputedStyle(guard), rect = guard.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  })()`, '二级弹窗脏状态关闭应弹出 #settingsUnsavedDialog');
  await cdp.click('#settingsGuardCancelBtn');
  await cdp.waitFor(`!document.getElementById('settingsUnsavedDialog')`, '点击继续编辑后未保存拦截框关闭');
  await cdp.waitFor(`(() => {
    const modal = document.getElementById('settingsV2SubModal');
    return Boolean(modal && modal.hidden === false);
  })()`, '取消拦截后二级编辑弹窗仍保持打开');
  const preserved = await cdp.evalJs(`(() => {
    const modal = document.getElementById('settingsV2SubModal');
    const form = (modal || document).querySelector('form[data-v2-entity-form="skill"]');
    const field = ${JSON.stringify(edit.field)};
    if (!form || !field) return '';
    const target = Array.from(form.querySelectorAll('input, textarea')).find(el => el.getAttribute('name') === field);
    return target ? target.value : '';
  })()`);
  if (edit.field) {
    assert.equal(preserved, edit.expected, '取消未保存拦截后二级表单输入值应保留');
  }

  // 点击二级弹窗保存按钮，应提交 POST /api/skills/custom 并关闭二级弹窗。
  await cdp.waitFor(`(() => {
    const button = document.getElementById('v2SubModalSaveBtn');
    return Boolean(button && !button.disabled && !button.hidden);
  })()`, '二级弹窗保存按钮可点击');
  const skillPostsBefore = posts.filter(item => item.path === '/api/skills/custom').length;
  await cdp.click('#v2SubModalSaveBtn');
  const skillPost = await waitUntil(() => {
    const list = posts.filter(item => item.path === '/api/skills/custom');
    return list.length > skillPostsBefore ? list.at(-1) : null;
  }, '保存自定义技能时收到 POST /api/skills/custom 请求');
  assert.ok(JSON.stringify(skillPost.body).includes(edit.expected), 'POST /api/skills/custom 请求体应包含修改后的技能输入值');

  await cdp.waitFor(`(() => {
    const modal = document.getElementById('settingsV2SubModal');
    return !modal || modal.hidden === true || getComputedStyle(modal).display === 'none';
  })()`, '保存成功后二级编辑弹窗关闭');

  const savedSkillName = String(skillPost.body?.name || '').trim();
  await waitUntil(async () => {
    const info = await cdp.evalJs(`(() => {
      const cards = Array.from(document.querySelectorAll('#settingsPane .v2-entity-card, .v2-entity-card'));
      return { count: cards.length, texts: cards.map(card => (card.textContent || '').trim()) };
    })()`);
    return info.count > beforeCards && (!savedSkillName || info.texts.some(text => text.includes(savedSkillName))) ? info : null;
  }, '扩展列表出现新保存的自定义技能卡片');

  // 在 dialog 子页修改主表单 translate_mode，制造脏状态并验证保存拦截。
  await cdp.click('.v2-nav-item[data-v2-tab="dialog"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'dialog'`, '切到 dialog 子页');
  await cdp.waitFor(`Boolean((document.getElementById('settingsPane') || document).querySelector('form[data-wb-translate-form] select[name="translate_mode"]'))`, 'dialog 子页翻译表单就绪');

  const mode = await cdp.evalJs(`(() => {
    const form = (document.getElementById('settingsPane') || document).querySelector('form[data-wb-translate-form]');
    const select = form?.querySelector('select[name="translate_mode"]');
    if (!select) throw new Error('缺少 translate_mode 下拉框');
    const next = select.value === 'provider' ? 'google' : 'provider';
    select.value = next;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return { value: select.value, next };
  })()`);
  assert.equal(mode.value, mode.next, 'translate_mode 应切换为与已保存值不同的新值');
  await cdp.waitFor(`document.getElementById('settingsSaveBar')?.dataset.dirty === 'true'`, '修改 translate_mode 后主保存底栏 data-dirty=true');

  await cdp.click('.v2-nav-item[data-v2-tab="appearance"]');
  await cdp.waitFor(`(() => {
    const guard = document.getElementById('settingsUnsavedDialog');
    if (!guard) return false;
    const style = getComputedStyle(guard), rect = guard.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  })()`, '主表单脏状态切换 appearance 应弹出 #settingsUnsavedDialog');

  const wcPostsBefore = posts.filter(item => item.path === '/api/settings/workbench-customization').length;
  await cdp.click('#settingsGuardSaveBtn');
  const wcPost = await waitUntil(() => {
    const list = posts.filter(item => item.path === '/api/settings/workbench-customization');
    return list.length > wcPostsBefore ? list.at(-1) : null;
  }, '保存拦截后收到 POST /api/settings/workbench-customization 请求');
  assert.equal(wcPost.body?.translate_mode, mode.next, '保存请求中的 translate_mode 应与修改后的值一致');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'appearance'`, '保存并切换后进入 appearance 子页');
  await cdp.waitFor(`!document.getElementById('settingsUnsavedDialog')`, '保存并切换后未保存拦截框关闭');
  await cdp.waitFor(`document.getElementById('settingsSaveBar')?.dataset.dirty === 'false'`, '保存并切换后主保存底栏恢复干净状态');
}

// 用例 6：工作流页自定义定时任务全链路：新建（自然语言解析+试算+高级设置折叠）、模板复制、启停、立即运行、编辑与二次确认删除。
async function runCase6WorkflowsCronTasks(cdp, server) {
  await cdp.click('.v2-nav-item[data-v2-tab="workflows"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'workflows'`, '切到 workflows 子页');
  await cdp.waitFor(`Boolean(document.querySelector('#settingsPane [data-v2-anchor="cron_tasks_group"]'))`, '渲染自定义定时任务分组');
  await cdp.waitFor(`Boolean(document.querySelector('#settingsPane [data-v2-cron-task-new]'))`, '出现 + 新建定时任务按钮');

  // 顶栏原有「Cron 速填器」与「+ 新建接力」按钮必须保留以兼容 button_sizes_align_ui.cjs。
  const topActions = await cdp.evalJs(`(() => {
    const actions = document.querySelector('#settingsPane .v2-pane-actions');
    return Array.from(actions?.querySelectorAll('button') || []).map(btn => ({ text: (btn.textContent || '').trim(), cls: btn.className }));
  })()`);
  assert.ok(topActions.some(b => b.text === 'Cron 速填器' && /\bsoft-btn\b/.test(b.cls) && /\bis-sm\b/.test(b.cls)), '顶栏应保留 soft-btn is-sm 的 Cron 速填器按钮');
  assert.ok(topActions.some(b => b.text === '+ 新建接力' && /\bsolid-btn\b/.test(b.cls) && /\bis-sm\b/.test(b.cls)), '顶栏应保留 solid-btn is-sm 的 + 新建接力按钮');

  const groupCheck = await cdp.evalJs(`(() => {
    const group = document.querySelector('#settingsPane [data-v2-anchor="cron_tasks_group"]');
    const btn = group?.querySelector('[data-v2-cron-task-new]');
    return {
      hasGroup: Boolean(group),
      hasBtn: Boolean(btn),
      text: (btn?.textContent || '').trim(),
      nowrap: btn ? getComputedStyle(btn).whiteSpace : '',
      shrink: btn ? getComputedStyle(btn).flexShrink : '',
    };
  })()`);
  assert.equal(groupCheck.hasGroup, true, '工作流页应存在 data-v2-anchor="cron_tasks_group" 分组');
  assert.equal(groupCheck.hasBtn, true, '自定义定时任务分组头应存在 [data-v2-cron-task-new] 按钮');
  assert.match(groupCheck.text, /新建定时任务/, '+ 新建定时任务按钮文案应正确');
  assert.equal(groupCheck.nowrap, 'nowrap', '+ 新建定时任务按钮应禁止折行');
  assert.equal(groupCheck.shrink, '0', '+ 新建定时任务按钮应禁止压缩');

  // 点击「+ 新建定时任务」打开二级弹窗，校验高级设置默认折叠与控件字号 >= 16px。
  await cdp.click('#settingsPane [data-v2-cron-task-new]');
  await cdp.waitFor(`(() => {
    const modal = document.getElementById('settingsV2SubModal');
    return Boolean(modal && !modal.hidden && modal.querySelector('form[data-v2-entity-form="cron-task"]'));
  })()`, '打开新建定时任务二级弹窗');

  const formAudit = await cdp.evalJs(`(() => {
    const form = document.querySelector('#settingsV2SubModal form[data-v2-entity-form="cron-task"]');
    const adv = form?.querySelector('[data-v2-cron-advanced="1"]');
    const controls = Array.from(form?.querySelectorAll('input, select, textarea') || []).filter(el => !el.disabled && !el.hidden && String(el.getAttribute('type') || '').toLowerCase() !== 'hidden');
    const small = controls.map(el => ({ name: el.getAttribute('name') || '', size: parseFloat(getComputedStyle(el).fontSize) })).filter(item => !(item.size >= 16));
    // 自定义下拉框触发器（.cs-trigger）是 select 的渐进增强代理，不参与操作按钮的折行/压缩审计。
    const badButtons = Array.from(form?.querySelectorAll('button:not(.cs-trigger)') || []).map(btn => ({
      text: (btn.textContent || '').trim(),
      nowrap: getComputedStyle(btn).whiteSpace,
      shrink: getComputedStyle(btn).flexShrink,
    })).filter(item => item.nowrap !== 'nowrap' || item.shrink !== '0');
    return {
      hasAdv: Boolean(adv),
      advOpen: adv ? adv.open : null,
      small,
      badButtons,
      saveText: (document.getElementById('v2SubModalSaveBtn')?.textContent || '').trim(),
    };
  })()`);
  assert.equal(formAudit.hasAdv, true, '弹窗应包含 [data-v2-cron-advanced="1"] 高级运行设置折叠区');
  assert.equal(formAudit.advOpen, false, '高级运行设置默认应处于收起状态');
  assert.equal(formAudit.small.length, 0, `定时任务表单控件字号应不小于 16px：${JSON.stringify(formAudit.small.slice(0, 5))}`);
  assert.equal(formAudit.badButtons.length, 0, `定时任务表单按钮应 nowrap 且不压缩：${JSON.stringify(formAudit.badButtons.slice(0, 5))}`);
  assert.equal(formAudit.saveText, '创建任务', '新建弹窗底部保存按钮文案应为创建任务');

  // 填入任务名称、目标与自然语言时间描述。
  await cdp.evalJs(`(() => {
    const form = document.querySelector('#settingsV2SubModal form[data-v2-entity-form="cron-task"]');
    const setVal = (el, value) => {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, value); else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    setVal(form.elements.title, '验收每日晨报');
    setVal(form.elements.goal_prompt, '每天检查服务状态并汇总关键指标');
    setVal(form.elements.natural_text, '每天早上 8 点半');
  })()`);

  // 点击「智能解析」：验证调度字段回填与试算预览框展示语义和下次触发时间。
  await cdp.click('#settingsV2SubModal [data-v2-cron-nl-parse]');
  await cdp.waitFor(`(() => {
    const form = document.querySelector('#settingsV2SubModal form[data-v2-entity-form="cron-task"]');
    const box = form?.querySelector('[data-v2-cron-preview-box]');
    const text = box?.textContent || '';
    return Boolean(form && form.elements.schedule_expr.value.trim() && box && !box.hidden && /语义：/.test(text) && /接下来触发：/.test(text));
  })()`, '智能解析回填调度表达式并展示试算预览');
  const parsed = await cdp.evalJs(`(() => {
    const form = document.querySelector('#settingsV2SubModal form[data-v2-entity-form="cron-task"]');
    const box = form.querySelector('[data-v2-cron-preview-box]');
    return {
      kind: form.elements.schedule_kind.value,
      expr: form.elements.schedule_expr.value,
      preview: box?.textContent || '',
    };
  })()`);
  assert.equal(parsed.kind, 'cron', '自然语言解析应回填 schedule_kind=cron');
  assert.equal(parsed.expr, '30 8 * * *', '自然语言解析应回填正确的 cron 表达式');
  assert.match(parsed.preview, /语义：/, '预览框应展示调度语义');
  assert.match(parsed.preview, /接下来触发：/, '预览框应展示接下来触发时间');

  // 展开高级设置并修改权限与提醒策略。
  const advEdit = await cdp.evalJs(`(() => {
    const form = document.querySelector('#settingsV2SubModal form[data-v2-entity-form="cron-task"]');
    const adv = form.querySelector('[data-v2-cron-advanced="1"]');
    adv.open = true;
    const setSelect = (el, value) => {
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setSelect(form.elements.permission_mode, 'plan');
    setSelect(form.elements.notify_policy, 'always');
    return { permission: form.elements.permission_mode.value, notify: form.elements.notify_policy.value };
  })()`);
  assert.equal(advEdit.permission, 'plan', '高级设置应可切换权限模式为只读巡检');
  assert.equal(advEdit.notify, 'always', '高级设置应可切换提醒策略为每次完成均提醒');

  // 点击右下角保存：验证 POST /api/dots 请求体与列表回显。
  const dotPostsBefore = server.posts.filter(item => item.path === '/api/dots').length;
  await cdp.click('#v2SubModalSaveBtn');
  const createdPost = await waitUntil(() => {
    const list = server.posts.filter(item => item.path === '/api/dots');
    return list.length > dotPostsBefore ? list.at(-1) : null;
  }, '保存定时任务触发 POST /api/dots');
  assert.equal(createdPost.body.title, '验收每日晨报', 'POST /api/dots 应提交任务名称');
  assert.equal(createdPost.body.goal_prompt, '每天检查服务状态并汇总关键指标', 'POST /api/dots 应提交任务目标');
  assert.equal(createdPost.body.schedule_kind, 'cron', 'POST /api/dots 应提交调度类型');
  assert.equal(createdPost.body.schedule_expr, '30 8 * * *', 'POST /api/dots 应提交解析后的调度表达式');
  assert.equal(createdPost.body.permission_mode, 'plan', 'POST /api/dots 应提交修改后的权限模式');
  assert.equal(createdPost.body.notify_policy, 'always', 'POST /api/dots 应提交修改后的提醒策略');
  await cdp.waitFor(`document.getElementById('settingsV2SubModal')?.hidden === true`, '保存后二级弹窗关闭');
  await cdp.waitFor(`(() => {
    const group = document.querySelector('#settingsPane [data-v2-anchor="cron_tasks_group"]');
    return Boolean(group && /验收每日晨报/.test(group.textContent || '') && group.querySelector('[data-v2-cron-task-edit]'));
  })()`, '自定义定时任务列表出现新任务卡片');

  // 内置模板「复制为自定义」：预填并可直接保存为真实任务。
  await cdp.click('#settingsPane [data-v2-cron-clone="0"]');
  await cdp.waitFor(`(() => {
    const modal = document.getElementById('settingsV2SubModal');
    return Boolean(modal && !modal.hidden && modal.querySelector('form[data-v2-entity-form="cron-task"]'));
  })()`, '点击内置模板复制为自定义打开定时任务弹窗');
  const cloned = await cdp.evalJs(`(() => {
    const form = document.querySelector('#settingsV2SubModal form[data-v2-entity-form="cron-task"]');
    return {
      title: form.elements.title.value,
      expr: form.elements.schedule_expr.value,
      prompt: form.elements.goal_prompt.value,
      saveText: (document.getElementById('v2SubModalSaveBtn')?.textContent || '').trim(),
      modalTitle: (document.getElementById('v2SubModalTitle')?.textContent || '').trim(),
    };
  })()`);
  assert.ok(cloned.title.length > 0, '模板复制应预填任务名称');
  assert.ok(cloned.expr.length > 0, '模板复制应预填调度表达式');
  assert.ok(cloned.prompt.length > 0, '模板复制应预填任务目标提示词');
  assert.equal(cloned.saveText, '创建任务', '模板复制弹窗保存按钮文案应为创建任务');
  assert.match(cloned.modalTitle, /从模板创建/, '模板复制弹窗标题应体现从模板创建');
  await cdp.evalJs(`(() => {
    const form = document.querySelector('#settingsV2SubModal form[data-v2-entity-form="cron-task"]');
    const el = form.elements.title;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(el, '模板验收任务'); else el.value = '模板验收任务';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const clonePostsBefore = server.posts.filter(item => item.path === '/api/dots').length;
  await cdp.click('#v2SubModalSaveBtn');
  await waitUntil(() => server.posts.filter(item => item.path === '/api/dots').length > clonePostsBefore, '模板复制保存触发 POST /api/dots');
  await cdp.waitFor(`document.getElementById('settingsV2SubModal')?.hidden === true`, '模板任务保存后弹窗关闭');
  await cdp.waitFor(`/模板验收任务/.test(document.querySelector('#settingsPane [data-v2-anchor="cron_tasks_group"]')?.textContent || '')`, '模板创建的任务卡片出现');

  // 定位第一条任务卡片 id，依次验证暂停、启用、立即运行、编辑保存与二次确认删除。
  const firstTaskId = await cdp.evalJs(`(() => {
    const group = document.querySelector('#settingsPane [data-v2-anchor="cron_tasks_group"]');
    const card = Array.from(group?.querySelectorAll('.v2-entity-card') || []).find(item => /验收每日晨报/.test(item.textContent || ''));
    const editBtn = card?.querySelector('[data-v2-cron-task-edit]');
    return editBtn ? editBtn.dataset.v2CronTaskEdit : '';
  })()`);
  assert.ok(firstTaskId, '应能定位到新建任务卡片的编辑按钮与任务 id');

  // 暂停。
  const pauseBefore = server.requests.filter(item => item.method === 'PATCH' && item.path === '/api/dots/' + firstTaskId).length;
  await cdp.click(`#settingsPane [data-v2-cron-task-toggle="${firstTaskId}"]`);
  const pauseReq = await waitUntil(() => {
    const list = server.requests.filter(item => item.method === 'PATCH' && item.path === '/api/dots/' + firstTaskId);
    return list.length > pauseBefore ? list.at(-1) : null;
  }, '暂停任务触发 PATCH /api/dots/:id');
  assert.equal(pauseReq.body.enabled, false, '暂停请求体应传 enabled=false');
  await cdp.waitFor(`(() => {
    const card = document.querySelector('#settingsPane [data-v2-card-id="cron-task-${firstTaskId}"]');
    const toggle = card?.querySelector('[data-v2-cron-task-toggle]');
    return Boolean(card && /已暂停/.test(card.textContent || '') && /启用/.test(toggle?.textContent || ''));
  })()`, '暂停后卡片状态切换为已暂停/启用按钮');

  // 启用。
  const enableBefore = server.requests.filter(item => item.method === 'PATCH' && item.path === '/api/dots/' + firstTaskId).length;
  await cdp.click(`#settingsPane [data-v2-cron-task-toggle="${firstTaskId}"]`);
  const enableReq = await waitUntil(() => {
    const list = server.requests.filter(item => item.method === 'PATCH' && item.path === '/api/dots/' + firstTaskId);
    return list.length > enableBefore ? list.at(-1) : null;
  }, '启用任务触发 PATCH /api/dots/:id');
  assert.equal(enableReq.body.enabled, true, '启用请求体应传 enabled=true');
  await cdp.waitFor(`(() => {
    const card = document.querySelector('#settingsPane [data-v2-card-id="cron-task-${firstTaskId}"]');
    const toggle = card?.querySelector('[data-v2-cron-task-toggle]');
    return Boolean(card && /已启用/.test(card.textContent || '') && /暂停/.test(toggle?.textContent || ''));
  })()`, '启用后卡片状态恢复为已启用/暂停按钮');

  // 立即运行。
  const runBefore = server.posts.filter(item => item.path === '/api/dots/' + firstTaskId + '/run-now').length;
  await cdp.click(`#settingsPane [data-v2-cron-task-run="${firstTaskId}"]`);
  await waitUntil(() => server.posts.filter(item => item.path === '/api/dots/' + firstTaskId + '/run-now').length > runBefore, '立即运行触发 POST /api/dots/:id/run-now');
  await cdp.waitFor(`(() => {
    const card = document.querySelector('#settingsPane [data-v2-card-id="cron-task-${firstTaskId}"]');
    const runBtn = card?.querySelector('[data-v2-cron-task-run]');
    return Boolean(runBtn && !runBtn.disabled && /立即运行/.test(runBtn.textContent || ''));
  })()`, '立即运行后按钮恢复可点击');

  // 编辑保存。
  await cdp.click(`#settingsPane [data-v2-cron-task-edit="${firstTaskId}"]`);
  await cdp.waitFor(`(() => {
    const modal = document.getElementById('settingsV2SubModal');
    return Boolean(modal && !modal.hidden && modal.querySelector('form[data-v2-entity-form="cron-task"]'));
  })()`, '编辑任务打开二级弹窗');
  const editState = await cdp.evalJs(`(() => {
    const form = document.querySelector('#settingsV2SubModal form[data-v2-entity-form="cron-task"]');
    const title = form.elements.title.value;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(form.elements.title, title + '（已更新）'); else form.elements.title.value = title + '（已更新）';
    form.elements.title.dispatchEvent(new Event('input', { bubbles: true }));
    return {
      saveText: (document.getElementById('v2SubModalSaveBtn')?.textContent || '').trim(),
      taskId: form.dataset.v2TaskId,
    };
  })()`);
  assert.equal(editState.saveText, '保存', '编辑弹窗保存按钮文案应为保存');
  assert.equal(editState.taskId, firstTaskId, '编辑弹窗应携带任务 id');
  const editPatchBefore = server.requests.filter(item => item.method === 'PATCH' && item.path === '/api/dots/' + firstTaskId).length;
  await cdp.click('#v2SubModalSaveBtn');
  await waitUntil(() => server.requests.filter(item => item.method === 'PATCH' && item.path === '/api/dots/' + firstTaskId).length > editPatchBefore, '编辑保存触发 PATCH /api/dots/:id');
  await cdp.waitFor(`document.getElementById('settingsV2SubModal')?.hidden === true`, '编辑保存后弹窗关闭');
  await cdp.waitFor(`/已更新/.test(document.querySelector('#settingsPane [data-v2-anchor="cron_tasks_group"]')?.textContent || '')`, '编辑后的任务标题回显到卡片');

  // 删除：首次点击进入确认态，不发送 DELETE；再次点击才删除。
  const delBefore = server.requests.filter(item => item.method === 'DELETE' && item.path === '/api/dots/' + firstTaskId).length;
  await cdp.click(`#settingsPane [data-v2-cron-task-delete="${firstTaskId}"]`);
  await cdp.waitFor(`(() => {
    const btn = document.querySelector('#settingsPane [data-v2-cron-task-delete="${firstTaskId}"]');
    return Boolean(btn && /确认删除/.test(btn.textContent || '') && btn.classList.contains('is-danger'));
  })()`, '首次删除点击进入确认删除态');
  assert.equal(server.requests.filter(item => item.method === 'DELETE' && item.path === '/api/dots/' + firstTaskId).length, delBefore, '首次点击删除不应真正发送 DELETE');
  await cdp.click(`#settingsPane [data-v2-cron-task-delete="${firstTaskId}"]`);
  await waitUntil(() => server.requests.filter(item => item.method === 'DELETE' && item.path === '/api/dots/' + firstTaskId).length > delBefore, '二次确认触发 DELETE /api/dots/:id');
  await cdp.waitFor(`!document.querySelector('#settingsPane [data-v2-card-id="cron-task-${firstTaskId}"]')`, '删除后任务卡片从列表移除');
}

// 布局探针：统一返回视口、横向溢出、面板、左轨、右主区与移动端阶段状态。
const LAYOUT_PROBE = `(() => {
  const panel = document.getElementById('sheetPanel');
  const pane = document.getElementById('settingsPane');
  const pref = document.querySelector('[data-v2-domain="preferences"]');
  const runtime = document.querySelector('[data-v2-domain="runtime"]');
  const bar = document.querySelector('.settings-v2-scope-bar');
  const rectOf = el => {
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
  };
  let rail = document.querySelector('.settings-v2-rail, .v2-rail, .settings-v2-nav, .settings-v2-sidebar, .v2-sidebar, .settings-rail, .settings-nav');
  if (!rail && pref && runtime) {
    let node = pref.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      if (node.contains(runtime) && (!bar || node.contains(bar))) break;
      node = node.parentElement;
    }
    if (node && node !== document.body && node !== document.documentElement) rail = node;
  }
  if (!rail) rail = pref ? pref.parentElement : null;
  const stageEl = document.querySelector('[data-v2-stage]');
  return {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    docScrollWidth: document.documentElement.scrollWidth,
    panel: rectOf(panel),
    pane: rectOf(pane),
    rail: rectOf(rail),
    stage: stageEl ? stageEl.dataset.v2Stage : null,
    paneTab: pane?.dataset?.tab ?? null,
    v2NavCount: document.querySelectorAll('.v2-nav-item[data-v2-tab]').length,
    oldTabCount: document.querySelectorAll('[data-settings-tab]').length,
  };
})()`;

// 用例 5：四端视口布局切换、零横向溢出、移动端子页字号与输入框 16px 审计。
async function runCase5ViewportsAndDisable(cdp) {
  const readLayout = () => cdp.evalJs(LAYOUT_PROBE);
  const waitLayout = async (predicate, label, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    let last = null;
    while (Date.now() < deadline) {
      last = await readLayout();
      if (predicate(last)) return last;
      await sleep(60);
    }
    throw new Error(`等待超时：${label}，最后布局=${JSON.stringify(last)}`);
  };
  const assertNoOverflow = (layout, label) => {
    assert.ok(
      layout.docScrollWidth <= layout.innerWidth + 1,
      `${label} 出现横向溢出：scrollWidth=${layout.docScrollWidth} > innerWidth=${layout.innerWidth}`,
    );
  };
  const assertSideBySide = (layout, label) => {
    assert.ok(layout.rail && layout.rail.width > 0 && layout.rail.height > 0, `${label} 左轨应可见`);
    assert.ok(layout.pane && layout.pane.width > 0 && layout.pane.height > 0, `${label} 右主区应可见`);
    assert.ok(layout.rail.right <= layout.pane.left + 2, `${label} 左轨与右主区应并排展示，实际左轨右边界=${layout.rail.right}，右主区左边界=${layout.pane.left}`);
  };
  const assertNavLabelsNoTruncate = async label => {
    const labels = await cdp.evalJs(`(() => Array.from(document.querySelectorAll('.v2-nav-label')).map(el => ({
      text: (el.textContent || '').trim(),
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    })))()`);
    assert.equal(labels.length, 12, `${label} 左轨应渲染 12 个 .v2-nav-label，实际 ${labels.length}`);
    const truncated = labels.filter(el => el.scrollWidth > el.clientWidth + 1);
    assert.equal(
      truncated.length,
      0,
      `${label} 左轨标签出现省略号截断：${truncated.map(el => `${el.text}(scrollWidth=${el.scrollWidth}, clientWidth=${el.clientWidth})`).join('、')}`,
    );
  };

  // 1. 1440×900 桌面宽屏：左轨与右主区并排，左轨宽度 210~240px。
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const desktop = await waitLayout(
    layout => Boolean(layout.rail && layout.pane && layout.rail.width >= 210 && layout.rail.width <= 240 && layout.pane.width > 0 && layout.rail.right <= layout.pane.left + 2),
    '1440x900 桌面双栏布局',
  );
  assert.ok(desktop.rail.width >= 210 && desktop.rail.width <= 240, `1440x900 左轨宽度应在 210~240px，实际 ${desktop.rail.width}`);
  assertSideBySide(desktop, '1440x900');
  assertNoOverflow(desktop, '1440x900');
  await assertNavLabelsNoTruncate('1440x900');

  // 1b. 1440×900 切到「智能体与引擎」：校验紧凑密度与「模型服务」首屏可见性。
  await cdp.click('.v2-nav-item[data-v2-tab="agents"]');
  await cdp.waitFor(`document.getElementById('settingsPane')?.dataset.tab === 'agents'`, '1440x900 切到 agents 子页');
  await cdp.waitFor(`Boolean(document.querySelector('#settingsPane #authServices'))`, '1440x900 渲染 #authServices 模型服务分组');
  await sleep(120);
  const compact = await cdp.evalJs(`(() => {
    const pane = document.getElementById('settingsPane');
    const header = pane?.querySelector('.v2-pane-header');
    const firstCard = pane?.querySelector('[data-v2-anchor="show_unauth_engines"] .setting-row-card');
    const secondCard = pane?.querySelector('[data-v2-anchor="auto_switch_account"] .setting-row-card');
    const auth = pane?.querySelector('#authServices');
    if (!pane || !header || !firstCard || !secondCard || !auth) return null;
    const headerRect = header.getBoundingClientRect();
    const firstRect = firstCard.getBoundingClientRect();
    const secondRect = secondCard.getBoundingClientRect();
    const authRect = auth.getBoundingClientRect();
    const paneRect = pane.getBoundingClientRect();
    return {
      scrollTop: pane.scrollTop,
      headerBottom: headerRect.bottom,
      firstTop: firstRect.top,
      firstBottom: firstRect.bottom,
      secondTop: secondRect.top,
      authTop: authRect.top,
      authHeight: authRect.height,
      paneTop: paneRect.top,
      paneBottom: paneRect.bottom,
    };
  })()`);
  assert.ok(compact, '1440x900 agents 子页应存在顶栏、前两张开关行卡与 #authServices');
  const topGap = compact.firstTop - compact.headerBottom;
  assert.ok(
    topGap >= 6 && topGap <= 16,
    `顶栏底边到首张行卡顶边间距应在 6~16px，实际 ${topGap.toFixed(2)}px（headerBottom=${compact.headerBottom.toFixed(2)}, firstTop=${compact.firstTop.toFixed(2)}）`,
  );
  const rowGap = compact.secondTop - compact.firstBottom;
  assert.ok(
    rowGap >= 4 && rowGap <= 12,
    `相邻开关行卡垂直间隙应在 4~12px（杜绝 38px 大白缝回归），实际 ${rowGap.toFixed(2)}px（firstBottom=${compact.firstBottom.toFixed(2)}, secondTop=${compact.secondTop.toFixed(2)}）`,
  );
  assert.ok(
    compact.authTop >= compact.paneTop && compact.authTop < compact.paneBottom && compact.authHeight > 0,
    `#authServices「模型服务」顶边应位于 #settingsPane 首屏可视区内：authTop=${compact.authTop.toFixed(2)}, paneTop=${compact.paneTop.toFixed(2)}, paneBottom=${compact.paneBottom.toFixed(2)}, authHeight=${compact.authHeight.toFixed(2)}, scrollTop=${compact.scrollTop}`,
  );

  // 2. 1024×768 iPad 横屏：双栏并排，左轨 185~210px，右主区宽度不少于 560px。
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
  const ipadLandscape = await waitLayout(
    layout => Boolean(layout.rail && layout.pane && layout.rail.width >= 185 && layout.rail.width <= 210 && layout.pane.width >= 560 && layout.rail.right <= layout.pane.left + 2),
    '1024x768 iPad 横屏双栏布局',
  );
  assert.ok(ipadLandscape.rail.width >= 185 && ipadLandscape.rail.width <= 210, `1024x768 左轨宽度应在 185~210px，实际 ${ipadLandscape.rail.width}`);
  assert.ok(ipadLandscape.pane.width >= 560, `1024x768 右主区宽度应不少于 560px，实际 ${ipadLandscape.pane.width}`);
  assertSideBySide(ipadLandscape, '1024x768');
  assertNoOverflow(ipadLandscape, '1024x768');
  await assertNavLabelsNoTruncate('1024x768');

  // 3. 768×1024 iPad 竖屏：关闭后重新打开进入 nav 全宽菜单，推入 extensions 详情再返回。
  await cdp.click('#sheetCloseBtn');
  await cdp.waitFor(`document.getElementById('sheetOverlay')?.hidden === true`, '768x1024 前先关闭设置弹窗');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 768, height: 1024, deviceScaleFactor: 1, mobile: false });
  await cdp.click('#sideSettingsBtn');
  await cdp.waitFor(`document.getElementById('sheetOverlay')?.hidden === false && document.querySelector('[data-v2-stage]')?.dataset.v2Stage === 'nav'`, '768x1024 重新打开设置进入 V2 导航阶段');
  const tabletPortraitNav = await waitLayout(
    layout => Boolean(layout.stage === 'nav' && layout.rail && layout.panel && layout.rail.width >= Math.min(layout.panel.width, layout.innerWidth) - 64),
    '768x1024 全宽导航菜单布局',
  );
  assert.equal(tabletPortraitNav.stage, 'nav', '768x1024 打开设置应处于 data-v2-stage="nav"');
  assert.ok(
    tabletPortraitNav.rail.width >= Math.min(tabletPortraitNav.panel.width, tabletPortraitNav.innerWidth) - 64,
    `768x1024 导航菜单应接近全宽，实际左轨=${tabletPortraitNav.rail.width}，面板=${tabletPortraitNav.panel.width}`,
  );
  assertNoOverflow(tabletPortraitNav, '768x1024 导航态');

  await cdp.click('.v2-nav-item[data-v2-tab="extensions"]');
  await cdp.waitFor(`document.querySelector('[data-v2-stage]')?.dataset.v2Stage === 'detail' && document.getElementById('settingsPane')?.dataset.tab === 'extensions'`, '768x1024 点击 extensions 推入详情阶段');
  await cdp.waitFor(visibleExpression('.v2-mobile-back-btn'), '768x1024 详情阶段显示 .v2-mobile-back-btn');
  const tabletPortraitDetail = await readLayout();
  assert.equal(tabletPortraitDetail.stage, 'detail', '768x1024 推入子页后应处于 data-v2-stage="detail"');
  assertNoOverflow(tabletPortraitDetail, '768x1024 详情态');

  await cdp.click('.v2-mobile-back-btn');
  await cdp.waitFor(`document.querySelector('[data-v2-stage]')?.dataset.v2Stage === 'nav'`, '768x1024 点击返回按钮退回导航阶段');
  const tabletPortraitBack = await readLayout();
  assert.equal(tabletPortraitBack.stage, 'nav', '768x1024 返回后应回到 data-v2-stage="nav"');
  assertNoOverflow(tabletPortraitBack, '768x1024 返回导航态');

  // 4. 390×844 手机窄屏：弹窗占满视口高，推入子页后可见输入控件字号不小于 16px。
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const phoneNav = await waitLayout(
    layout => Boolean(layout.stage === 'nav' && layout.panel && layout.panel.height >= layout.innerHeight - 2),
    '390x844 全高弹窗导航态',
  );
  assert.equal(phoneNav.stage, 'nav', '390x844 应处于 data-v2-stage="nav"');
  assert.ok(phoneNav.panel.height >= phoneNav.innerHeight - 2, `390x844 弹窗应占满 100dvh 高度，实际高度=${phoneNav.panel.height}，视口高度=${phoneNav.innerHeight}`);
  assert.ok(phoneNav.panel.top <= 1 && phoneNav.panel.bottom >= phoneNav.innerHeight - 1, '390x844 弹窗应贴满视口上下边缘');
  assertNoOverflow(phoneNav, '390x844 导航态');

  const phoneNavList = await cdp.evalJs(`(() => {
    const rail = document.querySelector('#sheetPanel.sheet-panel.is-settings.is-settings-v2 .settings-v2-rail');
    const nav = document.querySelector('.settings-v2-rail .settings-rail-nav');
    if (!rail || !nav) return null;
    const style = getComputedStyle(nav);
    const railStyle = getComputedStyle(rail);
    const navRect = nav.getBoundingClientRect();
    return {
      display: style.display,
      flexDirection: style.flexDirection,
      railFlexWrap: railStyle.flexWrap,
      navLeft: navRect.left,
      navWidth: navRect.width,
    };
  })()`);
  assert.ok(phoneNavList, '390x844 导航态应存在 .settings-v2-rail 与 .settings-v2-rail .settings-rail-nav');
  assert.equal(phoneNavList.display, 'flex', '390x844 导航态菜单容器应强制为 flex 单列');
  assert.equal(phoneNavList.flexDirection, 'column', '390x844 导航态菜单容器应纵向单列排布');
  assert.equal(phoneNavList.railFlexWrap, 'nowrap', '390x844 导航态左轨不应横向折列，flex-wrap 应为 nowrap');
  assert.ok(phoneNavList.navLeft < 32, `390x844 导航态菜单列表应在左轨内左对齐，实际 left=${phoneNavList.navLeft}`);
  assert.ok(phoneNavList.navWidth >= 340, `390x844 导航态菜单列表应全宽单列排布，实际 width=${phoneNavList.navWidth}`);

  await cdp.click('.v2-nav-item[data-v2-tab="extensions"]');
  await cdp.waitFor(`document.querySelector('[data-v2-stage]')?.dataset.v2Stage === 'detail' && document.getElementById('settingsPane')?.dataset.tab === 'extensions'`, '390x844 推入 extensions 子页');
  await cdp.waitFor(visibleExpression('.v2-mobile-back-btn'), '390x844 子页显示移动端返回按钮');
  await sleep(120);
  const phoneDetail = await readLayout();
  assert.equal(phoneDetail.stage, 'detail', '390x844 推入子页后应处于 data-v2-stage="detail"');
  assertNoOverflow(phoneDetail, '390x844 详情态');

  const phoneDetailLayout = await cdp.evalJs(`(() => {
    const heading = document.querySelector('.v2-pane-header h3');
    const groupHead = document.querySelector('.v2-group-head');
    const headingStyle = heading ? getComputedStyle(heading) : null;
    const headingRect = heading ? heading.getBoundingClientRect() : null;
    const groupHeadStyle = groupHead ? getComputedStyle(groupHead) : null;
    return {
      headingDisplay: headingStyle ? headingStyle.display : null,
      headingHeight: headingRect ? headingRect.height : 0,
      groupHeadDisplay: groupHeadStyle ? groupHeadStyle.display : null,
    };
  })()`);
  assert.notEqual(phoneDetailLayout.headingDisplay, 'none', '390x844 子页顶栏 h3 主标题不应被隐藏');
  assert.ok(phoneDetailLayout.headingHeight > 0, `390x844 子页顶栏 h3 主标题应有可见高度，实际 ${phoneDetailLayout.headingHeight}`);
  assert.equal(phoneDetailLayout.groupHeadDisplay, 'flex', '390x844 子页 .v2-group-head 应保持 flex 横排');

  const fontAudit = await cdp.evalJs(`(() => {
    const root = document.getElementById('sheetPanel') || document.getElementById('settingsPane');
    const controls = Array.from(root.querySelectorAll('input, textarea, select')).filter(el => {
      if (el.hidden || el.disabled) return false;
      const type = String(el.getAttribute('type') || '').toLowerCase();
      if (['checkbox', 'radio', 'hidden', 'range', 'button', 'submit', 'reset'].includes(type)) return false;
      const style = getComputedStyle(el), rect = el.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    });
    const small = controls.map(el => ({
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') || '',
      name: el.getAttribute('name') || '',
      size: parseFloat(getComputedStyle(el).fontSize),
    })).filter(item => !(item.size >= 16));
    return { total: controls.length, small };
  })()`);
  assert.equal(fontAudit.small.length, 0, `390x844 详情页可见表单控件字号应不小于 16px：${JSON.stringify(fontAudit.small.slice(0, 5))}`);

}

async function main() {
  // 所有外部句柄在 try 之前预声明，确保任意阶段失败都能在 finally 中逐项安全清理。
  let server = null;
  let cdp = null;
  let browser = null;
  let tmpProfileDir = '';
  try {
    server = await startServer();
    const launched = await launchChromium();
    cdp = launched.cdp;
    browser = launched.child;
    tmpProfileDir = launched.profile;

    // 预设跳过推荐设置引导，避免首屏引导层遮挡设置入口。
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { localStorage.setItem('tailai:onboarding:v1', JSON.stringify({ status: 'skipped', at: Date.now() })); } catch (_) {}`,
    });
    // 桌面视口基线：避免侧栏收起导致设置入口不可点，后续用例会按需切换视口。
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.port}/` });
    await cdp.waitFor(`document.readyState === 'complete' && typeof document.getElementById('sideSettingsBtn')?.onclick === 'function'`, '首页与设置入口就绪');

    await runCase1LabToggle(cdp);
    await runCase2NavigationAndContracts(cdp);
    await runCase3SearchJump(cdp);
    await runCase4SubModalAndDirtyGuard(cdp, server.posts);
    await runCase6WorkflowsCronTasks(cdp, server);
    await runCase5ViewportsAndDisable(cdp);

    // 留出短暂时间收集收尾阶段可能出现的异步控制台错误。
    await sleep(150);
    assert.equal(cdp.errors.length, 0, `页面运行期错误：${cdp.errors.join(' | ')}`);
    console.log('settings_v2_lab: 6 组正式版端到端验收通过');
  } finally {
    // 清理顺序：先断开 CDP，再杀掉 Chromium 进程组，随后关闭 HTTP 服务并删除临时用户目录。
    try { if (cdp) cdp.close(); } catch {}
    try { if (browser) killChild(browser); } catch {}
    try { if (server) await server.close(); } catch {}
    try { if (tmpProfileDir) fs.rmSync(tmpProfileDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
