<script setup>
import { computed, nextTick, onMounted, ref, watch } from 'vue';

const api = '/api';
const databases = ref([]);
const cases = ref([]);
const models = ref([]);
const selectedModelId = ref('');
const activeModelId = ref('');
const selectedCase = ref('');
const selectedDb = ref('');
const schema = ref({ tables: [] });
const expandedTables = ref(new Set());
const samples = ref({});
const question = ref('');
const mode = ref('proposed');
const running = ref(false);
const status = ref('就绪');
const events = ref([]);
const sql = ref('');
const result = ref({ columns: [], rows: [] });
const resultError = ref('');
const activeQuestion = ref('');
const activeMethod = ref('proposed');
const activeDb = ref('');
const completed = ref(false);
const sampleTable = ref('');
const comparisons = ref({});
const stats = ref({ input: null, output: null, total: null, latencyMs: null, requests: 0, tools: 0, execution: '—' });
const evaluation = ref(null);
const history = ref([]);
const historyOpen = ref(true);
const deletingHistoryIds = ref(new Set());
const schemaOpen = ref(true);
const traceOpen = ref(true);
const errorMessage = ref('');
const failures = ref([]);
const composer = ref(null);
const restoringHistory = ref(false);

const selectedDatabase = computed(() => databases.value.find((db) => db.id === selectedDb.value));
const caseGroups = computed(() => [
  { difficulty: 'moderate', label: 'Moderate · 中等' },
  { difficulty: 'challenging', label: 'Challenging · 困难' },
].map((group) => ({ ...group, cases: cases.value.filter((item) => item.difficulty === group.difficulty) })));
const selectedDemoCase = computed(() => cases.value.find((item) =>
  String(item.id) === String(selectedCase.value) && item.dbId === selectedDb.value &&
  (question.value.trim() === item.question.trim() || (!question.value.trim() && activeDb.value === item.dbId && activeQuestion.value === item.question.trim()))));
const tableCount = computed(() => schema.value?.tables?.length || 0);
const traceCount = computed(() => events.value.filter((event) => ['tool_start', 'tool_end', 'skill'].includes(event.type)).length);
const hasRows = computed(() => Array.isArray(result.value.rows) && result.value.rows.length > 0);
const visibleColumns = computed(() => result.value.columns?.length ? result.value.columns : (hasRows.value ? Object.keys(result.value.rows[0]) : []));
const sampleData = computed(() => samples.value[sampleTable.value] || { columns: [], rows: [] });
const comparison = computed(() => comparisons.value[`${activeDb.value}:${activeQuestion.value}:${activeModelId.value}`] || {});
const selectedModel = computed(() => models.value.find((model) => model.id === selectedModelId.value));
const evaluationCorrect = computed(() => evaluation.value && (evaluation.value.correct ?? evaluation.value.ex));
const completedTools = computed(() => events.value.filter((event) => event.type === 'tool_end').length);
const historicalTrace = computed(() => events.value.some((event) => event.historical));
const sqlParts = computed(() => {
  const pattern = /(--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|\b\d+(?:\.\d+)?\b|\b(?:SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|ON|AS|AND|OR|NOT|NULL|IS|IN|EXISTS|GROUP|BY|ORDER|HAVING|LIMIT|OFFSET|DISTINCT|COUNT|SUM|AVG|MIN|MAX|CASE|WHEN|THEN|ELSE|END|WITH|UNION|ALL|DESC|ASC|CAST|REAL|INTEGER|TEXT|BETWEEN|LIKE)\b)/gi;
  const parts = []; let cursor = 0;
  for (const match of sql.value.matchAll(pattern)) {
    if (match.index > cursor) parts.push({ text: sql.value.slice(cursor, match.index), className: '' });
    const text = match[0];
    parts.push({ text, className: text.startsWith('--') || text.startsWith('/*') ? 'sql-comment' : /^["']/.test(text) ? 'sql-string' : /^\d/.test(text) ? 'sql-number' : 'sql-keyword' });
    cursor = match.index + text.length;
  }
  if (cursor < sql.value.length) parts.push({ text: sql.value.slice(cursor), className: '' });
  return parts;
});

function unwrap(payload, key) {
  if (!payload || typeof payload !== 'object') return payload;
  return payload[key] ?? payload.data ?? payload.result ?? payload;
}

function cloneValue(value) {
  if (value === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
}

function reconstructedEvents(item) {
  const run = item.run || {};
  const output = [];
  let sequence = 0;
  const add = (type, data) => output.push({ id: `history-${item.createdAt || item.at || 'run'}-${sequence++}`, type, data, label: type, historical: true });
  add('status', { state: 'historical_summary', message: '历史汇总：后端未保存原始事件顺序，以下节点按类别展示' });
  for (const name of Array.isArray(run.skills) ? run.skills : []) add('skill', { name, state: 'loaded' });
  if (run.modelRequests) add('model_request', { requestCount: Number(run.modelRequests) });
  for (const tool of Array.isArray(run.toolCalls) ? run.toolCalls : []) {
    add('tool_start', { name: tool.name, callId: tool.callId, args: tool.args });
    add('tool_end', { name: tool.name, callId: tool.callId, result: tool.result, durationMs: tool.durationMs, isError: tool.isError });
  }
  if (run.sql) add('sql', { sql: run.sql });
  if (item.result !== undefined) add('result', item.result);
  if (run.error) add('error', { error: run.error, category: 'agent', stage: 'agent' });
  if (item.result?.failure) add('error', { ...item.result.failure, error: item.result.failure.message });
  if (item.evaluation?.failure) add('error', { ...item.evaluation.failure, error: item.evaluation.failure.message });
  add('complete', { execution: run.error ? 'error' : item.result?.error ? 'error' : run.sql ? 'success' : 'no_sql' });
  return output;
}

function pushHistorySnapshot(questionText, extra = {}) {
  if (!questionText) return;
  const resultSnapshot = cloneValue(result.value) || { columns: [], rows: [] };
  const item = {
    id: events.value.find((event) => event.type === 'status' && event.data?.historyId)?.data.historyId || '',
    question: questionText,
    sql: sql.value,
    result: resultSnapshot,
    resultError: resultError.value,
    dbId: activeDb.value || selectedDb.value,
    at: Date.now(),
    ok: !resultError.value && !failures.value.some((failure) => failure.category === 'agent' || failure.category === 'sql_execution' || failure.category === 'bird_evaluation'),
    method: activeMethod.value,
    modelId: activeModelId.value || selectedModelId.value,
    activeModelId: activeModelId.value || selectedModelId.value,
    events: cloneValue(events.value) || [],
    stats: cloneValue(stats.value) || {},
    evaluation: cloneValue(evaluation.value),
    failures: cloneValue(failures.value) || [],
    activeQuestion: activeQuestion.value || questionText,
    activeMethod: activeMethod.value,
    status: status.value,
    ...extra,
  };
  history.value = [item, ...history.value].slice(0, 30);
}

async function requestJson(path, options = {}) {
  const response = await fetch(`${api}${path}`, { headers: { Accept: 'application/json' }, ...options });
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { message: text }; }
  if (!response.ok) throw new Error(body?.error || body?.message || `请求失败（${response.status}）`);
  return body;
}

async function deleteHistory(item) {
  const key = item.id || item.at;
  if (deletingHistoryIds.value.has(key)) return;
  deletingHistoryIds.value.add(key);
  try {
    if (item.id) await requestJson(`/history/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    history.value = history.value.filter((entry) => entry !== item);
  } catch (error) {
    errorMessage.value = `删除历史记录失败：${error.message}`;
  } finally {
    deletingHistoryIds.value.delete(key);
  }
}

async function loadDatabases() {
  errorMessage.value = '';
  try {
    const body = await requestJson('/databases');
    const list = unwrap(body, 'databases');
    databases.value = Array.isArray(list) ? list : [];
    errorMessage.value = '';
    if (!selectedDb.value && databases.value[0]) selectedDb.value = databases.value[0].id;
  } catch (error) {
    errorMessage.value = error.message;
    databases.value = [];
  }
}

async function waitForApi(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${api}/health`, { cache: 'no-store' });
      if (response.ok) return;
      lastError = new Error(`后端健康检查失败（${response.status}）`);
    } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`NL2SQL 后端未能在启动期限内就绪：${lastError?.message || '连接失败'}`);
}

async function initializeApp() {
  try {
    await waitForApi();
    await Promise.all([loadDatabases(), loadHistory(), loadCases(), loadModels()]);
  } catch (error) {
    errorMessage.value = error.message;
  }
}

async function loadCases() {
  try {
    const body = await requestJson('/cases');
    const list = unwrap(body, 'cases');
    cases.value = Array.isArray(list) ? list : [];
  } catch (error) { cases.value = []; errorMessage.value = `BIRD 演示题目加载失败：${error.message}`; }
}

async function loadModels() {
  try {
    const body = await requestJson('/models');
    const list = unwrap(body, 'models');
    models.value = Array.isArray(list) ? list : [];
    const defaultId = body.selectedModelId || body.defaultModel || body.defaultModelId || models.value[0]?.id || '';
    if (!selectedModelId.value || !models.value.some((model) => model.id === selectedModelId.value)) selectedModelId.value = defaultId;
  } catch { models.value = []; }
}

function selectCase() {
  resetQueryDisplay();
  const item = cases.value.find((entry) => String(entry.id) === String(selectedCase.value));
  if (!item) return;
  if (!databases.value.some((db) => db.id === item.dbId)) {
    selectedCase.value = '';
    errorMessage.value = `演示题 ${item.id} 的数据库 ${item.dbId} 不可用`;
    return;
  }
  errorMessage.value = '';
  selectedDb.value = item.dbId;
  question.value = item.question || '';
}

async function loadHistory() {
  try {
    const body = await requestJson('/history');
    const list = unwrap(body, 'history');
    if (!Array.isArray(list)) return;
    const restored = list.map((item) => {
      const standardCaseId = item.standardCaseId || item.evaluation?.caseId || item.run?.evaluation?.caseId || item.caseId || null;
      const storedEvaluation = item.evaluation || item.run?.evaluation;
      const historicalEvaluation = storedEvaluation
        ? { ...storedEvaluation, ...(standardCaseId && !storedEvaluation.caseId ? { caseId: standardCaseId } : {}), ...(storedEvaluation.ex === undefined && (typeof item.ex === 'boolean' || item.ex === null) ? { ex: item.ex, correct: item.ex } : {}) }
        : (standardCaseId && (typeof item.ex === 'boolean' || item.ex === null) ? { caseId: standardCaseId, ex: item.ex, correct: item.ex, evaluator: 'local-bird-ex' } : null);
      return ({
      id: item.id || '',
      question: item.question || '',
      sql: item.sql || item.run?.sql || '',
      result: item.result && Array.isArray(item.result.rows) ? item.result : { columns: [], rows: [] },
      resultError: item.result?.error || '',
      dbId: item.dbId || '',
      caseId: standardCaseId || '',
      at: Date.parse(item.createdAt || '') || Date.now(),
      ok: !item.run?.error && !item.result?.error && !item.failures?.length && historicalEvaluation?.ex !== false && historicalEvaluation?.correct !== false,
      method: item.method || item.run?.method || 'proposed',
      modelId: item.modelId || item.run?.modelId || item.run?.trace?.model?.id || '',
      historical: true,
      events: reconstructedEvents(item),
      stats: {
        ...(item.run?.usage || {}),
        latencyMs: item.run?.latencyMs ?? null,
        requests: item.run?.modelRequests ?? 0,
        tools: Array.isArray(item.run?.toolCalls) ? item.run.toolCalls.length : 0,
        execution: item.run?.error ? 'error' : item.result?.error ? 'error' : item.run?.sql ? 'success' : 'no_sql',
      },
      evaluation: historicalEvaluation,
      failures: Array.isArray(item.failures) ? item.failures : [
        ...(item.run?.error ? [{ category: 'agent', stage: 'agent', message: item.run.error }] : []),
        ...(item.result?.failure ? [item.result.failure] : []),
        ...(historicalEvaluation?.failure ? [historicalEvaluation.failure] : []),
      ],
      activeQuestion: item.question || '',
      activeMethod: item.method || item.run?.method || 'proposed',
      activeModelId: item.modelId || item.run?.modelId || item.run?.trace?.model?.id || '',
      status: item.run?.error ? '执行失败（历史汇总）' : '完成（历史汇总）',
    });
    }).filter((item) => item.question).slice(0, 30);
    history.value = restored;
    const restoredComparisons = {};
    for (const item of restored) {
      const modelId = item.modelId || item.activeModelId || '';
      const key = `${item.dbId}:${item.question}:${modelId}`;
      if (!restoredComparisons[key]?.[item.method]) {
        restoredComparisons[key] = {
          ...restoredComparisons[key],
          [item.method]: { sql: item.sql, ...item.stats, result: item.result, evaluation: item.evaluation, ok: item.ok, modelId, failures: item.failures || [] },
        };
      }
    }
    comparisons.value = { ...comparisons.value, ...restoredComparisons };
  } catch {
    // A fresh server may not have history yet; local history remains usable.
  }
}

async function loadSchema() {
  if (!selectedDb.value) return;
  const dbId = selectedDb.value;
  schema.value = { tables: [] };
  samples.value = {};
  sampleTable.value = '';
  try {
    const body = await requestJson(`/databases/${encodeURIComponent(dbId)}/schema`);
    if (selectedDb.value !== dbId) return;
    const data = unwrap(body, 'schema') || body;
    schema.value = { ...data, tables: Array.isArray(data?.tables) ? data.tables : [] };
    if (schema.value.tables[0]) expandedTables.value = new Set([schema.value.tables[0].name]);
  } catch (error) {
    errorMessage.value = error.message;
  }
}

function toggleTable(name) {
  const next = new Set(expandedTables.value);
  if (next.has(name)) next.delete(name); else next.add(name);
  expandedTables.value = next;
}

async function loadSample(table) {
  if (samples.value[table]) return;
  const dbId = selectedDb.value;
  try {
    const body = await requestJson(`/databases/${encodeURIComponent(dbId)}/sample?table=${encodeURIComponent(table)}&limit=5`);
    if (selectedDb.value !== dbId) return;
    samples.value = { ...samples.value, [table]: unwrap(body, 'sample') || body };
  } catch (error) { errorMessage.value = error.message; }
}

function addEvent(type, data, at = Date.now()) {
  const label = typeof data === 'string' ? data : data?.message || data?.status || data?.name || type;
  events.value.push({ id: `${at}-${events.value.length}`, type, data, label, at });
}

function eventLabel(event) {
  if (event.type === 'tool_start') return `调用工具：${event.data?.name || event.data?.toolName || event.label}`;
  if (event.type === 'tool_end') return `${event.data?.name || '工具'} 返回${event.data?.isError ? '错误' : '结果'}`;
  if (event.type === 'skill') return `使用 Skill：${event.data?.name || event.label}`;
  if (event.type === 'sql') return '生成 SQL';
  if (event.type === 'result') return 'SQL 执行完成';
  if (event.type === 'complete') return '任务完成';
  if (event.type === 'model_request') return event.historical ? `模型请求合计：${event.data?.requestCount || 0} 次` : `模型请求 #${event.data?.requestNumber || ''}`;
  if (event.type === 'evaluation') return 'BIRD 评测完成';
  if (event.type === 'status') return event.data?.state === 'historical_summary' ? event.data.message : (({ starting: '开始查询', agent_completed: 'SQL 已生成', completed_with_error: 'Agent 返回错误' })[event.data?.state] || event.label);
  if (event.type === 'error') return `${failureLabel(event.data?.category)}错误`;
  return event.label;
}

function failureLabel(category) {
  return ({ agent: 'Agent / 模型请求', http: '请求', sql_execution: 'SQL 执行', bird_evaluation: 'BIRD EX 评测' })[category] || '任务';
}

function recordFailure(input, fallbackCategory = 'agent') {
  const failure = input?.failure && typeof input.failure === 'object' ? input.failure : input;
  const category = failure?.category || fallbackCategory;
  const message = failure?.message || failure?.error || input?.error || '未提供详细错误信息';
  const item = { category, stage: failure?.stage || '', code: failure?.code || '', message: String(message) };
  const key = `${item.category}:${item.code}:${item.message}`;
  if (!failures.value.some((entry) => `${entry.category}:${entry.code}:${entry.message}` === key)) failures.value.push(item);
  return item;
}

function modelLabel(modelId) {
  return models.value.find((model) => model.id === modelId)?.name || modelId || '服务端默认模型';
}

function comparisonOutcome(item) {
  if (item.failures?.some((failure) => failure.category === 'agent')) return 'Agent / 模型请求失败';
  if (item.failures?.some((failure) => failure.category === 'http')) return 'HTTP 请求失败';
  if (item.failures?.some((failure) => failure.category === 'sql_execution')) return 'SQL 执行失败';
  if (item.failures?.some((failure) => failure.category === 'bird_evaluation')) return 'BIRD EX 未完成';
  if (item.evaluation?.ex === true || item.evaluation?.correct === true) return 'BIRD EX 正确';
  if (item.evaluation?.ex === false || item.evaluation?.correct === false) return 'BIRD EX 不正确';
  if (item.evaluation?.error) return 'BIRD EX 未完成';
  if (!item.sql) return '未生成 SQL';
  return item.execution === 'error' || !item.ok ? '有执行错误' : '已执行；答案正确性未评估';
}

function normalizeEvent(event) {
  const type = event?.type || event?.event || 'status';
  const data = event?.data ?? event?.payload ?? event;
  return { type, data };
}

function applyEvent(event) {
  const { type, data } = normalizeEvent(event);
  addEvent(type, data);
  const payload = data && typeof data === 'object' ? data : {};
  if (type === 'status') status.value = payload.message || payload.status || ({ starting: '正在启动 Pi Agent', agent_completed: 'SQL 已生成', completed_with_error: 'Agent 返回错误' })[payload.state] || payload.state || String(data || '执行中');
  if (type === 'model_request') {
    stats.value = { ...stats.value, requests: payload.requestNumber || stats.value.requests + 1 };
    status.value = `模型请求 ${stats.value.requests}`;
  }
  if (type === 'skill') status.value = `正在使用 ${payload.name || 'Skill'}`;
  if (type === 'tool_start') status.value = `调用 ${payload.name || payload.toolName || '工具'}`;
  if (type === 'tool_end') stats.value = { ...stats.value, tools: completedTools.value };
  if (type === 'sql') sql.value = payload.sql || (typeof data === 'string' ? data : sql.value);
  if (type === 'result') {
    const value = payload.result || payload;
    if (value && (Array.isArray(value.rows) || Array.isArray(value.columns))) result.value = { columns: value.columns || [], rows: value.rows || [] };
    resultError.value = value?.error || payload.error || '';
    if (value?.failure || payload.failure) recordFailure(value?.failure || payload.failure, 'sql_execution');
    stats.value = { ...stats.value, execution: resultError.value ? 'error' : 'success' };
  }
  if (type === 'stats' || type === 'complete') {
    const usage = payload.usage || payload;
    const toolCount = Array.isArray(payload.toolCalls) ? payload.toolCalls.length : payload.toolCalls;
    stats.value = { ...stats.value, input: usage.input ?? usage.inputTokens ?? stats.value.input, output: usage.output ?? usage.outputTokens ?? stats.value.output, total: usage.total ?? usage.totalTokens ?? stats.value.total, latencyMs: payload.latencyMs ?? usage.latencyMs ?? stats.value.latencyMs, requests: payload.modelRequests ?? payload.requests ?? usage.requests ?? stats.value.requests, tools: toolCount ?? usage.tools ?? stats.value.tools, execution: payload.execution ?? stats.value.execution };
    if (payload.sql) sql.value = payload.sql;
    if (payload.evaluation) evaluation.value = payload.evaluation;
    if (Array.isArray(payload.failures)) payload.failures.forEach((failure) => recordFailure(failure));
    if (type === 'complete') {
      completed.value = true;
      if (payload.result?.rows) result.value = payload.result;
      if (payload.result?.error) resultError.value = payload.result.error;
    }
  }
  if (type === 'evaluation') {
    evaluation.value = payload;
    if (payload.failure) recordFailure(payload.failure, 'bird_evaluation');
    else if (payload.error && (payload.ex === null || payload.ex === undefined)) recordFailure({ category: 'bird_evaluation', stage: 'bird_ex', message: payload.error }, 'bird_evaluation');
  }
  if (type === 'error') {
    const failure = recordFailure(payload, 'agent');
    if (failure.category === 'sql_execution') {
      resultError.value = failure.message;
      stats.value = { ...stats.value, execution: 'error' };
    }
  }
}

async function consumeSse(response) {
  if (!response.body) throw new Error('后端未返回流式响应');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    const chunks = buffer.split(/\r?\n\r?\n/);
    buffer = chunks.pop() || '';
    for (const chunk of chunks) {
      const eventName = chunk.match(/(?:^|\r?\n)event:\s*([^\r\n]+)/)?.[1]?.trim();
      const dataLines = chunk.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
      if (!dataLines.length) continue;
      const raw = dataLines.join('\n');
      try { applyEvent({ type: eventName || 'status', data: JSON.parse(raw) }); } catch { applyEvent({ type: eventName || 'status', data: raw }); }
    }
    if (done) break;
  }
  if (buffer.trim()) {
    const eventName = buffer.match(/(?:^|\r?\n)event:\s*([^\r\n]+)/)?.[1]?.trim();
    const raw = buffer.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
    if (raw) { try { applyEvent({ type: eventName || 'status', data: JSON.parse(raw) }); } catch { applyEvent({ type: eventName || 'status', data: raw }); } }
  }
}

async function runQuery() {
  if (running.value || !question.value.trim()) return;
  if (!selectedDb.value) { errorMessage.value = '请先选择数据库'; return; }
  running.value = true; status.value = '正在连接 Agent…'; errorMessage.value = ''; resultError.value = ''; failures.value = [];
  events.value = []; sql.value = ''; result.value = { columns: [], rows: [] };
  stats.value = { input: null, output: null, total: null, latencyMs: null, requests: 0, tools: 0, execution: '运行中' };
  evaluation.value = null;
  completed.value = false;
  const currentQuestion = question.value.trim();
  activeQuestion.value = currentQuestion;
  activeMethod.value = mode.value;
  activeModelId.value = selectedModelId.value;
  activeDb.value = selectedDb.value;
  let selectedCaseId = null;
  let historySaved = false;
  try {
    const selectedCaseData = cases.value.find((entry) => String(entry.id) === String(selectedCase.value) && entry.dbId === selectedDb.value && entry.question?.trim() === currentQuestion);
    selectedCaseId = selectedCaseData?.id || null;
    // Each request gets an independent Pi session. Display history stays in
    // the browser; unrelated previous questions are never sent to the model.
    const response = await fetch(`${api}/query`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify({ question: currentQuestion, dbId: activeDb.value, method: activeMethod.value, ...(activeModelId.value ? { modelId: activeModelId.value } : {}), ...(selectedCaseData ? { caseId: selectedCaseData.id } : {}) }) });
    if (!response.ok) {
      let message = `查询请求失败（${response.status}）`;
      try {
        const body = await response.json(); message = body.error || body.message || message;
        recordFailure(body.failure || { category: 'http', stage: 'request', message }, 'http');
      } catch { recordFailure({ category: 'http', stage: 'request', message }, 'http'); }
      throw new Error(message);
    }
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('text/event-stream')) await consumeSse(response);
    else {
      const body = await response.json();
      const entries = Array.isArray(body?.events) ? body.events : [body];
      entries.forEach(applyEvent);
    }
    if (!completed.value && !resultError.value && !failures.value.length) throw new Error('连接已中断，未收到任务完成事件。请检查后端日志。');
    status.value = resultError.value ? 'SQL 执行失败' : failures.value.some((failure) => failure.category === 'agent') ? 'Agent / 模型请求失败' : failures.value.some((failure) => failure.category === 'bird_evaluation') ? '查询完成，BIRD EX 评测失败' : failures.value.length ? '完成（有告警）' : '完成';
    stats.value = { ...stats.value, tools: completedTools.value || stats.value.tools };
    const key = `${activeDb.value}:${currentQuestion}:${activeModelId.value}`;
    comparisons.value = { ...comparisons.value, [key]: { ...comparisons.value[key], [activeMethod.value]: { sql: sql.value, ...stats.value, result: JSON.parse(JSON.stringify(result.value)), evaluation: evaluation.value, ok: failures.value.length === 0, modelId: activeModelId.value, failures: cloneValue(failures.value) } } };
    pushHistorySnapshot(currentQuestion, { caseId: selectedCaseId });
    historySaved = true;
    question.value = '';
  } catch (error) {
    const alreadyReported = failures.value.some((failure) => failure.message === error.message);
    if (!alreadyReported) recordFailure({ category: 'http', stage: 'request', message: error.message }, 'http');
    status.value = '请求失败';
    addEvent('error', failures.value.at(-1));
    if (!historySaved) pushHistorySnapshot(currentQuestion, { caseId: selectedCaseId });
  }
  finally { running.value = false; await nextTick(); composer.value?.focus(); }
}

async function restoreHistory(item) {
  if (running.value) return;
  restoringHistory.value = true;
  selectedCase.value = item.caseId || '';
  mode.value = item.method || item.activeMethod || 'proposed';
  activeQuestion.value = item.activeQuestion || item.question;
  activeMethod.value = item.activeMethod || item.method || 'proposed';
  activeModelId.value = item.activeModelId || item.modelId || '';
  if (models.value.some((model) => model.id === activeModelId.value)) selectedModelId.value = activeModelId.value;
  activeDb.value = item.dbId || selectedDb.value;
  question.value = item.question || '';
  sql.value = item.sql || '';
  result.value = cloneValue(item.result) || { columns: [], rows: [] };
  resultError.value = item.resultError || '';
  stats.value = cloneValue(item.stats) || { input: null, output: null, total: null, latencyMs: null, requests: 0, tools: 0, execution: item.ok ? 'success' : 'error' };
  events.value = cloneValue(item.events) || [];
  failures.value = cloneValue(item.failures) || [];
  if (!failures.value.length) {
    for (const event of events.value.filter((entry) => entry.type === 'error')) recordFailure(event.data, 'agent');
    if (item.resultError) recordFailure({ category: 'sql_execution', message: item.resultError }, 'sql_execution');
  }
  evaluation.value = cloneValue(item.evaluation);
  status.value = item.status || (item.ok ? '完成（历史汇总）' : '执行失败（历史汇总）');
  sampleTable.value = '';
  if (item.dbId && databases.value.some((db) => db.id === item.dbId)) selectedDb.value = item.dbId;
  await nextTick();
  restoringHistory.value = false;
}
function runOtherMethod() { if (!activeQuestion.value || running.value) return; question.value = activeQuestion.value; mode.value = activeMethod.value === 'baseline' ? 'proposed' : 'baseline'; void runQuery(); }
async function showSample(table) { sampleTable.value = table; await loadSample(table); }
async function copySql() { try { if (sql.value) await navigator.clipboard?.writeText(sql.value); } catch { errorMessage.value = '复制失败，请手动选择 SQL 复制'; } }
async function rerunSql() {
  if (!sql.value || !activeDb.value || running.value) return;
  try { const body = await requestJson('/sql/execute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dbId: activeDb.value, sql: sql.value }) }); applyEvent({ type: 'result', data: unwrap(body, 'result') || body }); }
  catch (error) { resultError.value = error.message; recordFailure({ category: 'sql_execution', stage: 'sql_execution', message: error.message }, 'sql_execution'); stats.value = { ...stats.value, execution: 'error' }; }
}
function formatCell(value) { return value === null || value === undefined ? 'NULL' : String(value); }
function formatTokens(value) { return value === null || value === undefined ? '—' : Number(value).toLocaleString(); }
function pretty(value) { return typeof value === 'string' ? value : JSON.stringify(value, null, 2); }
function executionLabel(value) { return ({ success: '执行成功', error: '执行失败', no_sql: '未生成 SQL' })[value] || value; }

function resetQueryDisplay() {
  activeQuestion.value = ''; activeDb.value = ''; activeModelId.value = '';
  events.value = []; sql.value = ''; result.value = { columns: [], rows: [] };
  resultError.value = ''; evaluation.value = null; failures.value = [];
  stats.value = { input: null, output: null, total: null, latencyMs: null, requests: 0, tools: 0, execution: '—' };
  status.value = '就绪'; completed.value = false;
}

watch(selectedDb, () => {
  if (!running.value && !restoringHistory.value) {
    const preset = cases.value.find((item) => String(item.id) === String(selectedCase.value));
    if (preset && preset.dbId !== selectedDb.value) {
      selectedCase.value = '';
      if (question.value.trim() === preset.question.trim()) question.value = '';
    }
    resetQueryDisplay();
  }
  void loadSchema();
});
onMounted(() => { void initializeApp(); });
</script>

<template>
  <div class="app-shell">
    <header class="topbar">
      <div class="brand-mark">π</div>
      <div><h1>Pi NL2SQL Agent</h1><p>Skills / Tools 驱动的可观测 SQL 助手</p></div>
      <div class="topbar-spacer" />
          <div class="live-badge"><span class="pulse" /> {{ running ? `${activeMethod === 'baseline' ? 'Baseline' : 'Agent'} 执行中` : '系统就绪' }}</div>
    </header>
    <div class="workspace">
      <aside class="sidebar left-panel">
        <section class="panel-section db-section">
          <div class="section-title"><span>数据库</span><button class="icon-button" title="刷新" @click="loadDatabases">↻</button></div>
          <select v-model="selectedDb" class="db-select" :disabled="running"><option value="" disabled>选择 BIRD 数据库</option><option v-for="db in databases" :key="db.id" :value="db.id">{{ db.name || db.id }}</option></select>
          <div v-if="selectedDatabase" class="db-meta"><span class="dot green" /> {{ selectedDatabase.name || selectedDatabase.id }}<small>{{ selectedDatabase.id }}</small></div>
          <label v-if="cases.length" class="case-label" for="bird-case">BIRD 标准题目 · 演示案例</label>
          <select v-if="cases.length" id="bird-case" v-model="selectedCase" class="db-select case-select" :disabled="running" @change="selectCase">
            <option value="">自由提问</option>
            <optgroup v-for="group in caseGroups" :key="group.difficulty" :label="group.label">
              <option v-for="item in group.cases" :key="item.id" :value="item.id">{{ item.id }} · {{ item.difficulty }} · {{ item.dbId }} · {{ item.demo.label }}</option>
            </optgroup>
          </select>
          <div v-if="selectedDemoCase" :key="selectedDemoCase.id" class="case-history" aria-label="所选演示题的历史实验参考">
            <strong>历史实验参考 · {{ selectedDemoCase.demo.label }}</strong>
            <p>{{ selectedDemoCase.demo.historical.runDate }} · {{ selectedDemoCase.demo.historical.provider }} / {{ selectedDemoCase.demo.historical.model }} · thinking off</p>
            <p>Baseline：EX {{ selectedDemoCase.demo.historical.baseline.ex ? '匹配' : '不匹配' }} · {{ formatTokens(selectedDemoCase.demo.historical.baseline.totalTokens) }} Token</p>
            <p>Agent：EX {{ selectedDemoCase.demo.historical.agent.ex ? '匹配' : '不匹配' }} · {{ formatTokens(selectedDemoCase.demo.historical.agent.totalTokens) }} Token</p>
            <p>仅供历史参考；本次结果以实时执行与 EX 评测为准。</p>
            <details>
              <summary>案例解读与实验口径</summary>
              <p>{{ selectedDemoCase.demo.note }}</p>
              <p>{{ selectedDemoCase.demo.historical.scope }}</p>
              <p>记录：{{ selectedDemoCase.demo.historical.source }}</p>
            </details>
          </div>
        </section>
        <section class="panel-section schema-section">
          <button class="section-title collapsible" @click="schemaOpen = !schemaOpen"><span>Schema 浏览 <em>{{ tableCount }}</em></span><span>{{ schemaOpen ? '⌃' : '⌄' }}</span></button>
          <div v-if="schemaOpen" class="schema-tree">
            <div v-for="table in schema.tables" :key="table.name" class="table-node">
              <button class="table-head" @click="toggleTable(table.name); loadSample(table.name)"><span>{{ expandedTables.has(table.name) ? '▾' : '▸' }}</span><strong>{{ table.name }}</strong><small>{{ table.columns?.length || 0 }}</small></button>
              <div v-if="expandedTables.has(table.name)" class="column-list">
                <div v-for="column in table.columns || []" :key="column.name" class="column-row"><span class="column-key">{{ column.pk ? '🔑' : '·' }}</span><span>{{ column.name }}<small v-if="column.notNull" class="not-null" title="NOT NULL"> *</small></span><code>{{ column.type || 'TEXT' }}</code></div>
                <div v-for="(foreignKey, index) in table.foreignKeys || []" :key="index" class="foreign-key">↗ {{ foreignKey.from }} → {{ foreignKey.table }}.{{ foreignKey.to }}</div>
                <button class="sample-button" @click="showSample(table.name)">查看 {{ samples[table.name]?.rows?.length || 5 }} 行样例</button>
              </div>
            </div>
            <div v-if="!schema.tables.length" class="empty-state">选择数据库后加载 Schema</div>
          </div>
        </section>
        <section class="panel-section history-section">
          <button class="section-title collapsible" @click="historyOpen = !historyOpen"><span>查询历史 <em>{{ history.length }}</em></span><span>{{ historyOpen ? '⌃' : '⌄' }}</span></button>
          <div v-if="historyOpen" class="history-list">
            <div v-for="item in history" :key="item.id || item.at" class="history-row">
              <button class="history-item" @click="restoreHistory(item)"><span class="history-status" :class="item.ok ? 'ok' : 'bad'">{{ item.ok ? '✓' : '!' }}</span><span class="history-copy"><span :title="item.caseId ? `题号 ${item.caseId}：${item.question}` : `自由提问：${item.question}`">{{ item.caseId ? `#${item.caseId} · ` : '自由提问 · ' }}{{ item.question }}</span><small>{{ item.method === 'baseline' ? 'Baseline' : 'Agent' }} · {{ modelLabel(item.modelId) }} · {{ formatTokens(item.stats?.total) }} tokens</small></span></button>
              <button class="history-delete" :disabled="deletingHistoryIds.has(item.id || item.at)" :aria-label="`删除历史记录：${item.question}（${item.method === 'baseline' ? 'Baseline' : 'Agent'}）`" title="删除这条历史记录" @click.stop="deleteHistory(item)">×</button>
            </div>
            <div v-if="!history.length" class="empty-state">还没有查询记录</div>
          </div>
        </section>
      </aside>

      <main class="main-panel">
        <div class="conversation-head"><div><span class="eyebrow">自然语言查询</span><h2>向数据库提问</h2></div><div class="query-controls"><label class="model-picker" for="model-picker">模型<select id="model-picker" v-model="selectedModelId" class="db-select model-select" :disabled="running || !models.length"><option v-for="model in models" :key="model.id" :value="model.id">{{ model.name || model.id }} · {{ model.validation === 'tested' ? '已验证' : '实验' }}</option><option v-if="!models.length" value="">服务端默认模型</option></select></label><div class="mode-switch"><button :disabled="running" :class="{ active: mode === 'proposed' }" title="Pi Agent，可使用 Skills 和数据库 Tools；可能进行额外工具往返" @click="mode = 'proposed'">Agent</button><button :disabled="running" :class="{ active: mode === 'baseline' }" title="直接模型调用，提供完整 Schema，不启用自定义 Skills/Tools" @click="mode = 'baseline'">Baseline</button></div></div></div>
          <div class="mode-explainer"><strong>{{ mode === 'baseline' ? 'Baseline · 直接生成' : 'Agent · Skills / Tools 增强' }}</strong><span v-if="mode === 'baseline'">一次模型调用读取完整紧凑 Schema，直接生成 SQL。</span><span v-else>本地召回相关 Schema 并保留连接路径；编译失败时恢复完整 Schema 和工具。结果正确性需要标准题评测。</span><small>{{ selectedModel?.description || '使用服务器当前默认模型。' }}</small><small v-if="selectedModel?.tools === 'unverified'">此模型的 Pi 工具调用兼容性尚未验证。</small><small v-else-if="selectedModel?.tools === 'smoke-tested'">该模型已有单个真实 BIRD 工具调用冒烟通过；准确率、稳定性和速度仍需多题对照。</small></div>
        <div class="chat-area">
          <div v-if="!events.length && !sql" class="welcome"><div class="welcome-icon">⌁</div><h3>开始一次可观测的 NL2SQL 查询</h3><p>Agent 会实时展示 Skill、Tool、SQL 验证和执行结果。</p><div class="suggestions"><button @click="question = '请统计每个地区的记录数量，并按数量降序排列'">统计各地区记录数量</button><button @click="question = '找出排名最高的前十条记录，并展示名称和数值'">查询 Top 10</button></div></div>
          <div v-else class="conversation-card"><div class="user-bubble"><span class="avatar user">U</span><div><div class="message-meta">你 · {{ activeMethod === 'proposed' ? 'Agent' : 'Baseline' }} · {{ modelLabel(activeModelId) }}</div><p>{{ activeQuestion || '本次查询' }}</p></div></div><div class="agent-status"><span class="avatar agent">π</span><div class="status-content"><div class="message-meta">{{ activeMethod === 'proposed' ? 'Pi Agent' : '直接模型调用' }} <span class="status-pill" :class="{ running }">{{ status }}</span></div><div class="status-line"><span class="status-dot" :class="{ running }" />{{ events.length }} 个可观测事件 · {{ traceCount }} 个轨迹节点</div></div></div></div>
          <div v-if="sql" class="card sql-card"><div class="card-heading"><span>生成的 SQL <em>{{ modelLabel(activeModelId) }}</em></span><div><button class="text-button" @click="copySql">复制</button><button class="text-button" @click="rerunSql">重新执行</button></div></div><pre><code><span v-for="(part, index) in sqlParts" :key="index" :class="part.className">{{ part.text }}</span></code></pre></div>
          <div v-if="resultError" class="error-banner"><strong>SQL 执行错误</strong><span>⚠ {{ resultError }}</span><small>模型已经生成 SQL，但 SQLite 未能成功执行。可以检查数据库 Schema 或错误信息后修改 SQL。</small></div>
          <div v-if="failures.some((failure) => failure.category === 'agent')" class="error-banner agent-error"><strong>Agent / 模型请求错误</strong><span v-for="(failure, index) in failures.filter((item) => item.category === 'agent')" :key="index">{{ failure.message }}<small v-if="failure.code">{{ failure.code }} · {{ failure.stage }}</small></span></div>
          <div v-if="failures.some((failure) => failure.category === 'http')" class="error-banner agent-error"><strong>HTTP 请求错误</strong><span v-for="(failure, index) in failures.filter((item) => item.category === 'http')" :key="index">{{ failure.message }}<small v-if="failure.code">{{ failure.code }} · {{ failure.stage }}</small></span></div>
          <div v-if="visibleColumns.length || hasRows" class="card result-card"><div class="card-heading"><span>查询结果 <em>{{ result.rows?.length || 0 }} 行</em></span><span class="execution-state" :class="{ success: !resultError }">{{ resultError ? '失败' : '执行成功' }}</span></div><div class="table-wrap"><table><thead><tr><th v-for="column in visibleColumns" :key="column">{{ column }}</th></tr></thead><tbody><tr v-for="(row, index) in result.rows" :key="index"><td v-for="column in visibleColumns" :key="column">{{ formatCell(row[column]) }}</td></tr></tbody></table></div></div>
          <div v-if="failures.some((failure) => failure.category === 'bird_evaluation')" class="error-banner evaluation-error"><strong>BIRD EX 评测错误</strong><span v-for="(failure, index) in failures.filter((item) => item.category === 'bird_evaluation')" :key="index">{{ failure.message }}</span><small>这是标准答案结果对比步骤失败，不代表 SQL 执行本身失败。</small></div>
          <div v-if="evaluation" class="evaluation-banner" :class="{ correct: evaluationCorrect === true }">BIRD EX：{{ evaluationCorrect === true ? '正确' : evaluationCorrect === false ? '不正确' : '无法评测' }}<span v-if="evaluation.error"> · {{ evaluation.error }}</span></div>
          <div v-if="sql && !running && !evaluation && !failures.some((failure) => failure.category === 'agent')" class="result-note">执行成功表示 SQL 可以运行；普通问题的答案正确性需要结合问题核对。</div>
          <div v-if="activeQuestion && !running" class="card compare-card"><div class="card-heading"><span>同题方法对比 · {{ modelLabel(activeModelId) }}</span><button class="text-button" @click="runOtherMethod">运行 {{ activeMethod === 'baseline' ? 'Agent' : 'Baseline' }}</button></div><div class="comparison-grid"><div v-for="(label, key) in { baseline: 'Baseline', proposed: 'Agent' }" :key="key" class="comparison-method"><strong>{{ label }}</strong><template v-if="comparison[key]"><span>{{ formatTokens(comparison[key].total) }} Tokens · {{ comparison[key].latencyMs == null ? '—' : `${(comparison[key].latencyMs / 1000).toFixed(2)}s` }}</span><span>{{ comparison[key].tools }} 次工具调用</span><span>{{ comparisonOutcome(comparison[key]) }}</span><details><summary>查看 SQL</summary><pre>{{ comparison[key].sql || '未生成 SQL' }}</pre></details></template><span v-else class="muted">尚未运行</span></div></div><div class="comparison-note">两个模式都使用相同模型和数据库。性能差异主要反映各自执行路径；查询正确性只由 BIRD EX 标准题评测，普通问题不推断正确性。</div></div>
          <div v-if="sampleTable" class="card sample-card"><div class="card-heading"><span>{{ sampleTable }} · 样例数据</span><button class="text-button" @click="sampleTable = ''">关闭</button></div><div class="table-wrap"><table><thead><tr><th v-for="column in sampleData.columns" :key="column">{{ column }}</th></tr></thead><tbody><tr v-for="(row, index) in sampleData.rows" :key="index"><td v-for="column in sampleData.columns" :key="column">{{ formatCell(row[column]) }}</td></tr></tbody></table></div></div>
        </div>
        <div class="composer"><textarea ref="composer" v-model="question" :disabled="running" placeholder="用自然语言描述你想查询的数据…" rows="2" @keydown.enter.exact.prevent="runQuery" /><div class="composer-footer"><span class="composer-hint">Enter 发送 · Shift + Enter 换行</span><button class="send-button" :disabled="running || !question.trim()" @click="runQuery"><span>{{ running ? '运行中…' : '发送' }}</span><span>➤</span></button></div></div>
      </main>

      <aside class="sidebar right-panel">
        <section class="panel-section trace-section"><button class="section-title collapsible" @click="traceOpen = !traceOpen"><span>执行轨迹 <em>{{ events.length }}</em></span><span>{{ traceOpen ? '⌃' : '⌄' }}</span></button><div v-if="traceOpen" class="trace-list"><div v-if="historicalTrace" class="trace-history-note">历史汇总：后端未保存原始事件顺序，以下节点按类别展示。</div><div v-for="event in events" :key="event.id" class="trace-item" :class="event.type"><span class="trace-icon">{{ event.type === 'skill' ? '✦' : event.type.includes('tool') ? '⚙' : event.type === 'sql' ? '⌘' : event.type === 'result' ? '✓' : '•' }}</span><div class="trace-body"><div class="trace-label">{{ eventLabel(event) }}</div><details v-if="event.type === 'tool_start' && event.data?.args" class="trace-payload"><summary>查看参数</summary><pre>{{ pretty(event.data.args) }}</pre></details><details v-if="event.type === 'tool_end' && event.data?.result" class="trace-payload"><summary>查看返回 {{ event.data?.durationMs != null ? `· ${event.data.durationMs}ms` : '' }}</summary><pre>{{ pretty(event.data.result) }}</pre></details></div></div><div v-if="!events.length" class="empty-state">查询后显示实时轨迹</div></div></section>
        <section class="panel-section metrics-section"><div class="section-title"><span>性能统计</span><span class="live-label">LIVE</span></div><div class="metric-grid"><div class="metric"><span>Input Tokens</span><strong>{{ formatTokens(stats.input) }}</strong></div><div class="metric"><span>Output Tokens</span><strong>{{ formatTokens(stats.output) }}</strong></div><div class="metric"><span>Total Tokens</span><strong>{{ formatTokens(stats.total) }}</strong></div><div class="metric"><span>模型请求</span><strong>{{ stats.requests || 0 }}</strong></div><div class="metric"><span>工具调用</span><strong>{{ stats.tools || 0 }}</strong></div><div class="metric"><span>耗时</span><strong>{{ stats.latencyMs == null ? '—' : `${(stats.latencyMs / 1000).toFixed(2)}s` }}</strong></div></div><div class="metric-footer"><span>SQL 状态</span><span class="execution-state" :class="{ success: stats.execution === 'success' || stats.execution === '执行成功' }">{{ executionLabel(stats.execution) }}</span></div></section>
        <section class="panel-section skills-section"><div class="section-title"><span>已配置 Skills</span></div><div class="skill-chip-list"><span class="skill-chip">Schema Linking</span><span class="skill-chip">SQL Planning</span><span class="skill-chip">SQL Verification</span></div></section>
      </aside>
    </div>
    <div v-if="errorMessage" class="toast-error">{{ errorMessage }} <button @click="errorMessage = ''">×</button></div>
  </div>
</template>

<style scoped>
.query-controls { display: flex; align-items: flex-end; gap: 10px; }
.model-picker { width: 205px; color: #7f95ac; font-size: 9px; }
.model-select { margin-top: 5px; padding: 7px 8px; font-size: 10px; }
.mode-explainer { display: flex; flex-direction: column; gap: 4px; padding: 10px 32px; border-bottom: 1px solid #1d2b3d; color: #8ca2b9; background: #0d1927; font-size: 10px; line-height: 1.5; }
.mode-explainer strong { color: #b9d9f4; font-size: 11px; }
.mode-explainer small { color: #627c97; font-size: 9px; }
.error-banner { display: flex; flex-direction: column; gap: 4px; line-height: 1.5; }
.error-banner strong { font-size: 11px; }
.error-banner small { color: #d6908b; font-size: 9px; }
.agent-error { border-color: #795b36; color: #f3ca8a; background: #32291c; }
.agent-error small { color: #ba9b66; }
.evaluation-error { border-color: #5d4e82; color: #c7b5f1; background: #261f35; }
.evaluation-error small { color: #a092c6; }
.comparison-note { padding: 0 12px 11px; color: #687f96; font-size: 9px; line-height: 1.45; }
@media (max-width: 1200px) {
  .mode-explainer { padding-left: 21px; padding-right: 21px; }
  .model-picker { width: 165px; }
}
@media (max-width: 900px) {
  .query-controls { flex-direction: column; align-items: stretch; }
  .model-picker { width: 100%; }
  .mode-switch { justify-content: center; }
}
</style>
