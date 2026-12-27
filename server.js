import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs/promises';
import { existsSync, mkdirSync } from 'fs';
import { createCrawler } from './crawler.js';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import { createRateLimiter } from './rate-limiter.js';

const STEAMWEBAPI_BASE_URL = 'https://www.steamwebapi.com/steam/api';
const STEAM_API_BASE_URL = 'https://api.steampowered.com/';
const MONTUGA_BASE_URL = 'https://montuga.com/api/IPricing/inventory';
const APP_ID = 730;
const USD_TO_BRL_RATE = 5.25;
const HIGH_VALUE_THRESHOLD_BRL = 3000;
const CASE_PERCENTAGE_THRESHOLD_DEFAULT = 60;
const JOB_RETENTION_MS = 5 * 60 * 1000;

function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

// Faixa de valor aceita no relatório (BRL). Contas fora dela são excluídas.
const MIN_INVENTORY_BRL_DEFAULT = envNumber('MIN_INVENTORY_BRL', 1000);
const MAX_INVENTORY_BRL_DEFAULT = envNumber('MAX_INVENTORY_BRL', 8000);

// Ritmo das APIs (fixo). Ajuste pelas variáveis de ambiente no Render.
// Um 429 não muda o ritmo: só a consulta afetada espera e repete, e o painel conta quantos 429 houve.
const steamApiLimiter = createRateLimiter({
  name: 'Steam',
  concurrency: envNumber('STEAM_API_CONCURRENCY', 4),
  minIntervalMs: envNumber('STEAM_API_MIN_INTERVAL_MS', 150),
});
const steamWebApiLimiter = createRateLimiter({
  name: 'SteamWebAPI',
  concurrency: envNumber('STEAMWEBAPI_CONCURRENCY', 2),
  minIntervalMs: envNumber('STEAMWEBAPI_MIN_INTERVAL_MS', 600),
});
// A Montuga aceita no máximo 2 requisições em andamento por chave (regra deles desde out/2026).
// Qualquer valor maior em MONTUGA_CONCURRENCY é reduzido para 2, senão toda consulta extra leva 429.
const MONTUGA_MAX_IN_FLIGHT = 2;
const montugaConcurrencyRequested = envNumber('MONTUGA_CONCURRENCY', MONTUGA_MAX_IN_FLIGHT);
if (montugaConcurrencyRequested > MONTUGA_MAX_IN_FLIGHT) {
  console.warn(`⚠️  MONTUGA_CONCURRENCY=${montugaConcurrencyRequested} acima do limite da Montuga; usando ${MONTUGA_MAX_IN_FLIGHT}.`);
}
const montugaLimiter = createRateLimiter({
  name: 'Montuga',
  concurrency: Math.min(montugaConcurrencyRequested, MONTUGA_MAX_IN_FLIGHT),
  minIntervalMs: envNumber('MONTUGA_MIN_INTERVAL_MS', 600),
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROOT_DIR = __dirname;
const DIST_DIR = path.join(ROOT_DIR, 'dist');
// Pasta de dados (histórico, relatórios, configurações). No Render, aponte DATA_DIR para um
// disco persistente (ex.: /var/data) para os relatórios sobreviverem a deploys e reinícios.
const DATA_DIR = (process.env.DATA_DIR || '').trim() || ROOT_DIR;
if (DATA_DIR !== ROOT_DIR) {
  try { mkdirSync(DATA_DIR, { recursive: true }); } catch (error) { console.warn('Não foi possível criar DATA_DIR:', error); }
}
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const REPORTS_DIR = path.join(DATA_DIR, 'reports');

const STEAMWEBAPI_KEY = process.env.STEAMWEBAPI_KEY;
const MONTUGA_API_KEY = process.env.MONTUGA_API_KEY;
const STEAM_API_KEY = process.env.STEAM_API_KEY;
const PANEL_PASSWORD = (process.env.PANEL_PASSWORD || '').trim();

if (!STEAM_API_KEY) {
  console.error('\n❌ Falha na inicialização: defina a variável STEAM_API_KEY.');
  process.exit(1);
}
if (!STEAMWEBAPI_KEY) {
  console.warn('\n⚠️  STEAMWEBAPI_KEY não definida. A aba Steam Web API não funcionará.');
}
if (!MONTUGA_API_KEY) {
  console.warn('\n⚠️  MONTUGA_API_KEY não definida. A aba Montuga API não funcionará.');
}

if (!globalThis.fetch) {
  console.error('\n❌ A API Fetch não está disponível. Utilize Node.js 18+.');
  process.exit(1);
}

// ----------------- Configurações em tempo real -----------------
const SETTINGS_FILE = path.join(DATA_DIR, 'panel_settings.json');
let runtimeSettings = {
  caseThreshold: CASE_PERCENTAGE_THRESHOLD_DEFAULT,
  webhookUrl: '',
  minValueBRL: MIN_INVENTORY_BRL_DEFAULT,
  maxValueBRL: MAX_INVENTORY_BRL_DEFAULT,
};

async function loadPanelSettings() {
  try {
    const raw = await fs.readFile(SETTINGS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    runtimeSettings = { ...runtimeSettings, ...parsed };
  } catch {
    // usa defaults
  }
}

async function savePanelSettings() {
  await fs.writeFile(SETTINGS_FILE, JSON.stringify(runtimeSettings, null, 2), 'utf-8');
}

function getCaseThreshold() {
  const v = Number(runtimeSettings.caseThreshold);
  return Number.isFinite(v) && v >= 0 && v <= 100 ? v : CASE_PERCENTAGE_THRESHOLD_DEFAULT;
}

function getValueRange() {
  const min = Number(runtimeSettings.minValueBRL);
  const max = Number(runtimeSettings.maxValueBRL);
  return {
    min: Number.isFinite(min) && min >= 0 ? min : MIN_INVENTORY_BRL_DEFAULT,
    max: Number.isFinite(max) && max > 0 ? max : MAX_INVENTORY_BRL_DEFAULT,
  };
}

function formatBRL(value) {
  return `R$ ${Number(value || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

loadPanelSettings().catch(console.warn);

// ----------------- Auth -----------------
function authMiddleware(req, res, next) {
  if (!PANEL_PASSWORD) return next();
  const header = req.headers['x-panel-password'] || '';
  if (header !== PANEL_PASSWORD) {
    return res.status(401).json({ error: 'Senha incorreta.' });
  }
  next();
}

const APP_BASE_URL = (process.env.APP_BASE_URL || '').trim();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(express.json({ limit: '2mb' }));
app.use('/reports', express.static(REPORTS_DIR, { maxAge: '1d' }));
app.use(express.static(DIST_DIR));

const jobs = new Map();

const MAX_HISTORY_ENTRIES = envNumber('MAX_SAVED_REPORTS', 1000);
const MAX_STEAM_IDS_PER_JOB = 25000;
const MAX_STEAM_IDS_LABEL = new Intl.NumberFormat('pt-BR').format(MAX_STEAM_IDS_PER_JOB);
const MAX_PROCESSED_STEAM_IDS = 1000000;
const DEFAULT_PROCESSED_HISTORY_LIMIT = 50;
const MAX_PROCESSED_HISTORY_LIMIT = 500;

function sanitizeSteamId(value) {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = String(value).trim();
  if (!trimmed) {
    return null;
  }
  const digitsOnly = trimmed.replace(/[^0-9]/g, '');
  if (!/^\d{17}$/.test(digitsOnly)) {
    return null;
  }
  return digitsOnly;
}

const STEAM_LEVEL_CHUNK_SIZE = 20;
const PLAYER_SUMMARIES_CHUNK_SIZE = 100;
const PERSONA_STATE_LABELS = {
  0: 'Offline',
  1: 'Online',
  2: 'Ocupado',
  3: 'Ausente',
  4: 'Soneca',
  5: 'Procurando troca',
  6: 'Procurando jogar',
};

const steamLevelCache = new Map();

function describePersonaState(summary) {
  if (!summary || typeof summary !== 'object') {
    return { code: null, label: 'Desconhecido', inGame: false, game: null };
  }

  const personaState = Number(summary.personastate);
  const hasPersonaState = Number.isFinite(personaState);
  const inGame = Boolean(summary.gameid || summary.gameextrainfo);
  const game = typeof summary.gameextrainfo === 'string' && summary.gameextrainfo.trim()
    ? summary.gameextrainfo.trim()
    : null;

  if (!hasPersonaState) {
    return { code: null, label: inGame && game ? `Jogando ${game}` : 'Desconhecido', inGame, game };
  }

  if (inGame && game) {
    return { code: personaState, label: `Jogando ${game}`, inGame: true, game };
  }

  const label = PERSONA_STATE_LABELS[personaState] || 'Online';
  return { code: personaState, label, inGame, game };
}

async function fetchPlayerSummaries(steamIds = []) {
  const sanitized = steamIds.map((value) => sanitizeSteamId(value)).filter(Boolean);
  if (!sanitized.length) {
    return new Map();
  }

  const uniqueIds = Array.from(new Set(sanitized));
  const summaries = new Map();

  for (let index = 0; index < uniqueIds.length; index += PLAYER_SUMMARIES_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(index, index + PLAYER_SUMMARIES_CHUNK_SIZE);
    const params = new URLSearchParams({
      key: STEAM_API_KEY,
      steamids: chunk.join(','),
    });

    try {
      const response = await steamApiLimiter.fetch(`${STEAM_API_BASE_URL}ISteamUser/GetPlayerSummaries/v2/?${params.toString()}`);
      const payload = await response.json().catch(() => ({}));

      if (!response.ok) {
        const message = payload?.error?.message || payload?.message || `Falha ao recuperar resumos de perfis (HTTP ${response.status}).`;
        console.warn(message);
        continue;
      }

      const players = Array.isArray(payload?.response?.players) ? payload.response.players : [];
      for (const player of players) {
        const id = sanitizeSteamId(player?.steamid);
        if (id) {
          summaries.set(id, player);
        }
      }
    } catch (error) {
      console.warn('Não foi possível carregar resumos de amigos da Steam.', error);
    }
  }

  return summaries;
}

async function fetchSteamLevelWithCache(steamId) {
  if (steamLevelCache.has(steamId)) {
    return steamLevelCache.get(steamId);
  }

  const params = new URLSearchParams({
    key: STEAM_API_KEY,
    steamid: steamId,
  });

  let level = null;
  try {
    const response = await steamApiLimiter.fetch(`${STEAM_API_BASE_URL}IPlayerService/GetSteamLevel/v1/?${params.toString()}`);
    const payload = await response.json().catch(() => ({}));

    if (!response.ok) {
      const message = payload?.error?.message || payload?.message || `Falha ao recuperar nível Steam (HTTP ${response.status}).`;
      console.warn(message);
    } else if (payload?.response && typeof payload.response.player_level === 'number') {
      level = payload.response.player_level;
    }
  } catch (error) {
    console.warn(`Não foi possível consultar o nível Steam para ${steamId}.`, error);
  }

  steamLevelCache.set(steamId, level);
  return level;
}

async function fetchSteamLevels(steamIds = []) {
  const sanitized = steamIds.map((value) => sanitizeSteamId(value)).filter(Boolean);
  if (!sanitized.length) {
    return new Map();
  }

  const uniqueIds = Array.from(new Set(sanitized));
  const levels = new Map();

  for (let index = 0; index < uniqueIds.length; index += STEAM_LEVEL_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(index, index + STEAM_LEVEL_CHUNK_SIZE);
    const responses = await Promise.all(chunk.map((steamId) => fetchSteamLevelWithCache(steamId)));
    responses.forEach((level, offset) => {
      levels.set(chunk[offset], level);
    });
  }

  return levels;
}

async function fetchFriendsForSteamId(steamId) {
  const params = new URLSearchParams({
    key: STEAM_API_KEY,
    steamid: steamId,
    relationship: 'friend',
  });

  const response = await steamApiLimiter.fetch(`${STEAM_API_BASE_URL}ISteamUser/GetFriendList/v1/?${params.toString()}`);
  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message = payload?.error?.message || payload?.message || `Resposta inesperada da Steam (HTTP ${response.status})`;
    throw new Error(message);
  }

  const rawFriends = Array.isArray(payload?.friendslist?.friends)
    ? payload.friendslist.friends.map((friend) => String(friend?.steamid || '').trim()).filter(Boolean)
    : [];

  const uniqueFriends = Array.from(new Set(rawFriends.map((value) => sanitizeSteamId(value)).filter(Boolean)));

  return {
    steamId,
    friends: uniqueFriends,
    friendCount: uniqueFriends.length,
    stats: {
      totalFriends: uniqueFriends.length,
      uniqueReturned: uniqueFriends.length,
    },
  };
}

// ----------------- Funções auxiliares -----------------
function isValidWebhookUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function currentDateTimeLabel(date = new Date()) {
  return new Date(date).toLocaleString('pt-BR', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
}

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function steamProfileUrl(steamId) {
  if (!steamId) {
    return 'https://steamcommunity.com';
  }
  const trimmed = String(steamId).trim();
  return `https://steamcommunity.com/profiles/${encodeURIComponent(trimmed)}`;
}

function collectSteamIdCandidates(value) {
  if (!value) {
    return [];
  }

  if (Array.isArray(value)) {
    return value;
  }

  if (value instanceof Set) {
    return Array.from(value);
  }

  if (typeof value === 'string') {
    return value.split(/[\s,;]+/).filter(Boolean);
  }

  return [];
}

function ensureHistoryShape(data) {
  const fallback = { entries: [], processedSteamIds: [] };

  if (Array.isArray(data)) {
    return { ...fallback, entries: data };
  }

  if (!data || typeof data !== 'object') {
    return { ...fallback };
  }

  const normalized = { ...data };

  if (Array.isArray(data.entries)) {
    normalized.entries = data.entries;
  } else if (Array.isArray(data.history)) {
    normalized.entries = data.history;
  } else if (!Array.isArray(normalized.entries)) {
    normalized.entries = [];
  }

  const processedCandidates = [
    collectSteamIdCandidates(data.processedSteamIds),
    collectSteamIdCandidates(data.processed),
    collectSteamIdCandidates(data.ids),
    collectSteamIdCandidates(data.processedIds),
  ].flat();

  const unique = new Set();
  for (const candidate of processedCandidates) {
    const sanitized = sanitizeSteamId(candidate);
    if (sanitized) {
      unique.add(sanitized);
    }
  }

  let processedSteamIds = Array.from(unique);
  if (processedSteamIds.length > MAX_PROCESSED_STEAM_IDS) {
    processedSteamIds = processedSteamIds.slice(processedSteamIds.length - MAX_PROCESSED_STEAM_IDS);
  }

  normalized.processedSteamIds = processedSteamIds;

  return { ...fallback, ...normalized };
}

function getPendingIds(job) {
  if (!job) {
    return [];
  }
  const queue = Array.isArray(job.queue) ? job.queue : [];
  const index = Number.isInteger(job.currentIndex) ? job.currentIndex : 0;
  const blockPending = job.block
    ? job.block.eligible.slice(job.block.next).map((profile) => profile.id)
    : [];
  return [...blockPending, ...queue.slice(Math.max(index, 0))];
}

async function loadHistory() {
  try {
    const raw = await fs.readFile(HISTORY_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    return ensureHistoryShape(parsed);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn('Não foi possível carregar o histórico armazenado.', error);
    }
    return { entries: [], processedSteamIds: [] };
  }
}

async function saveHistory(history) {
  const serialized = JSON.stringify(history, null, 2);

  if (existsSync(HISTORY_FILE)) {
    const backupPath = `${HISTORY_FILE}.bak`;
    try {
      await fs.copyFile(HISTORY_FILE, backupPath);
    } catch (error) {
      console.warn('Não foi possível atualizar o backup do histórico.', error);
    }
  }

  await fs.writeFile(HISTORY_FILE, serialized, 'utf-8');
}

function sanitizeReportSegment(value, fallback) {
  const base = (value || fallback || '').toString();
  const normalized = base.replace(/[^a-zA-Z0-9_-]/g, '_');
  return normalized || fallback || 'relatorio';
}

async function persistReportHtml(entry) {
  if (!entry?.reportHtml) {
    return null;
  }

  try {
    await fs.mkdir(REPORTS_DIR, { recursive: true });
  } catch (error) {
    console.warn('Não foi possível preparar o diretório de relatórios.', error);
    return null;
  }

  const rawGeneratedAt = entry.generatedAt || new Date().toISOString();
  let isoCandidate = '';
  if (typeof rawGeneratedAt === 'string') {
    isoCandidate = rawGeneratedAt;
  } else {
    try {
      isoCandidate = new Date(rawGeneratedAt).toISOString();
    } catch (error) {
      console.warn('Não foi possível normalizar a data de geração do relatório.', error);
      isoCandidate = new Date().toISOString();
    }
  }
  const timestamp = sanitizeReportSegment(String(isoCandidate).replace(/[:.]/g, '-'), 'data');
  const jobIdSegment = sanitizeReportSegment(entry.jobId, 'job');
  const stageSegment = entry.partial ? 'parcial' : 'final';
  const fileName = `${jobIdSegment}_${stageSegment}_${timestamp}.html`;
  const filePath = path.join(REPORTS_DIR, fileName);

  try {
    await fs.writeFile(filePath, entry.reportHtml, 'utf-8');
  } catch (error) {
    console.warn('Não foi possível salvar o relatório HTML no disco.', error);
    return null;
  }

  return path.relative(DATA_DIR, filePath).replace(/\\/g, '/');
}

let historyUpdateQueue = Promise.resolve();

function queueHistoryMutation(mutator) {
  const task = historyUpdateQueue.then(async () => {
    const current = await loadHistory();
    const updated = await mutator(current);
    if (updated) {
      await saveHistory(updated);
    }
  });
  historyUpdateQueue = task.catch(() => {});
  return task;
}

function normalizeHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return null;
  }

  const baseJobId = entry.jobId ? String(entry.jobId).trim() : 'desconhecido';
  let generatedAtIso = new Date().toISOString();
  if (entry.generatedAt) {
    const candidate = new Date(entry.generatedAt);
    if (!Number.isNaN(candidate.getTime())) {
      generatedAtIso = candidate.toISOString();
    }
  }

  const normalized = {
    ...entry,
    jobId: baseJobId,
    generatedAt: generatedAtIso,
    partial: Boolean(entry.partial),
    reportPath:
      typeof entry.reportPath === 'string' && entry.reportPath.trim()
        ? entry.reportPath.trim().replace(/\\+/g, '/').replace(/^\/+/, '')
        : null,
  };

  normalized.reportHtml = typeof normalized.reportHtml === 'string' ? normalized.reportHtml : '';
  normalized.successCount =
    typeof normalized.successCount === 'number' && Number.isFinite(normalized.successCount)
      ? normalized.successCount
      : null;
  normalized.id = entry.id || `${normalized.jobId}-${generatedAtIso}`;

  return normalized;
}

function prepareHistoryEntries(entries = []) {
  const byId = new Map();

  for (const item of entries) {
    const normalized = normalizeHistoryEntry(item);
    if (!normalized) {
      continue;
    }
    const timestamp = new Date(normalized.generatedAt).getTime();
    if (Number.isNaN(timestamp)) {
      continue;
    }
    byId.set(normalized.id, normalized);
  }

  return Array.from(byId.values())
    .sort((a, b) => {
      const aTime = new Date(a.generatedAt).getTime();
      const bTime = new Date(b.generatedAt).getTime();
      return (Number.isNaN(bTime) ? 0 : bTime) - (Number.isNaN(aTime) ? 0 : aTime);
    })
    .slice(0, MAX_HISTORY_ENTRIES);
}

async function appendHistoryEntry(entry) {
  const normalizedEntry = normalizeHistoryEntry(entry);
  if (!normalizedEntry) {
    return;
  }
  // O HTML já está salvo em arquivo: guardamos só a referência, para o histórico não ficar gigante.
  if (normalizedEntry.reportPath) {
    normalizedEntry.reportHtml = '';
  }
  delete normalizedEntry.shareLink;
  delete normalizedEntry.logs;

  await queueHistoryMutation(async (history) => {
    const entries = prepareHistoryEntries([normalizedEntry, ...(history.entries || [])]);
    return { ...history, entries };
  });
}

function buildSteamIdSet(ids = []) {
  const set = new Set();
  for (const value of ids) {
    const sanitized = sanitizeSteamId(value);
    if (sanitized) {
      set.add(sanitized);
    }
  }
  return set;
}

async function appendProcessedSteamIds(ids = []) {
  const sanitized = ids.map((value) => sanitizeSteamId(value)).filter(Boolean);
  if (!sanitized.length) {
    return;
  }

  await queueHistoryMutation(async (history) => {
    const existing = buildSteamIdSet(history.processedSteamIds);
    let changed = false;

    for (const id of sanitized) {
      if (!existing.has(id)) {
        existing.add(id);
        changed = true;
      }
    }

    if (!changed) {
      return null;
    }

    const next = Array.from(existing);
    const trimmed =
      next.length > MAX_PROCESSED_STEAM_IDS
        ? next.slice(next.length - MAX_PROCESSED_STEAM_IDS)
        : next;

    return { ...history, processedSteamIds: trimmed };
  });
}

async function loadProcessedSteamIdSet() {
  const history = await loadHistory();
  return buildSteamIdSet(history.processedSteamIds);
}

function buildTotals(results, requestedTotal) {
  const totals = {
    requested: requestedTotal,
    processed: results.length,
    clean: 0,
    vacBanned: 0,
    steamErrors: 0,
    inventoryErrors: 0,
    lowCaseRatio: 0,
    montugaErrors: 0,
    privateProfiles: 0,
    outOfRange: 0,
    onlineProfiles: 0,
  };

  for (const profile of results) {
    switch (profile.status) {
      case 'success':
        totals.clean += 1;
        break;
      case 'vac_banned':
        totals.vacBanned += 1;
        break;
      case 'steam_error':
        totals.steamErrors += 1;
        break;
      case 'inventory_error':
        totals.inventoryErrors += 1;
        break;
      case 'low_case_ratio':
        totals.lowCaseRatio += 1;
        break;
      case 'montuga_error':
        totals.montugaErrors += 1;
        break;
      case 'private_profile':
        totals.privateProfiles += 1;
        break;
      case 'out_of_range':
        totals.outOfRange += 1;
        break;
      case 'online_profile':
        totals.onlineProfiles += 1;
        break;
      default:
        break;
    }
  }

  totals.pending = Math.max(totals.requested - totals.processed, 0);
  return totals;
}

function formatStatusLabel(profile) {
  switch (profile.status) {
    case 'success':
      return 'Inventário avaliado';
    case 'vac_banned':
      return 'VAC ban bloqueado';
    case 'inventory_error':
      return 'Falha Inventário';
    case 'low_case_ratio':
      return `Filtrado (${typeof profile.casePercentage === 'number' ? profile.casePercentage.toFixed(1) : '0.0'}% caixas)`;
    case 'montuga_error':
      return 'Falha Montuga';
    case 'steam_error':
      return 'Falha Steam';
    case 'private_profile':
      return 'Perfil privado';
    case 'out_of_range':
      return 'Fora da faixa de valor';
    case 'online_profile':
      return 'Online / jogando';
    default:
      return 'Processado';
  }
}

function statusBadgeClass(status) {
  switch (status) {
    case 'success':
      return 'status-success';
    case 'vac_banned':
      return 'status-danger';
    case 'inventory_error':
    case 'montuga_error':
    case 'steam_error':
      return 'status-warning';
    case 'low_case_ratio':
    case 'private_profile':
    case 'out_of_range':
    case 'online_profile':
      return 'status-muted';
    default:
      return 'status-neutral';
  }
}

function generateReportHtml({ job, results, totals, partial, generatedAt }) {
  const isMontuga = job.jobType === 'montuga';
  const range = getValueRange();
  const successResults = results.filter((p) => p.status === 'success');
  const totalInventoryValue = successResults.reduce(
    (sum, p) => sum + (typeof p.totalValueBRL === 'number' ? p.totalValueBRL : 0),
    0,
  );

  const rows = successResults.map((profile, index) => {
    const totalAmount = typeof profile.totalValueBRL === 'number' ? formatBRL(profile.totalValueBRL) : '—';
    const caseAmount = typeof profile.caseValueBRL === 'number' ? formatBRL(profile.caseValueBRL) : '—';
    const casePct = typeof profile.casePercentage === 'number' ? `${profile.casePercentage.toFixed(1)}%` : '—';
    const lastLoginLabel = typeof profile.lastLogoff === 'number'
      ? new Date(profile.lastLogoff * 1000).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' })
      : '—';
    const levelLabel = typeof profile.steamLevel === 'number' ? profile.steamLevel : '—';
    const url = steamProfileUrl(profile.id);

    return `
      <tr>
        <td class="cell-index" data-label="#">${index + 1}</td>
        <td class="cell-account" data-label="Conta">
          <a href="${url}" target="_blank" rel="noopener noreferrer" class="name-link">${escapeHtml(profile.name ?? 'N/A')}</a>
          <a href="${url}" target="_blank" rel="noopener noreferrer" class="id-link">${escapeHtml(profile.id)}</a>
        </td>
        <td class="cell-value" data-label="Inventário">${totalAmount}</td>
        ${!isMontuga ? `
          <td class="cell-case" data-label="Caixas"><span>${caseAmount}<span class="cell-sub">${casePct}</span></span></td>
        ` : ''}
        <td data-label="Nível">${levelLabel}</td>
        <td class="cell-muted" data-label="Último login">${lastLoginLabel}</td>
      </tr>
    `;
  }).join('');

  const generatedLabel = currentDateTimeLabel(generatedAt);
  const title = partial ? 'Prévia parcial de inventário' : 'Relatório completo de inventário';
  const rangeLabel = `${formatBRL(range.min)} – ${formatBRL(range.max)}`;
  const summaryTilesData = [
    { label: 'Contas no relatório', value: totals.clean, highlight: true },
    { label: 'Valor somado', value: formatBRL(totalInventoryValue), highlight: true },
    { label: 'IDs solicitadas', value: totals.requested },
    { label: 'Processadas', value: totals.processed },
    { label: 'Fora da faixa', value: totals.outOfRange },
    ...(!isMontuga ? [{ label: `Poucas caixas (<${getCaseThreshold().toFixed(0)}%)`, value: totals.lowCaseRatio }] : []),
    { label: 'Online / jogando', value: totals.onlineProfiles },
    { label: 'Perfis privados', value: totals.privateProfiles },
    { label: 'VAC / Game ban', value: totals.vacBanned },
    { label: 'Falhas', value: totals.steamErrors + totals.inventoryErrors + totals.montugaErrors },
  ];
  const summaryTiles = summaryTilesData.map((tile) => `
    <div class="summary-tile${tile.highlight ? ' summary-highlight' : ''}">
      <span class="summary-label">${escapeHtml(tile.label)}</span>
      <span class="summary-value">${escapeHtml(String(tile.value ?? 0))}</span>
    </div>
  `).join('');
  const columnCount = isMontuga ? 5 : 6;

  return `<!DOCTYPE html>
  <html lang="pt-BR">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>${escapeHtml(title)}</title>
      <style>
        :root {
          color-scheme: dark;
          font-family: 'Inter', 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
        }
        * { box-sizing: border-box; }
        body {
          margin: 0;
          min-height: 100vh;
          background: radial-gradient(120% 120% at 0% 0%, #1d4ed8 0%, #0b1120 55%, #030712 100%);
          color: #e2e8f0;
        }
        .report-shell {
          max-width: 1400px;
          margin: 0 auto;
          padding: 24px 16px 40px;
        }
        .report-card {
          background: rgba(15, 23, 42, 0.82);
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 20px;
          padding: 24px;
          box-shadow: 0 30px 80px rgba(15, 23, 42, 0.45);
        }
        h1 {
          margin: 0 0 6px;
          font-size: 26px;
          font-weight: 700;
          letter-spacing: -0.02em;
        }
        .meta {
          margin: 0 0 20px;
          color: #94a3b8;
          font-size: 13px;
        }
        .range-tag, .montuga-tag {
          display: inline-block;
          border-radius: 999px;
          padding: 3px 12px;
          font-size: 12px;
          font-weight: 600;
          margin-left: 10px;
          vertical-align: middle;
        }
        .range-tag {
          background: rgba(34, 197, 94, 0.15);
          border: 1px solid rgba(34, 197, 94, 0.35);
          color: #bbf7d0;
        }
        .montuga-tag {
          background: rgba(139, 92, 246, 0.2);
          border: 1px solid rgba(139, 92, 246, 0.4);
          color: #c4b5fd;
        }
        .summary-grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
          gap: 10px;
          margin-bottom: 24px;
        }
        .summary-tile {
          background: rgba(15, 23, 42, 0.6);
          border: 1px solid rgba(148, 163, 184, 0.25);
          border-radius: 14px;
          padding: 12px 14px;
        }
        .summary-highlight {
          border-color: rgba(34, 197, 94, 0.45);
          background: rgba(22, 101, 52, 0.25);
        }
        .summary-label {
          display: block;
          font-size: 11px;
          text-transform: uppercase;
          letter-spacing: 0.08em;
          color: #94a3b8;
        }
        .summary-value {
          display: block;
          margin-top: 4px;
          font-size: 20px;
          font-weight: 700;
          color: #f8fafc;
          font-variant-numeric: tabular-nums;
          white-space: nowrap;
        }
        table {
          width: 100%;
          border-collapse: collapse;
          font-size: 14px;
        }
        thead {
          background: rgba(51, 65, 85, 0.75);
          text-transform: uppercase;
          letter-spacing: 0.06em;
          font-size: 11px;
        }
        th {
          padding: 10px 12px;
          text-align: left;
          color: #cbd5f5;
          white-space: nowrap;
        }
        td {
          padding: 10px 12px;
          border-bottom: 1px solid rgba(148, 163, 184, 0.15);
          vertical-align: middle;
        }
        tbody tr:nth-child(odd) { background: rgba(15, 23, 42, 0.65); }
        tbody tr:nth-child(even) { background: rgba(30, 41, 59, 0.55); }
        tbody tr:hover { background: rgba(59, 130, 246, 0.12); }
        .cell-index { color: #64748b; width: 1%; }
        .cell-account { min-width: 0; }
        .name-link {
          display: block;
          color: #bfdbfe;
          text-decoration: none;
          font-weight: 600;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          max-width: 260px;
        }
        .id-link {
          display: block;
          margin-top: 2px;
          color: #64748b;
          text-decoration: none;
          font-size: 12px;
          font-variant-numeric: tabular-nums;
        }
        .name-link:visited, .id-link:visited { color: #f87171; }
        .name-link:hover, .id-link:hover { text-decoration: underline; }
        .cell-value {
          font-size: 16px;
          font-weight: 800;
          color: #4ade80;
          white-space: nowrap;
          font-variant-numeric: tabular-nums;
        }
        .cell-case {
          font-weight: 600;
          color: #bbf7d0;
          white-space: nowrap;
          font-variant-numeric: tabular-nums;
        }
        .cell-sub {
          display: block;
          font-size: 12px;
          font-weight: 500;
          color: #94a3b8;
        }
        .cell-muted { color: #94a3b8; white-space: nowrap; font-size: 13px; }
        .state-pill {
          display: inline-block;
          border-radius: 999px;
          padding: 3px 10px;
          font-size: 12px;
          font-weight: 600;
          white-space: nowrap;
          max-width: 180px;
          overflow: hidden;
          text-overflow: ellipsis;
          vertical-align: middle;
        }
        .state-online { background: rgba(34, 197, 94, 0.18); border: 1px solid rgba(34, 197, 94, 0.35); color: #bbf7d0; }
        .state-offline { background: rgba(148, 163, 184, 0.16); border: 1px solid rgba(148, 163, 184, 0.3); color: #e2e8f0; }
        .state-in-game { background: rgba(59, 130, 246, 0.2); border: 1px solid rgba(59, 130, 246, 0.4); color: #dbeafe; }
        footer {
          margin-top: 24px;
          text-align: center;
          font-size: 12px;
          color: #94a3b8;
        }

        /* Telas estreitas (e o painel embutido): cada conta vira um cartão, sem rolagem lateral. */
        @media (max-width: 760px) {
          .report-shell { padding: 12px 8px 24px; }
          .report-card { padding: 16px 12px; border-radius: 16px; }
          h1 { font-size: 20px; }
          .summary-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
          .summary-tile { padding: 10px 12px; }
          .summary-value { font-size: 17px; }
          thead { display: none; }
          table, tbody, tr, td { display: block; width: 100%; }
          tbody tr {
            display: grid;
            grid-template-columns: 1fr auto;
            gap: 4px 12px;
            padding: 12px;
            margin-bottom: 8px;
            border-radius: 12px;
            border: 1px solid rgba(148, 163, 184, 0.18);
          }
          td { padding: 0; border: none; }
          .cell-index { display: none; }
          .cell-account { grid-column: 1; grid-row: 1; }
          .cell-value { grid-column: 2; grid-row: 1; text-align: right; font-size: 18px; }
          .name-link { max-width: 100%; }
          td:not(.cell-account):not(.cell-value):not(.cell-index) {
            grid-column: 1 / -1;
            display: flex;
            justify-content: space-between;
            align-items: center;
            font-size: 13px;
          }
          td:not(.cell-account):not(.cell-value):not(.cell-index)::before {
            content: attr(data-label);
            color: #64748b;
            font-size: 12px;
            font-weight: 400;
            margin-right: 12px;
          }
          .cell-case .cell-sub { display: inline; margin-left: 6px; }
        }
      </style>
    </head>
    <body>
      <div class="report-shell">
        <div class="report-card">
          <h1>${escapeHtml(title)}${isMontuga ? '<span class="montuga-tag">Montuga API</span>' : ''}<span class="range-tag">${escapeHtml(rangeLabel)}</span></h1>
          <p class="meta">Gerado em ${escapeHtml(generatedLabel)} • Job ${escapeHtml(job.id)}</p>
          <div class="summary-grid">
            ${summaryTiles}
          </div>
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>Conta</th>
                <th>Inventário</th>
                ${!isMontuga ? '<th>Caixas</th>' : ''}
                <th>Nível</th>
                <th>Último login</th>
              </tr>
            </thead>
            <tbody>
              ${rows || `<tr><td colspan="${columnCount}">Nenhuma conta dentro da faixa ${escapeHtml(rangeLabel)} ainda.</td></tr>`}
            </tbody>
          </table>
          <footer>Relatório gerado automaticamente por Art Cases.</footer>
        </div>
      </div>
    </body>
  </html>`;
}

async function buildReport(job, { partial = false } = {}) {
  const totals = buildTotals(job.results, job.totalUnique);
  const generatedAt = new Date().toISOString();
  const getSortableValue = (profile) => {
    const key = job.jobType === 'montuga' ? 'totalValueBRL' : 'caseValueBRL';
    const raw = Number(profile?.[key]);
    return Number.isFinite(raw) ? raw : -Infinity;
  };
  const sortedResults = [...job.results].sort((a, b) => {
    const valueA = getSortableValue(a);
    const valueB = getSortableValue(b);
    if (valueA === valueB) {
      return 0;
    }
    if (valueA === -Infinity) {
      return 1;
    }
    if (valueB === -Infinity) {
      return -1;
    }
    return valueB - valueA;
  });
  const reportHtml = generateReportHtml({ job, results: sortedResults, totals, partial, generatedAt });

  return {
    jobId: job.id,
    jobType: job.jobType || 'steamwebapi',
    successCount: totals.clean,
    approvedValueBRL: job.results.reduce(
      (sum, profile) => sum + (profile.status === 'success' ? Number(profile.totalValueBRL) || 0 : 0),
      0,
    ),
    totals,
    reportHtml,
    generatedAt,
    partial,
    shareLink: buildJobShareLink(job),
  };
}

// ----------------- Controle de Jobs -----------------
function resolveRequestBaseUrl(req) {
  if (!req) {
    return '';
  }

  const forwardedHost = req.get?.('x-forwarded-host');
  const rawHost = forwardedHost || req.get?.('host');
  if (!rawHost) {
    return '';
  }

  const forwardedProto = req.get?.('x-forwarded-proto');
  const protocolCandidate = forwardedProto ? forwardedProto.split(',')[0].trim() : '';
  const protocol = protocolCandidate || req.protocol || 'http';

  return `${protocol}://${rawHost}`.replace(/\/$/, '');
}

function normalizeBaseUrl(candidate) {
  return (candidate || '').trim().replace(/\/$/, '');
}

function buildJobShareLink(job, fallbackBase = '') {
  if (!job) {
    return null;
  }
  const normalized = normalizeBaseUrl(job.baseUrl || APP_BASE_URL || fallbackBase);
  if (!normalized) {
    return null;
  }
  return `${normalized}?job=${job.id}`;
}

function findLatestActiveJob(jobType = null) {
  let selected = null;
  for (const job of jobs.values()) {
    if (job.status === 'processing' || job.status === 'paused') {
      if (jobType && (job.jobType || 'steamwebapi') !== jobType) {
        continue;
      }
      if (!selected || (job.updatedAt ?? 0) > (selected.updatedAt ?? 0)) {
        selected = job;
      }
    }
  }
  return selected;
}

function createJob() {
  const id = randomUUID();
  const now = Date.now();
  const job = {
    id,
    status: 'pending',
    logs: [],
    result: null,
    clients: new Set(),
    queue: [],
    currentIndex: 0,
    results: [],
    totalUnique: 0,
    paused: false,
    webhookUrl: process.env.NOTIFY_WEBHOOK_URL || null,
    timer: null,
    startedAt: null,
    updatedAt: now,
    requestedIds: [],
    baseUrl: normalizeBaseUrl(APP_BASE_URL),
    stopRequested: false,
    manualStopReason: null,
    jobType: 'steamwebapi',
  };
  jobs.set(id, job);
  return job;
}

function broadcast(job, event, payload) {
  const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of job.clients) {
    client.write(data);
  }
}

function appendLog(jobId, msg, type = 'info', steamId = null) {
  const job = jobs.get(jobId);
  if (!job) return;
  const prefix = steamId ? `[ID ${steamId}]` : '[GERAL]';
  const log = { message: `${prefix} ${msg}`, type, timestamp: Date.now(), steamId: steamId || null };
  job.logs.push(log);
  if (job.logs.length > 1000) {
    job.logs.shift();
  }
  job.updatedAt = Date.now();
  broadcast(job, 'log', log);
  if (type !== 'skip') console.log(`[JOB ${jobId}] ${log.message}`);
}

function scheduleCleanup(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;
  setTimeout(() => {
    const activeJob = jobs.get(jobId);
    if (activeJob && activeJob.clients.size === 0) {
      jobs.delete(jobId);
    }
  }, JOB_RETENTION_MS);
}

// ----------------- Funções principais -----------------
const STAGE_LABELS = {
  started: 'iniciado',
  paused: 'pausado',
  resumed: 'retomado',
  partial: 'prévia disponível',
  completed: 'concluído',
  failed: 'falhou',
  high_value_profile: 'inventário premium',
  cancelled: 'encerrado manualmente',
};

const STAGE_BUILDERS = {
  started: (job, extra = {}) => ({
    titulo: '🚀 Monitoramento iniciado',
    mensagem: `Analisando ${extra.requested ?? job.totalUnique} perfis Steam.`,
    detalhes: {
      perfisSolicitados: extra.requested ?? job.totalUnique,
    },
  }),
  paused: () => ({
    titulo: '⏸️ Processamento pausado',
    mensagem: 'A execução foi pausada manualmente e aguarda novas instruções.',
  }),
  resumed: () => ({
    titulo: '▶️ Processamento retomado',
    mensagem: 'Continuamos a avaliação do inventário exatamente de onde parou.',
  }),
  partial: (job, extra = {}) => ({
    titulo: '📝 Prévia disponível',
    mensagem: 'Uma prévia HTML foi gerada com o status parcial da execução.',
    detalhes: {
      resumo: extra.totals ?? buildTotals(job.results, job.totalUnique),
    },
  }),
  completed: (job, extra = {}) => ({
    titulo: '✅ Relatório concluído',
    mensagem: 'O relatório completo de inventário está pronto para download.',
    detalhes: {
      resumo: extra.totals ?? buildTotals(job.results, job.totalUnique),
      inventariosAvaliados: extra.successCount ?? null,
    },
  }),
  failed: (job, extra = {}) => ({
    titulo: '❌ Falha durante a execução',
    mensagem: extra.error || 'O processamento foi interrompido por um erro inesperado.',
  }),
  high_value_profile: (_job, extra = {}) => {
    const profile = extra.profile || {};
    const nome = profile.name || 'Perfil Steam';
    const valor = typeof profile.totalValueBRL === 'number'
      ? `R$ ${profile.totalValueBRL.toFixed(2).replace('.', ',')}`
      : 'valor não informado';
    return {
      titulo: '💎 Inventário premium encontrado',
      mensagem: `${nome} possui inventário avaliado em ${valor}.`,
      detalhes: {
        perfilId: profile.id,
        nome,
        valorBRL: profile.totalValueBRL ?? null,
        vacBanned: profile.vacBanned ?? false,
      },
    };
  },
  cancelled: (job, extra = {}) => ({
    titulo: '⏹️ Processamento encerrado',
    mensagem: extra.reason || 'O processamento foi finalizado manualmente pelo usuário.',
    detalhes: {
      resumo: extra.totals ?? buildTotals(job.results, job.totalUnique),
      inventariosAvaliados: extra.successCount ?? null,
    },
  }),
};

function buildWebhookPayload(job, stage, extra = {}) {
  const builder = STAGE_BUILDERS[stage];
  const basePayload = builder
    ? builder(job, extra)
    : {
        titulo: 'Atualização do processamento',
        mensagem: `Uma nova etapa foi registrada para o job ${job.id}.`,
        detalhes: extra,
      };

  const payload = {
    jobId: job.id,
    etapaCodigo: stage,
    etapa: STAGE_LABELS[stage] || stage,
    horario: new Date().toISOString(),
    ...basePayload,
  };

  const shareLink = buildJobShareLink(job);
  if (shareLink) {
    payload.linkAcompanhamento = shareLink;
  }

  return payload;
}

async function notifyWebhook(job, stage, payload = {}) {
  const url = job.webhookUrl || process.env.NOTIFY_WEBHOOK_URL;
  if (!url) return;
  const bodyPayload = buildWebhookPayload(job, stage, payload);
  try {
    let r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyPayload),
    });

    if (r.status === 415) {
      const fallbackBody = new URLSearchParams({ payload: JSON.stringify(bodyPayload) }).toString();
      r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: fallbackBody,
      });
    }

    if (!r.ok) {
      throw new Error(`Webhook retornou ${r.status}`);
    }
  } catch (err) {
    appendLog(job.id, `Falha webhook: ${err.message}`, 'warn');
  }
}

async function finalizeJob(jobId, options = {}) {
  const job = jobs.get(jobId);
  if (!job || job.status === 'complete' || job.status === 'error') {
    if (job) {
      job.stopRequested = false;
      job.manualStopReason = null;
    }
    return;
  }

  const manualStop = Boolean(options.manualStop);
  const manualReason = options.reason || null;

  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }

  const payload = await buildReport(job, { partial: false });
  const reportPath = await persistReportHtml(payload);
  if (reportPath) {
    payload.reportPath = reportPath;
    appendLog(jobId, `Relatório HTML salvo em ${reportPath}.`);
  } else {
    appendLog(jobId, 'Não foi possível salvar o relatório HTML no disco.', 'warn');
  }

  const enrichedPayload = { ...payload, manualStop, manualStopReason: manualReason };

  if (manualStop) {
    appendLog(jobId, 'Processamento encerrado manualmente. Relatório consolidado com os dados disponíveis.', 'warn');
  }

  job.status = 'complete';
  job.stopRequested = false;
  job.manualStopReason = null;
  job.result = { ...enrichedPayload, logs: job.logs, shareLink: buildJobShareLink(job) };
  job.timer = null;
  job.updatedAt = Date.now();
  job.finishedAt = job.updatedAt;

  broadcastProgress(job, { force: true });
  broadcast(job, 'complete', job.result);
  broadcast(job, 'end', { ok: true, manualStop });

  await appendHistoryEntry(enrichedPayload);

  const webhookStage = manualStop ? 'cancelled' : 'completed';
  notifyWebhook(job, webhookStage, {
    totals: payload.totals,
    successCount: payload.successCount,
    reason: manualReason,
  });

  scheduleCleanup(jobId);
}

function failJob(jobId, msg) {
  const job = jobs.get(jobId);
  if (!job) return;
  job.status = 'error';
  job.result = { error: msg, logs: job.logs, shareLink: buildJobShareLink(job) };
  job.timer = null;
  job.updatedAt = Date.now();
  job.stopRequested = false;
  job.manualStopReason = null;
  broadcast(job, 'job-error', { error: msg, shareLink: buildJobShareLink(job) });
  broadcast(job, 'end', { ok: false });
  notifyWebhook(job, 'failed', { error: msg });
  scheduleCleanup(jobId);
}

// ----------------- API Steam / Montuga -----------------
const PROFILE_BATCH_SIZE = 100; // GetPlayerSummaries e GetPlayerBans aceitam até 100 IDs por chamada.

function createBaseProfileInfo(steamId) {
  return {
    id: steamId,
    name: 'N/A',
    vacBanned: false,
    gameBans: 0,
    status: 'ready',
    personaState: null,
    personaStateLabel: 'Desconhecido',
    inGame: false,
    currentGame: null,
    steamLevel: null,
    statusReason: null,
    country: null,
  };
}

async function fetchJsonOrThrow(limiter, url, label) {
  const response = await limiter.fetch(url);
  if (!response.ok) {
    throw new Error(`${label} retornou ${response.status}`);
  }
  return response.json();
}

// Busca perfil + banimentos de até 100 contas com 2 chamadas no total.
async function fetchProfilesBatch(jobId, steamIds) {
  const ids = steamIds.join(',');
  const [summariesResult, bansResult] = await Promise.allSettled([
    fetchJsonOrThrow(
      steamApiLimiter,
      `${STEAM_API_BASE_URL}ISteamUser/GetPlayerSummaries/v2/?key=${STEAM_API_KEY}&steamids=${ids}`,
      'Steam (perfis)',
    ),
    fetchJsonOrThrow(
      steamApiLimiter,
      `${STEAM_API_BASE_URL}ISteamUser/GetPlayerBans/v1/?key=${STEAM_API_KEY}&steamids=${ids}`,
      'Steam (bans)',
    ),
  ]);

  const summaries = new Map();
  if (summariesResult.status === 'fulfilled') {
    for (const player of summariesResult.value?.response?.players ?? []) {
      if (player?.steamid) summaries.set(String(player.steamid), player);
    }
  } else {
    appendLog(jobId, `Erro ao consultar lote de ${steamIds.length} perfis: ${summariesResult.reason?.message}`, 'error');
  }

  const bans = new Map();
  if (bansResult.status === 'fulfilled') {
    for (const ban of bansResult.value?.players ?? []) {
      if (ban?.SteamId) bans.set(String(ban.SteamId), ban);
    }
  } else {
    appendLog(jobId, `Não foi possível obter status VAC do lote: ${bansResult.reason?.message}`, 'warn');
  }

  const infos = new Map();
  for (const steamId of steamIds) {
    const info = createBaseProfileInfo(steamId);
    const profile = summaries.get(steamId);

    if (!profile) {
      info.status = 'steam_error';
      info.statusReason = summariesResult.status === 'fulfilled'
        ? 'Perfil não encontrado na Steam.'
        : 'Falha ao consultar perfil na Steam.';
      infos.set(steamId, info);
      continue;
    }

    const personaDetails = describePersonaState(profile);
    const realName = typeof profile.realname === 'string' ? profile.realname.trim() : '';
    info.name = realName || profile.personaname || 'N/A';
    info.personaState = Number.isFinite(personaDetails.code) ? personaDetails.code : null;
    info.personaStateLabel = personaDetails.label;
    info.inGame = Boolean(personaDetails.inGame);
    info.currentGame = personaDetails.game;
    if (typeof profile.lastlogoff === 'number') {
      info.lastLogoff = profile.lastlogoff;
    }
    const countryCode = typeof profile.loccountrycode === 'string' ? profile.loccountrycode.trim().toUpperCase() : '';
    info.country = countryCode || null;

    const ban = bans.get(steamId);
    if (ban) {
      info.vacBanned = Boolean(ban.VACBanned);
      info.gameBans = Number(ban.NumberOfGameBans || 0);
    }

    if (info.vacBanned || info.gameBans > 0) {
      info.status = 'vac_banned';
      info.statusReason = 'Perfil bloqueado por VAC/Game Ban.';
    } else if (Number(profile.communityvisibilitystate) !== 3) {
      // Perfil privado: o inventário também é privado, então nem gastamos consulta de inventário.
      info.status = 'private_profile';
      info.statusReason = 'Perfil privado — inventário inacessível.';
    } else if (info.country && info.country !== 'BR') {
      // Filtro de país: se o perfil declara explicitamente um país ≠ BR, descartamos.
      // Perfis sem país definido continuam elegíveis (muita gente não preenche).
      info.status = 'wrong_country';
      info.statusReason = `Perfil declara país ${info.country} — descartado (apenas BR).`;
    } else if (info.inGame || (info.personaState ?? 0) > 0) {
      // Só contas offline entram no relatório; online/ausente/jogando são descartadas antes do inventário.
      info.status = 'online_profile';
      info.statusReason = `Conta ${info.personaStateLabel.toLowerCase()} — descartada.`;
    }

    infos.set(steamId, info);
  }

  return infos;
}

async function fetchSteamWebApiInventory(jobId, steamInfo) {
  const params = new URLSearchParams({
    key: STEAMWEBAPI_KEY,
    steam_id: steamInfo.id,
    game: 'cs2',
    parse: '1',
    currency: 'BRL',
  });
  try {
    const response = await steamWebApiLimiter.fetch(`${STEAMWEBAPI_BASE_URL}/inventory?${params.toString()}`, {}, { onRetry: retryNotice(jobId, steamInfo.id, 'SteamWebAPI') });
    if (response.rateLimited) {
      steamInfo.rateLimited = true;
    }
    if (!response.ok) {
      throw new Error(`SteamWebAPI retornou ${response.status}`);
    }
    const raw = await response.json();
    if (!Array.isArray(raw)) {
      console.warn(`[SteamWebAPI][${steamInfo.id}] resposta não é um array:`, JSON.stringify(raw).slice(0, 300));
    }
    const items = Array.isArray(raw) ? raw : [];

    let totalValue = 0;
    let caseValue = 0;
    let caseCount = 0;

    for (const item of items) {
      const price = Number(item?.pricelatest ?? item?.pricesafe ?? item?.priceavg ?? 0);
      if (!Number.isFinite(price) || price < 0) continue;
      totalValue += price;
      if (item?.itemtype === 'case') {
        caseValue += price;
        caseCount++;
      }
    }

    steamInfo.totalValueBRL = totalValue;
    steamInfo.caseValueBRL = caseValue;
    steamInfo.caseCount = caseCount;
    steamInfo.casePercentage = totalValue > 0 ? (caseValue / totalValue) * 100 : 0;
    steamInfo.status = 'success';
  } catch (error) {
    steamInfo.status = 'inventory_error';
    steamInfo.statusReason = `Falha ao consultar a SteamWebAPI: ${error.message}`;
  }
}

async function fetchMontugaInventory(jobId, steamInfo) {
  const url = `${MONTUGA_BASE_URL}/${steamInfo.id}/${APP_ID}/total-value`;
  try {
    const response = await montugaLimiter.fetch(url, {
      headers: {
        'api-key': MONTUGA_API_KEY,
        'Accept': 'application/json',
        'Content-Type': 'application/json',
      },
    }, { onRetry: retryNotice(jobId, steamInfo.id, 'Montuga') });
    if (response.status === 404) {
      steamInfo.status = 'private_profile';
      steamInfo.statusReason = 'Inventário privado ou vazio (Montuga 404).';
      return;
    }
    if (response.rateLimited) {
      steamInfo.rateLimited = true;
    }
    if (!response.ok) {
      throw new Error(`Montuga retornou ${response.status}`);
    }
    const data = await response.json();
    if (!data || data.total_value === undefined || data.total_value === null) {
      console.warn(`[Montuga][${steamInfo.id}] campo "total_value" ausente:`, JSON.stringify(data).slice(0, 300));
    }
    const totalUSD = Number(data?.total_value || 0);
    steamInfo.totalValueBRL = totalUSD * USD_TO_BRL_RATE;
    steamInfo.status = 'success';
  } catch (error) {
    steamInfo.status = 'montuga_error';
    steamInfo.statusReason = `Falha ao consultar a Montuga: ${error.message}`;
  }
}

function retryNotice(jobId, steamId, apiName) {
  return ({ attempt, status, error, waitMs }) => {
    const wait = waitMs ? ` Repetindo em ${(waitMs / 1000).toFixed(0)}s` : ' Repetindo';
    if (status === 429) {
      const job = jobs.get(jobId);
      if (job) job.rateLimitHits = (job.rateLimitHits || 0) + 1;
      appendLog(jobId, `${apiName} 429 (limite de requisições).${wait} (tentativa ${attempt}).`, 'warn', steamId);
      return;
    }
    const reason = status ? `HTTP ${status}` : `erro de rede (${error})`;
    appendLog(jobId, `${apiName}: ${reason}.${wait} (tentativa ${attempt}).`, 'warn', steamId);
  };
}

// Aplica a faixa de valor e (na SteamWebAPI) o filtro de % em caixas.
function classifyInventory(job, profile) {
  if (profile.status !== 'success') return;
  const total = Number(profile.totalValueBRL) || 0;
  const range = getValueRange();

  if (total < range.min || total > range.max) {
    profile.status = 'out_of_range';
    profile.statusReason = `Inventário de ${formatBRL(total)} fora da faixa ${formatBRL(range.min)} – ${formatBRL(range.max)}.`;
    return;
  }

  if (job.jobType !== 'montuga') {
    const threshold = getCaseThreshold();
    const pct = profile.casePercentage ?? 0;
    if (pct < threshold) {
      profile.status = 'low_case_ratio';
      profile.statusReason = `Inventário filtrado: ${pct.toFixed(1)}% em caixas (mínimo: ${threshold.toFixed(0)}%).`;
      return;
    }
    profile.statusReason = `Inventário avaliado. ${pct.toFixed(1)}% em caixas.`;
  } else {
    profile.statusReason = 'Inventário avaliado com sucesso pela Montuga.';
  }

  if (total >= HIGH_VALUE_THRESHOLD_BRL) {
    profile.premium = true;
    notifyWebhook(job, 'high_value_profile', { profile: { ...profile } });
  }
}

// Uma linha de log por conta, com tudo o que importa.
function logProfileOutcome(job, profile, elapsedMs) {
  const name = profile.name && profile.name !== 'N/A' ? profile.name : 'Sem nome';
  const time = typeof elapsedMs === 'number' ? ` · ${elapsedMs}ms` : '';
  const value = typeof profile.totalValueBRL === 'number' ? formatBRL(profile.totalValueBRL) : null;
  const cases = typeof profile.casePercentage === 'number' ? ` · ${profile.casePercentage.toFixed(1)}% caixas` : '';
  const level = typeof profile.steamLevel === 'number' ? ` · nível ${profile.steamLevel}` : '';

  switch (profile.status) {
    case 'success':
      appendLog(job.id, `APROVADA · ${name} · ${value}${cases}${level}${profile.premium ? ' · 💎 premium' : ''}${time}`, 'success', profile.id);
      break;
    case 'out_of_range':
      appendLog(job.id, `Fora da faixa · ${name} · ${value}${time}`, 'skip', profile.id);
      break;
    case 'low_case_ratio':
      appendLog(job.id, `Poucas caixas · ${name} · ${value}${cases}${time}`, 'skip', profile.id);
      break;
    case 'online_profile':
      appendLog(job.id, `Descartada (${profile.personaStateLabel}) · ${name}`, 'skip', profile.id);
      break;
    case 'private_profile':
      appendLog(job.id, `Descartada (${profile.statusReason?.includes('404') ? 'inventário privado ou vazio' : 'perfil privado'}) · ${name}${time}`, 'skip', profile.id);
      break;
    case 'vac_banned':
      appendLog(job.id, `Descartada (VAC/Game ban: ${profile.gameBans}) · ${name}`, 'skip', profile.id);
      break;
    case 'wrong_country':
      appendLog(job.id, `Descartada (país ${profile.country} ≠ BR) · ${name}`, 'skip', profile.id);
      break;
    default:
      appendLog(job.id, `ERRO · ${name} · ${profile.statusReason || 'falha desconhecida'}${time}`, 'error', profile.id);
  }
}

// ----------------- Progresso -----------------
const PROGRESS_INTERVAL_MS = 400;

function buildProgress(job) {
  const processed = job.results.length;
  const elapsedMs = Math.max(Date.now() - (job.startedAt || Date.now()), 1);
  const ratePerMin = processed > 0 ? (processed / elapsedMs) * 60000 : 0;
  const remaining = Math.max(job.totalUnique - processed, 0);
  return {
    total: job.totalUnique,
    processed,
    remaining,
    counts: { ...(job.counts || {}) },
    approvedValueBRL: job.approvedValueBRL || 0,
    rateLimitHits: job.rateLimitHits || 0,
    inventoryConcurrency: (job.jobType === 'montuga' ? montugaLimiter : steamWebApiLimiter).concurrency,
    ratePerMin: Math.round(ratePerMin),
    etaSeconds: ratePerMin > 0 && remaining > 0 ? Math.round((remaining / ratePerMin) * 60) : 0,
    elapsedSeconds: Math.round(elapsedMs / 1000),
    status: job.status,
  };
}

function broadcastProgress(job, { force = false } = {}) {
  const now = Date.now();
  if (!force && now - (job.lastProgressAt || 0) < PROGRESS_INTERVAL_MS) {
    if (!job.progressTimer) {
      job.progressTimer = setTimeout(() => {
        job.progressTimer = null;
        broadcastProgress(job, { force: true });
      }, PROGRESS_INTERVAL_MS);
    }
    return;
  }
  job.lastProgressAt = now;
  broadcast(job, 'progress', buildProgress(job));
}

// ----------------- IDs processadas (gravação em lote) -----------------
const processedIdBuffer = new Set();
let processedFlushTimer = null;
let processedFlushPromise = Promise.resolve();
const PROCESSED_FLUSH_DELAY_MS = 2000;

function markSteamIdProcessed(steamId) {
  processedIdBuffer.add(steamId);
  if (!processedFlushTimer) {
    processedFlushTimer = setTimeout(() => {
      processedFlushTimer = null;
      flushProcessedSteamIds();
    }, PROCESSED_FLUSH_DELAY_MS);
  }
}

function flushProcessedSteamIds() {
  if (processedFlushTimer) {
    clearTimeout(processedFlushTimer);
    processedFlushTimer = null;
  }
  if (!processedIdBuffer.size) return processedFlushPromise;
  const ids = Array.from(processedIdBuffer);
  processedIdBuffer.clear();
  processedFlushPromise = processedFlushPromise
    .then(() => appendProcessedSteamIds(ids))
    .catch((error) => console.error('Falha ao registrar SteamIDs processadas:', error));
  return processedFlushPromise;
}

// ----------------- Execução paralela -----------------
// Processa a lista em blocos: primeiro a Steam filtra o bloco inteiro (rápido e barato),
// depois só as contas aprovadas do bloco vão para a API de inventário.
const STEAM_BLOCK_SIZE = envNumber('STEAM_BLOCK_SIZE', 500);
const MAX_RATE_LIMIT_REQUEUES = 3;

// Registra o resultado final de uma conta (log, contadores, tela, lista de processadas).
function recordProfileResult(job, profile, elapsedMs = null) {
  if (job.status === 'complete' || job.status === 'error') return;
  logProfileOutcome(job, profile, elapsedMs);
  job.results.push(profile);
  job.counts = job.counts || {};
  job.counts[profile.status] = (job.counts[profile.status] || 0) + 1;
  if (profile.status === 'success') {
    job.approvedValueBRL = (job.approvedValueBRL || 0) + (Number(profile.totalValueBRL) || 0);
  }
  job.updatedAt = Date.now();
  markSteamIdProcessed(profile.id);
  broadcast(job, 'profile-processed', profile);
  broadcastProgress(job);
}

// Fase 1: Steam (perfis + bans) para o próximo bloco inteiro, em chamadas de 100.
async function loadNextBlock(job) {
  const start = job.currentIndex;
  const ids = job.queue.slice(start, start + STEAM_BLOCK_SIZE);
  job.currentIndex += ids.length;
  const blockNumber = Math.floor(start / STEAM_BLOCK_SIZE) + 1;
  const blockTotal = Math.ceil(job.queue.length / STEAM_BLOCK_SIZE);
  const startedAt = Date.now();

  appendLog(job.id, `Bloco ${blockNumber}/${blockTotal}: verificando ${ids.length} contas na Steam…`, 'info');

  const chunks = [];
  for (let i = 0; i < ids.length; i += PROFILE_BATCH_SIZE) {
    chunks.push(ids.slice(i, i + PROFILE_BATCH_SIZE));
  }
  const maps = await Promise.all(chunks.map((chunk) => fetchProfilesBatch(job.id, chunk).catch((error) => {
    appendLog(job.id, `Falha inesperada ao consultar perfis na Steam: ${error.message}`, 'error');
    return new Map();
  })));

  const eligible = [];
  const count = { ready: 0, online_profile: 0, private_profile: 0, vac_banned: 0, steam_error: 0, wrong_country: 0 };
  for (const steamId of ids) {
    let info = null;
    for (const map of maps) {
      if (map.has(steamId)) { info = map.get(steamId); break; }
    }
    if (!info) {
      info = createBaseProfileInfo(steamId);
      info.status = 'steam_error';
      info.statusReason = 'Falha ao consultar perfil na Steam.';
    }
    count[info.status] = (count[info.status] || 0) + 1;
    if (info.status === 'ready') {
      eligible.push(info);
    } else {
      recordProfileResult(job, info);
    }
  }

  const apiName = job.jobType === 'montuga' ? 'Montuga' : 'SteamWebAPI';
  appendLog(
    job.id,
    `Bloco ${blockNumber}/${blockTotal}: Steam verificou ${ids.length} contas em ${((Date.now() - startedAt) / 1000).toFixed(1)}s → `
      + `${count.ready} aprovadas para a ${apiName} · ${count.online_profile} online/jogando · `
      + `${count.private_profile} privadas · ${count.vac_banned} banidas`
      + (count.wrong_country ? ` · ${count.wrong_country} fora do BR` : '')
      + (count.steam_error ? ` · ${count.steam_error} com erro` : ''),
    'info',
  );
  if (eligible.length) {
    appendLog(job.id, `Bloco ${blockNumber}/${blockTotal}: consultando inventário de ${eligible.length} contas na ${apiName}…`, 'info');
  }

  job.block = { number: blockNumber, total: blockTotal, eligible, next: 0, startedAt: Date.now() };
}

// Fase 2: inventário de uma conta aprovada pela Steam.
async function processInventory(job, profile) {
  const startedAt = Date.now();
  try {
    if (job.jobType === 'montuga') {
      await fetchMontugaInventory(job.id, profile);
    } else {
      await fetchSteamWebApiInventory(job.id, profile);
    }

    // Esgotou as tentativas por limite de requisições: volta para o fim do bloco em vez de virar erro.
    if (profile.rateLimited) {
      profile.requeues = (profile.requeues || 0) + 1;
      if (profile.requeues <= MAX_RATE_LIMIT_REQUEUES) {
        delete profile.rateLimited;
        profile.status = 'ready';
        profile.statusReason = null;
        job.block.eligible.push(profile);
        appendLog(job.id, `Limite persistente na API — conta reposicionada no fim do bloco (tentativa ${profile.requeues}).`, 'warn', profile.id);
        return;
      }
    }

    classifyInventory(job, profile);

    // Nível só é buscado para quem vai aparecer no relatório (economiza chamadas na Steam).
    if (profile.status === 'success') {
      try {
        const steamLevel = await fetchSteamLevelWithCache(profile.id);
        if (typeof steamLevel === 'number') profile.steamLevel = steamLevel;
      } catch (error) {
        console.warn(`Não foi possível consultar o nível da Steam para ${profile.id}.`, error);
      }
    }
  } catch (error) {
    console.error(`Falha inesperada ao processar ${profile.id}:`, error);
    profile.status = job.jobType === 'montuga' ? 'montuga_error' : 'inventory_error';
    profile.statusReason = `Erro inesperado: ${error.message}`;
  }
  recordProfileResult(job, profile, Date.now() - startedAt);
}

async function inventoryWorker(job) {
  while (
    job.status === 'processing'
    && !job.paused
    && !job.stopRequested
    && job.block
    && job.block.next < job.block.eligible.length
  ) {
    const profile = job.block.eligible[job.block.next++];
    await processInventory(job, profile);
  }
}

function blockHasPending(job) {
  return Boolean(job.block && job.block.next < job.block.eligible.length);
}

async function runJob(jobId) {
  const job = jobs.get(jobId);
  if (!job || job.running) return;
  job.running = true;
  try {
    while (job.status === 'processing' && !job.paused) {
      if (job.stopRequested) {
        await flushProcessedSteamIds();
        await finalizeJob(jobId, { manualStop: true, reason: job.manualStopReason });
        return;
      }

      if (blockHasPending(job)) {
        const limiter = job.jobType === 'montuga' ? montugaLimiter : steamWebApiLimiter;
        const remaining = job.block.eligible.length - job.block.next;
        const workerCount = Math.max(1, Math.min(limiter.concurrency, remaining));
        await Promise.all(Array.from({ length: workerCount }, () => inventoryWorker(job)));
        if (!blockHasPending(job) && job.block && job.status === 'processing' && !job.paused && !job.stopRequested) {
          const seconds = ((Date.now() - job.block.startedAt) / 1000).toFixed(1);
          appendLog(job.id, `Bloco ${job.block.number}/${job.block.total} concluído (${job.block.eligible.length} inventários em ${seconds}s).`, 'info');
        }
        continue;
      }

      if (job.currentIndex >= job.queue.length) {
        await flushProcessedSteamIds();
        await finalizeJob(jobId);
        return;
      }

      await loadNextBlock(job);
    }
    // Saiu por pausa: grava o que já foi processado.
    await flushProcessedSteamIds();
  } finally {
    job.running = false;
  }
}

function startProcessing(jobId, context) {
  runJob(jobId).catch((error) => {
    console.error(`Falha ao ${context}:`, error);
    failJob(jobId, 'Erro inesperado durante o processamento.');
  });
}

async function startJob(jobId, ids, webhookUrl, options = {}) {
  const job = jobs.get(jobId);
  if (!job) return;

  job.queue = [...new Set(ids.map((value) => value.trim()).filter(Boolean))];
  job.requestedIds = [...job.queue];
  job.totalUnique = job.queue.length;
  job.currentIndex = 0;
  job.results = [];
  job.logs = [];
  job.paused = false;
  job.status = 'processing';
  job.startedAt = Date.now();
  job.updatedAt = job.startedAt;
  job.webhookUrl = webhookUrl || job.webhookUrl;
  job.skippedSteamIds = Array.isArray(options.skippedSteamIds)
    ? options.skippedSteamIds
    : [];
  job.stopRequested = false;
  job.manualStopReason = null;
  job.block = null;
  job.counts = {};
  job.approvedValueBRL = 0;
  job.rateLimitHits = 0;

  const range = getValueRange();
  const inventoryLimiter = job.jobType === 'montuga' ? montugaLimiter : steamWebApiLimiter;
  appendLog(jobId, `Processando ${job.totalUnique} SteamIDs. ${inventoryLimiter.name}: ${inventoryLimiter.concurrency} consulta(s) simultânea(s).`);
  appendLog(jobId, `Filtros: somente contas offline, públicas, sem ban e com inventário entre ${formatBRL(range.min)} e ${formatBRL(range.max)}.`, 'info');
  if (job.skippedSteamIds.length) {
    const preview = job.skippedSteamIds.slice(0, 5).join(', ');
    appendLog(
      jobId,
      `${job.skippedSteamIds.length} SteamIDs já processadas foram ignoradas automaticamente.` +
        (job.skippedSteamIds.length > 5 ? ` Exemplos: ${preview}...` : ` (${preview})`),
      'warn',
    );
  }
  notifyWebhook(job, 'started', { requested: job.totalUnique });

  startProcessing(jobId, 'iniciar processamento');
}

// ----------------- Rotas -----------------
app.post('/friends/list', async (req, res) => {
  const input = Array.isArray(req.body?.steamIds) ? req.body.steamIds : [];
  const entries = input
    .map((value) => {
      const raw = String(value ?? '').trim();
      return {
        raw,
        sanitized: sanitizeSteamId(raw),
      };
    })
    .filter(({ raw }) => raw.length > 0);

  if (entries.length === 0) {
    res.status(400).json({ error: 'Informe pelo menos uma SteamID64.' });
    return;
  }

  try {
    const results = await Promise.all(entries.map(async ({ raw, sanitized }) => {
      if (!sanitized) {
        return {
          steamId: raw,
          error: 'SteamID64 inválido. Utilize 17 dígitos numéricos.',
        };
      }

      try {
        return await fetchFriendsForSteamId(sanitized);
      } catch (error) {
        return {
          steamId: raw || sanitized,
          error: error.message || 'Não foi possível carregar a lista de amigos.',
        };
      }
    }));

    res.json({ results });
  } catch (error) {
    console.error('Falha ao consultar listas de amigos da Steam.', error);
    res.status(500).json({ error: 'Não foi possível consultar as listas de amigos no momento.' });
  }
});

app.post('/process', async (req, res) => {
  try {
    const ids = (req.body.steam_ids || '')
      .split(/\s+/)
      .map((value) => sanitizeSteamId(value))
      .filter(Boolean);

    if (!ids.length) {
      return res.status(400).json({ error: 'Informe pelo menos um SteamID.' });
    }

    const uniqueIds = [...new Set(ids)];

    if (uniqueIds.length > MAX_STEAM_IDS_PER_JOB) {
      return res.status(400).json({ error: `Limite máximo de ${MAX_STEAM_IDS_LABEL} Steam IDs por requisição.` });
    }

    await flushProcessedSteamIds();
    const processedSet = await loadProcessedSteamIdSet();
    const filteredIds = uniqueIds.filter((id) => !processedSet.has(id));
    const skippedSteamIds = uniqueIds.filter((id) => processedSet.has(id));

    if (!filteredIds.length) {
      return res.status(400).json({
        error: 'Todos os Steam IDs informados já foram processados anteriormente.',
        ignoredSteamIds: skippedSteamIds,
      });
    }

    const webhookCandidate = (req.body.webhook_url || '').trim();
    if (webhookCandidate && !isValidWebhookUrl(webhookCandidate)) {
      return res.status(400).json({ error: 'Informe uma URL de webhook válida ou deixe o campo em branco.' });
    }

    const job = createJob();
    job.jobType = req.body.type === 'montuga' ? 'montuga' : 'steamwebapi';
    const requestBase = normalizeBaseUrl(resolveRequestBaseUrl(req));
    if (requestBase) {
      job.baseUrl = requestBase;
    }
    const shareLink = buildJobShareLink(job, requestBase);

    res.json({ jobId: job.id, shareLink, ignoredSteamIds: skippedSteamIds });

    startJob(job.id, filteredIds, webhookCandidate, { skippedSteamIds });
  } catch (error) {
    console.error('Falha ao iniciar processamento de SteamIDs:', error);
    res.status(500).json({ error: 'Não foi possível iniciar o processamento.' });
  }
});

app.post('/process/:jobId/pause', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job não encontrado.' });
  }
  if (job.status !== 'processing' || job.paused) {
    return res.status(400).json({ error: 'Nenhum processamento ativo para pausar.' });
  }
  job.paused = true;
  job.status = 'paused';
  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }
  flushProcessedSteamIds();
  appendLog(job.id, 'Processamento pausado pelo usuário. As consultas em andamento serão concluídas.');
  broadcast(job, 'job-paused', { ok: true });
  notifyWebhook(job, 'paused');
  res.json({ ok: true });
});

app.post('/process/:jobId/resume', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job não encontrado.' });
  }
  if (!job.paused) {
    return res.status(400).json({ error: 'Nenhum processamento pausado para retomar.' });
  }
  job.paused = false;
  job.status = 'processing';
  appendLog(job.id, 'Processamento retomado.');
  broadcast(job, 'job-resumed', { ok: true });
  notifyWebhook(job, 'resumed');

  startProcessing(job.id, 'retomar processamento');

  res.json({ ok: true });
});

app.post('/process/:jobId/stop', async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job não encontrado.' });
  }

  if (job.status === 'complete' || job.status === 'error') {
    return res.status(400).json({ error: 'Nenhum processamento ativo para finalizar.' });
  }

  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }

  const completionReason = 'Processamento finalizado manualmente pelo usuário.';
  const requestReason = 'Finalização manual solicitada pelo usuário.';

  if (job.status === 'paused') {
    try {
      job.paused = false;
      job.stopRequested = false;
      job.manualStopReason = completionReason;
      appendLog(job.id, completionReason, 'warn');
      await flushProcessedSteamIds();
      await finalizeJob(job.id, { manualStop: true, reason: completionReason });
      return res.json({ ok: true, finalized: true, reason: completionReason });
    } catch (error) {
      console.error('Falha ao finalizar job manualmente:', error);
      failJob(job.id, 'Não foi possível finalizar o processamento manualmente.');
      return res.status(500).json({ error: 'Não foi possível finalizar o processamento manualmente.' });
    }
  }

  if (job.status !== 'processing') {
    return res.status(400).json({ error: 'Nenhum processamento ativo para finalizar.' });
  }

  if (job.stopRequested) {
    return res.json({ ok: true, finalized: false, reason: requestReason });
  }

  job.stopRequested = true;
  job.manualStopReason = completionReason;
  appendLog(job.id, 'Finalização manual solicitada. Encerrando após as consultas em andamento.', 'warn');
  broadcast(job, 'job-stopping', { manual: true, reason: requestReason });

  return res.json({ ok: true, finalized: false, reason: requestReason });
});

app.get('/process/:jobId/partial-report', async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job não encontrado.' });
  }
  if (!job.results.length) {
    return res.status(400).json({ error: 'Ainda não há dados suficientes para gerar um relatório parcial.' });
  }

  try {
    const payload = await buildReport(job, { partial: true });
    const reportPath = await persistReportHtml(payload);
    if (reportPath) {
      payload.reportPath = reportPath;
      appendLog(job.id, `Prévia HTML salva em ${reportPath}.`);
    } else {
      appendLog(job.id, 'Não foi possível salvar a prévia HTML no disco.', 'warn');
    }
    await appendHistoryEntry(payload);
    notifyWebhook(job, 'partial', { totals: payload.totals });
    res.json(payload);
  } catch (error) {
    console.error('Falha ao gerar relatório parcial:', error);
    res.status(500).json({ error: 'Não foi possível gerar o relatório parcial.' });
  }
});

app.get('/process/:jobId/stream', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).end();
  }
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders?.();
  job.clients.add(res);
  req.on('close', () => {
    job.clients.delete(res);
  });
});

app.get('/process/:jobId/result', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job não encontrado.' });
  }
  if (!job.result) {
    return res.status(202).json({ status: job.status });
  }
  res.json(job.result);
});

app.get('/process/:jobId/inspect', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job não encontrado.' });
  }

  const totals = buildTotals(job.results, job.totalUnique);
  const requestBase = normalizeBaseUrl(resolveRequestBaseUrl(req));
  if (requestBase && !job.baseUrl) {
    job.baseUrl = requestBase;
  }
  const shareLink = buildJobShareLink(job, requestBase);

  res.json({
    jobId: job.id,
    jobType: job.jobType || 'steamwebapi',
    status: job.status,
    paused: job.paused,
    totals,
    successCount: totals.clean,
    requestedIds: job.requestedIds,
    pendingIds: getPendingIds(job),
    progress: buildProgress(job),
    skippedSteamIds: job.skippedSteamIds ?? [],
    results: job.results,
    logs: job.logs,
    reportHtml: job.result?.reportHtml ?? null,
    reportPath: job.result?.reportPath ?? null,
    partial: job.result?.partial ?? false,
    generatedAt: job.result?.generatedAt ?? null,
    error: job.result?.error ?? null,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    shareLink,
    manualStop: Boolean(job.result?.manualStop),
    stopRequested: Boolean(job.stopRequested),
    manualStopReason: job.result?.manualStopReason || job.manualStopReason || null,
  });
});

app.get('/process/active', (req, res) => {
  const requestedType = req.query.type === 'montuga' ? 'montuga'
    : req.query.type === 'steamwebapi' ? 'steamwebapi'
    : null;
  const job = findLatestActiveJob(requestedType);
  if (!job) {
    return res.json({ jobId: null });
  }

  const totals = buildTotals(job.results, job.totalUnique);
  const requestBase = normalizeBaseUrl(resolveRequestBaseUrl(req));
  if (requestBase && !job.baseUrl) {
    job.baseUrl = requestBase;
  }
  const shareLink = buildJobShareLink(job, requestBase);

  res.json({
    jobId: job.id,
    jobType: job.jobType || 'steamwebapi',
    status: job.status,
    paused: job.paused,
    totals,
    pendingCount: getPendingIds(job).length,
    updatedAt: job.updatedAt,
    shareLink,
  });
});

function buildHistoryHtml(entries) {
  const rows = entries.map((entry, index) => {
    const hasHtml = typeof entry.reportHtml === 'string' && entry.reportHtml.length > 0;
    const encodedHtml = hasHtml ? Buffer.from(entry.reportHtml, 'utf-8').toString('base64') : '';
    const isoTimestamp = new Date(entry.generatedAt || Date.now()).toISOString();
    const sanitizedTimestamp = isoTimestamp.replace(/[:.]/g, '-');
    const baseFileName = `${entry.partial ? 'previa' : 'relatorio'}_${sanitizeReportSegment(entry.jobId, 'job')}_${sanitizedTimestamp}.html`;
    const downloadHref = entry.reportPath
      ? `/${entry.reportPath.replace(/^\/+/, '')}`
      : hasHtml
        ? `data:text/html;base64,${encodedHtml}`
        : null;
    const escapedHref = downloadHref ? escapeHtml(downloadHref) : null;
    const iframeMarkup = hasHtml
      ? `<iframe src="data:text/html;base64,${encodedHtml}" sandbox="allow-same-origin"></iframe>`
      : '<p class="history-empty">Este registro não possui HTML disponível para visualização.</p>';
    const downloadMarkup = escapedHref
      ? `<a class="download-btn" href="${escapedHref}" download="${escapeHtml(baseFileName)}">Baixar HTML</a>`
      : '';

    return `
    <section class="history-entry">
      <header>
        <h2>Registro ${index + 1} • ${escapeHtml(currentDateTimeLabel(entry.generatedAt))}</h2>
        <span class="badge ${entry.partial ? 'badge-partial' : 'badge-final'}">${entry.partial ? 'Prévia' : 'Final'}</span>
        <span class="job-id">Job ${escapeHtml(entry.jobId || 'desconhecido')}</span>
      </header>
      ${downloadMarkup}
      <div class="history-metrics">
        <div><strong>${entry.totals?.requested ?? 0}</strong><span>IDs solicitadas</span></div>
        <div><strong>${entry.totals?.processed ?? 0}</strong><span>Processadas</span></div>
        <div><strong>${entry.totals?.clean ?? 0}</strong><span>Inventários avaliados</span></div>
        <div><strong>${entry.totals?.vacBanned ?? 0}</strong><span>VAC ban</span></div>
        <div><strong>${entry.totals?.steamErrors ?? 0}</strong><span>Falhas Steam</span></div>
        <div><strong>${entry.totals?.inventoryErrors ?? 0}</strong><span>Falhas Inventário</span></div>
        <div><strong>${entry.totals?.lowCaseRatio ?? 0}</strong><span>Filtrados caixas</span></div>
      </div>
      <details open>
        <summary>Visualizar HTML gerado</summary>
        ${iframeMarkup}
      </details>
    </section>
  `;
  }).join('');

  return `<!DOCTYPE html>
  <html lang="pt-BR">
    <head>
      <meta charset="utf-8" />
      <title>Histórico de relatórios (24h)</title>
      <style>
        body {
          font-family: 'Segoe UI', Roboto, sans-serif;
          background: #0f172a;
          color: #e2e8f0;
          margin: 0;
          padding: 24px;
        }
        h1 {
          margin-bottom: 24px;
        }
        .history-entry {
          background: rgba(15, 23, 42, 0.8);
          border: 1px solid rgba(148, 163, 184, 0.25);
          border-radius: 16px;
          padding: 20px;
          margin-bottom: 24px;
        }
        .download-btn {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 8px;
          background: rgba(34, 197, 94, 0.18);
          color: #4ade80;
          padding: 8px 16px;
          border-radius: 999px;
          text-decoration: none;
          font-weight: 600;
          font-size: 14px;
          margin-bottom: 16px;
        }
        .download-btn:hover {
          background: rgba(34, 197, 94, 0.28);
        }
        header {
          display: flex;
          gap: 12px;
          flex-wrap: wrap;
          align-items: center;
          margin-bottom: 16px;
        }
        .badge {
          padding: 4px 12px;
          border-radius: 999px;
          font-size: 12px;
          text-transform: uppercase;
          letter-spacing: 0.08em;
        }
        .badge-partial {
          background: rgba(250, 204, 21, 0.25);
          color: #facc15;
        }
        .badge-final {
          background: rgba(34, 197, 94, 0.2);
          color: #4ade80;
        }
        .job-id {
          font-size: 13px;
          color: #94a3b8;
        }
        .history-metrics {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
          gap: 12px;
          margin-bottom: 16px;
        }
        .history-metrics div {
          background: rgba(148, 163, 184, 0.12);
          border-radius: 12px;
          padding: 12px;
          text-align: center;
        }
        details {
          background: rgba(15, 23, 42, 0.6);
          border-radius: 12px;
          padding: 12px;
        }
        summary {
          cursor: pointer;
          font-weight: 600;
          margin-bottom: 8px;
        }
        iframe {
          width: 100%;
          min-height: 360px;
          border: none;
          border-radius: 12px;
          background: white;
        }
        .history-empty {
          padding: 16px;
          border-radius: 12px;
          background: rgba(148, 163, 184, 0.12);
          color: #cbd5f5;
        }
      </style>
    </head>
    <body>
      <h1>Relatórios gerados nas últimas 24 horas</h1>
      ${rows || '<p>Nenhum relatório disponível no período informado.</p>'}
    </body>
  </html>`;
}

app.get('/download-history', async (req, res) => {
  try {
    const history = await loadHistory();
    const entries = prepareHistoryEntries(history.entries);

    if (!entries.length) {
      return res.status(404).json({ error: 'Nenhum relatório disponível nas últimas 24 horas.' });
    }

    const html = buildHistoryHtml(entries);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="relatorios_24h.html"');
    res.send(html);
  } catch (error) {
    console.error('Falha ao gerar histórico consolidado:', error);
    res.status(500).json({ error: 'Não foi possível gerar o histórico das últimas 24 horas.' });
  }
});

app.get('/history/processed', async (req, res) => {
  try {
    const limitParam = Number.parseInt(req.query.limit, 10);
    let limit = Number.isFinite(limitParam) && limitParam > 0 ? limitParam : DEFAULT_PROCESSED_HISTORY_LIMIT;
    limit = Math.min(Math.max(limit, 1), MAX_PROCESSED_HISTORY_LIMIT);

    const history = await loadHistory();
    const sanitized = Array.isArray(history.processedSteamIds)
      ? history.processedSteamIds.map((value) => sanitizeSteamId(value)).filter(Boolean)
      : [];
    const unique = Array.from(new Set(sanitized));
    const total = unique.length;
    const steamIds = unique.slice(Math.max(total - limit, 0)).reverse();

    res.json({ total, steamIds });
  } catch (error) {
    console.error('Não foi possível carregar o histórico de SteamIDs processadas:', error);
    res.status(500).json({ error: 'Falha ao carregar o histórico de IDs processadas.' });
  }
});

app.get('/history/entries', async (req, res) => {
  try {
    const history = await loadHistory();
    const entries = await Promise.all(prepareHistoryEntries(history.entries).slice(0, 10).map(async (entry) => ({
      ...entry,
      reportHtml: (await readSavedReportHtml(entry)) || '',
    })));
    res.json({ entries });
  } catch (error) {
    console.error('Não foi possível carregar o histórico de relatórios:', error);
    res.status(500).json({ error: 'Falha ao carregar o histórico de relatórios.' });
  }
});


// ----------------- Relatórios salvos (permanentes) -----------------
function savedReportSummary(entry) {
  return {
    id: entry.id,
    jobId: entry.jobId,
    jobType: entry.jobType || 'steamwebapi',
    generatedAt: entry.generatedAt,
    partial: Boolean(entry.partial),
    manualStop: Boolean(entry.manualStop),
    successCount: entry.successCount ?? entry.totals?.clean ?? 0,
    approvedValueBRL: typeof entry.approvedValueBRL === 'number' ? entry.approvedValueBRL : null,
    processed: entry.totals?.processed ?? null,
    requested: entry.totals?.requested ?? null,
    reason: entry.reason || null,
    seed: entry.seed || null,
    startedAt: entry.startedAt || null,
    stoppedAt: entry.stoppedAt || null,
    blockedByHistory: typeof entry.blockedByHistory === 'number' ? entry.blockedByHistory : null,
  };
}

async function readSavedReportHtml(entry) {
  if (entry.reportPath) {
    const filePath = path.resolve(DATA_DIR, entry.reportPath);
    if (filePath.startsWith(path.resolve(DATA_DIR))) {
      try {
        return await fs.readFile(filePath, 'utf-8');
      } catch {
        // cai para o HTML embutido, se houver
      }
    }
  }
  return typeof entry.reportHtml === 'string' && entry.reportHtml ? entry.reportHtml : null;
}

app.get('/saved-reports', async (req, res) => {
  try {
    const history = await loadHistory();
    const type = ['montuga', 'steamwebapi', 'crawler'].includes(req.query.type) ? req.query.type : null;
    const entries = prepareHistoryEntries(history.entries)
      .filter((entry) => !type || (entry.jobType || 'steamwebapi') === type)
      .map(savedReportSummary);
    res.json({ entries });
  } catch (error) {
    console.error('Não foi possível listar os relatórios salvos:', error);
    res.status(500).json({ error: 'Falha ao carregar os relatórios salvos.' });
  }
});

app.get('/saved-reports/:id/html', async (req, res) => {
  try {
    const history = await loadHistory();
    const entry = (history.entries || []).find((item) => normalizeHistoryEntry(item)?.id === req.params.id);
    if (!entry) return res.status(404).send('Relatório não encontrado.');
    const html = await readSavedReportHtml(normalizeHistoryEntry(entry));
    if (!html) return res.status(410).send('O arquivo deste relatório não está mais disponível no servidor.');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.query.download === '1') {
      const date = String(entry.generatedAt || '').slice(0, 19).replace(/[:T]/g, '-');
      res.setHeader('Content-Disposition', `attachment; filename="relatorio_${entry.partial ? 'parcial' : 'final'}_${date}.html"`);
    }
    res.send(html);
  } catch (error) {
    console.error('Não foi possível abrir o relatório salvo:', error);
    res.status(500).send('Falha ao abrir o relatório.');
  }
});

app.delete('/saved-reports/:id', async (req, res) => {
  try {
    let removed = null;
    await queueHistoryMutation(async (history) => {
      const entries = history.entries || [];
      const kept = entries.filter((item) => {
        const normalized = normalizeHistoryEntry(item);
        if (normalized?.id === req.params.id) {
          removed = normalized;
          return false;
        }
        return true;
      });
      return removed ? { ...history, entries: kept } : null;
    });
    if (!removed) return res.status(404).json({ error: 'Relatório não encontrado.' });
    if (removed.reportPath) {
      const filePath = path.resolve(DATA_DIR, removed.reportPath);
      if (filePath.startsWith(path.resolve(DATA_DIR))) {
        await fs.unlink(filePath).catch(() => {});
      }
    }
    res.json({ ok: true });
  } catch (error) {
    console.error('Não foi possível excluir o relatório:', error);
    res.status(500).json({ error: 'Falha ao excluir o relatório.' });
  }
});

app.get('/process/:jobId/state', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job não encontrado.' });
  }
  res.json({
    status: job.status,
    paused: job.paused,
    processed: job.results.length,
    requested: job.totalUnique,
    stopRequested: Boolean(job.stopRequested),
    manualStop: Boolean(job.result?.manualStop),
  });
});

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    timestamp: new Date().toISOString(),
    distReady: existsSync(DIST_DIR),
  });
});

app.post('/auth', (req, res) => {
  if (!PANEL_PASSWORD) return res.json({ ok: true });
  const { password } = req.body;
  if (password === PANEL_PASSWORD) return res.json({ ok: true });
  res.status(401).json({ ok: false, error: 'Senha incorreta.' });
});

app.get('/settings', authMiddleware, (req, res) => {
  res.json(runtimeSettings);
});

app.post('/settings', authMiddleware, async (req, res) => {
  const { caseThreshold, webhookUrl, minValueBRL, maxValueBRL } = req.body;
  if (typeof caseThreshold === 'number' && caseThreshold >= 0 && caseThreshold <= 100) {
    runtimeSettings.caseThreshold = caseThreshold;
  }
  if (typeof minValueBRL === 'number' && minValueBRL >= 0) {
    runtimeSettings.minValueBRL = minValueBRL;
  }
  if (typeof maxValueBRL === 'number' && maxValueBRL > 0) {
    runtimeSettings.maxValueBRL = maxValueBRL;
  }
  if (typeof webhookUrl === 'string') {
    runtimeSettings.webhookUrl = webhookUrl.trim();
  }
  try {
    await savePanelSettings();
  } catch (err) {
    console.warn('Não foi possível salvar configurações:', err);
  }
  res.json(runtimeSettings);
});

// ----------------- Crawler recursivo de amigos -----------------
const crawler = createCrawler({
  dataDir: DATA_DIR,
  sanitizeSteamId,
  fetchFriendsForSteamId,
  fetchProfilesBatch,
  fetchMontugaInventory,
  markSteamIdProcessed,
  loadProcessedSteamIdSet,
  getValueRange,
  onComplete: async ({ reason, approved, stats, progress }) => {
    // Garante flush das SteamIDs processadas antes de montar o relatório definitivo
    await flushProcessedSteamIds();
    const sorted = [...approved].sort((a, b) => (Number(b.totalValueBRL) || 0) - (Number(a.totalValueBRL) || 0));
    const reportHtml = renderCrawlerReport({ approved: sorted, progress });
    const generatedAt = new Date().toISOString();
    const jobId = `crawler-${generatedAt.slice(0, 19).replace(/[:T]/g, '-')}`;
    const entry = {
      jobId,
      generatedAt,
      partial: reason === 'parada_manual' || reason === 'reset',
      manualStop: reason === 'parada_manual' || reason === 'reset',
      reason,
      seed: progress.seed,
      startedAt: progress.startedAt ? new Date(progress.startedAt).toISOString() : null,
      stoppedAt: new Date(progress.stoppedAt || Date.now()).toISOString(),
      blockedByHistory: progress.blockedByHistory || 0,
      reportHtml,
      successCount: approved.length,
      approvedValueBRL: stats.approvedValueBRL,
      jobType: 'crawler',
      totals: {
        requested: progress.visitedEvaluated,
        processed: progress.visitedEvaluated,
        clean: stats.approved,
        vacBanned: stats.banned,
        privateProfiles: stats.privateProfiles,
        outOfRange: stats.outOfRange,
        wrongCountry: stats.wrongCountry,
        online: stats.online,
        errors: stats.errors,
      },
    };
    const reportPath = await persistReportHtml(entry);
    if (reportPath) {
      entry.reportPath = reportPath;
      console.log(`📄 Relatório do crawler salvo em ${reportPath} (${approved.length} aprovadas, motivo: ${reason}).`);
    } else {
      console.warn('Falha ao persistir relatório do crawler no disco.');
    }
    await appendHistoryEntry(entry);
    return { reportPath };
  },
});

crawler.hydrate().catch((err) => console.warn('Falha ao hidratar crawler:', err));

app.post('/crawler/start', async (req, res) => {
  try {
    const seed = String(req.body?.seed || '').trim();
    const limit = req.body?.limit ? Number(req.body.limit) : undefined;
    const progress = await crawler.start({ seed, limit });
    res.json(progress);
  } catch (error) {
    res.status(400).json({ error: error.message || 'Não foi possível iniciar o crawler.' });
  }
});

app.post('/crawler/stop', async (_req, res) => {
  try {
    const progress = await crawler.stop();
    res.json(progress);
  } catch (error) {
    res.status(500).json({ error: error.message || 'Falha ao parar o crawler.' });
  }
});

// Zera as SteamIDs já processadas (com backup) e a fila do crawler. Os relatórios salvos continuam.
app.post('/history/processed/clear', authMiddleware, async (_req, res) => {
  try {
    const { running, workers } = crawler.getProgress();
    if (running) {
      return res.status(409).json({ error: 'Pare o crawler antes de limpar o histórico.' });
    }
    if (workers.explorer || workers.evaluator) {
      return res.status(409).json({ error: 'O crawler ainda está terminando o último lote. Tente de novo em alguns segundos.' });
    }
    if (findLatestActiveJob(null)) {
      return res.status(409).json({ error: 'Há uma análise em andamento. Finalize-a antes de limpar o histórico.' });
    }

    await flushProcessedSteamIds();
    await crawler.reset();

    let removed = 0;
    let backupFile = null;
    await queueHistoryMutation(async (history) => {
      const ids = history.processedSteamIds || [];
      if (!ids.length) return null;
      // Se o backup falhar, a exceção cancela a limpeza.
      const name = `processed_ids_backup_${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      await fs.writeFile(path.join(DATA_DIR, name), JSON.stringify({ processedSteamIds: ids }), 'utf-8');
      removed = ids.length;
      backupFile = name;
      return { ...history, processedSteamIds: [] };
    });
    console.log(`Histórico de SteamIDs limpo: ${removed} removidas. Backup: ${backupFile || 'nenhum'}.`);
    res.json({ removed, backupFile });
  } catch (error) {
    console.error('Falha ao limpar o histórico de SteamIDs:', error);
    res.status(500).json({ error: 'Falha ao limpar o histórico de IDs.' });
  }
});

app.post('/crawler/reset', async (_req, res) => {
  try {
    const progress = await crawler.reset();
    res.json(progress);
  } catch (error) {
    res.status(400).json({ error: error.message || 'Falha ao resetar o crawler.' });
  }
});

app.get('/crawler/status', (_req, res) => {
  res.json({
    progress: crawler.getProgress(),
    approved: crawler.getApprovedProfiles(100),
    logs: crawler.getLogs(100),
  });
});

app.get('/crawler/approved', (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 500, 1), 5000);
  res.json({ approved: crawler.getApprovedProfiles(limit) });
});

app.get('/crawler/report', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const approved = crawler.getApprovedProfiles(10000);
  const sorted = [...approved].sort((a, b) => (Number(b.totalValueBRL) || 0) - (Number(a.totalValueBRL) || 0));
  const progress = crawler.getProgress();
  res.send(renderCrawlerReport({ approved: sorted, progress }));
});

app.get('/crawler/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  crawler.subscribe(res);
  req.on('close', () => crawler.unsubscribe(res));
});

// Página standalone de controle do crawler (não depende do bundle React).
app.get('/crawler', (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(renderCrawlerPage());
});

function renderCrawlerReport({ approved, progress }) {
  const generatedLabel = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const totalBRL = approved.reduce((sum, p) => sum + (Number(p.totalValueBRL) || 0), 0);
  const rows = approved.map((p, i) => {
    const name = escapeHtml(p.name || 'N/A');
    const flag = p.country ? `<span class="flag">${escapeHtml(p.country)}</span>` : '<span class="muted">—</span>';
    const level = (p.steamLevel !== null && p.steamLevel !== undefined) ? p.steamLevel : '—';
    const valueCls = (Number(p.totalValueBRL) >= 3000) ? 'value-br premium' : 'value-br';
    const url = `https://steamcommunity.com/profiles/${encodeURIComponent(p.id)}`;
    return `
      <tr>
        <td>${i + 1}</td>
        <td><a class="profile-link" target="_blank" rel="noopener noreferrer" href="${url}">${name}</a></td>
        <td class="id-cell">${escapeHtml(p.id)}</td>
        <td>${flag}</td>
        <td>${level}</td>
        <td class="${valueCls}">R$ ${Number(p.totalValueBRL || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
        <td class="muted">${escapeHtml(new Date(p.approvedAt).toLocaleString('pt-BR'))}</td>
      </tr>
    `;
  }).join('');

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Relatório do crawler · ${approved.length} contas aprovadas</title>
  <style>
    :root { color-scheme: dark; font-family: 'Inter','Segoe UI',Roboto,sans-serif; }
    body { margin: 0; background: radial-gradient(120% 120% at 0% 0%, #1d4ed8 0%, #0b1120 55%, #030712 100%); color: #e2e8f0; min-height: 100vh; }
    .shell { max-width: 1400px; margin: 0 auto; padding: 32px 20px 64px; }
    header { display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; margin-bottom: 20px; }
    h1 { margin: 0; font-size: 26px; font-weight: 700; }
    .back { color: #cbd5f5; text-decoration: none; font-size: 14px; }
    .summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 14px; margin-bottom: 24px; }
    .tile { background: rgba(15,23,42,0.75); border: 1px solid rgba(148,163,184,0.25); border-radius: 14px; padding: 16px; }
    .tile .label { font-size: 11px; color: #94a3b8; letter-spacing: 0.08em; text-transform: uppercase; }
    .tile .value { font-size: 24px; font-weight: 700; margin-top: 6px; }
    .big { color: #4ade80; font-size: 30px; }
    .card { background: rgba(15,23,42,0.8); border: 1px solid rgba(148,163,184,0.25); border-radius: 18px; padding: 20px; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { padding: 10px 12px; text-align: left; border-bottom: 1px solid rgba(148,163,184,0.15); vertical-align: middle; }
    thead { background: rgba(51,65,85,0.75); position: sticky; top: 0; }
    th { color: #cbd5f5; font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; }
    tbody tr:nth-child(odd) { background: rgba(15,23,42,0.5); }
    tbody tr:nth-child(even) { background: rgba(30,41,59,0.4); }
    tbody tr:hover { background: rgba(59,130,246,0.15); }
    .id-cell { font-family: ui-monospace,SFMono-Regular,Menlo,monospace; color: #94a3b8; font-size: 12.5px; }
    .profile-link { color: #bfdbfe; text-decoration: none; font-weight: 600; }
    .profile-link:hover { text-decoration: underline; }
    /* Link clicado fica vermelho e marca como já visto (:visited) */
    .profile-link:visited { color: #f87171; }
    .profile-link:visited::before { content: '✓ '; color: #f87171; opacity: 0.7; }
    .value-br { color: #4ade80; font-weight: 700; font-family: ui-monospace,SFMono-Regular,Menlo,monospace; }
    .premium { color: #fbbf24; }
    .flag { font-weight: 700; font-size: 11px; background: rgba(59,130,246,0.2); color: #dbeafe; padding: 3px 10px; border-radius: 999px; }
    .muted { color: #94a3b8; }
    .meta { color: #94a3b8; font-size: 13px; margin-bottom: 20px; }
    .controls { display: flex; gap: 12px; flex-wrap: wrap; align-items: center; margin-bottom: 20px; }
    input[type=text] { padding: 10px 12px; border-radius: 10px; border: 1px solid rgba(148,163,184,0.25); background: rgba(15,23,42,0.6); color: #e2e8f0; font-size: 14px; min-width: 260px; }
    button { padding: 10px 18px; border-radius: 999px; border: none; font-weight: 600; font-size: 14px; cursor: pointer; background: rgba(148,163,184,0.2); color: #e2e8f0; }
    button:hover { background: rgba(148,163,184,0.3); }
    .tbl-wrap { overflow-x: auto; }
  </style>
</head>
<body>
  <div class="shell">
    <header>
      <h1>📄 Relatório do crawler</h1>
      <div style="display:flex; gap:12px; align-items:center;">
        <a class="back" href="/crawler">← voltar ao painel</a>
        <a class="back" href="/">início</a>
      </div>
    </header>
    <p class="meta">Varredura iniciada em ${escapeHtml(progress?.startedAt ? new Date(progress.startedAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '—')} · gerado em ${escapeHtml(generatedLabel)} · semente ${escapeHtml(progress?.seed || '—')} · ordem: <b>maior valor primeiro</b> · links em <span style="color:#f87171">vermelho</span> = já clicados por você neste navegador.</p>

    <div class="summary">
      <div class="tile"><div class="label">✅ Aprovadas</div><div class="value big">${approved.length.toLocaleString('pt-BR')}</div></div>
      <div class="tile"><div class="label">💰 Valor total</div><div class="value">R$ ${totalBRL.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div></div>
      <div class="tile"><div class="label">Visitadas (avaliar)</div><div class="value">${(progress?.visitedEvaluated || 0).toLocaleString('pt-BR')}</div></div>
      <div class="tile"><div class="label">Visitadas (explore)</div><div class="value">${(progress?.visitedExplored || 0).toLocaleString('pt-BR')}</div></div>
      <div class="tile"><div class="label">Fila restante</div><div class="value">${(progress?.evaluateQueueSize || 0).toLocaleString('pt-BR')}</div></div>
      <div class="tile"><div class="label">⛔ Bloqueadas (já no histórico)</div><div class="value">${(progress?.blockedByHistory || 0).toLocaleString('pt-BR')}</div></div>
    </div>

    <div class="card">
      <div class="controls">
        <input id="filter" type="text" placeholder="🔍 filtrar por nome, Steam ID ou país..." oninput="applyFilter()" />
        <button onclick="exportCsv()">⬇ Baixar CSV</button>
        <button onclick="location.reload()">↻ Atualizar</button>
        <span class="muted">${approved.length.toLocaleString('pt-BR')} linhas · abra em nova aba para clicar nos nomes sem perder a lista</span>
      </div>
      <div class="tbl-wrap">
        <table id="tbl">
          <thead>
            <tr>
              <th>#</th>
              <th>Nome</th>
              <th>Steam ID</th>
              <th>País</th>
              <th>Nível</th>
              <th>Valor (BRL)</th>
              <th>Aprovado em</th>
            </tr>
          </thead>
          <tbody>
            ${rows || '<tr><td colspan="7" class="muted" style="padding:28px;text-align:center;">Nenhuma conta aprovada ainda.</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>
  </div>
<script>
function applyFilter() {
  const q = document.getElementById('filter').value.trim().toLowerCase();
  const rows = document.querySelectorAll('#tbl tbody tr');
  rows.forEach(tr => {
    if (!q) { tr.style.display = ''; return; }
    tr.style.display = tr.textContent.toLowerCase().includes(q) ? '' : 'none';
  });
}
function exportCsv() {
  const rows = [['Rank','Nome','SteamID','País','Nível','Valor','Aprovado em']];
  document.querySelectorAll('#tbl tbody tr').forEach(tr => {
    if (tr.style.display === 'none') return;
    const cells = tr.querySelectorAll('td');
    rows.push([...cells].map(td => '"' + (td.innerText || '').replace(/"/g, '""') + '"'));
  });
  const csv = rows.map(r => r.join(',')).join('\\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'crawler-aprovadas-' + new Date().toISOString().slice(0,10) + '.csv';
  a.click();
}
</script>
</body>
</html>`;
}

function renderCrawlerPage() {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Crawler · Art Cases</title>
  <style>
    :root { color-scheme: dark; font-family: 'Inter','Segoe UI',Roboto,sans-serif; }
    body { margin: 0; background: radial-gradient(120% 120% at 0% 0%, #1d4ed8 0%, #0b1120 55%, #030712 100%); color: #e2e8f0; min-height: 100vh; }
    .shell { max-width: 1200px; margin: 0 auto; padding: 32px 20px 64px; }
    header { display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; margin-bottom: 24px; }
    h1 { margin: 0; font-size: 26px; font-weight: 700; }
    a.back { color: #cbd5f5; text-decoration: none; font-size: 14px; }
    .card { background: rgba(15,23,42,0.82); border: 1px solid rgba(148,163,184,0.25); border-radius: 18px; padding: 20px; margin-bottom: 20px; }
    label { display: block; font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #94a3b8; margin-bottom: 6px; }
    input[type=text], input[type=number] { width: 100%; padding: 10px 12px; border-radius: 10px; border: 1px solid rgba(148,163,184,0.25); background: rgba(15,23,42,0.6); color: #e2e8f0; font-size: 14px; box-sizing: border-box; }
    .row { display: grid; grid-template-columns: 2fr 1fr auto auto auto; gap: 12px; align-items: end; }
    button { padding: 10px 18px; border-radius: 999px; border: none; font-weight: 600; font-size: 14px; cursor: pointer; }
    .btn-primary { background: linear-gradient(90deg,#f97316,#ea580c); color: white; }
    .btn-stop { background: rgba(239,68,68,0.9); color: white; }
    .btn-reset { background: rgba(148,163,184,0.2); color: #e2e8f0; border: 1px solid rgba(148,163,184,0.3); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
    .tile { background: rgba(15,23,42,0.6); border: 1px solid rgba(148,163,184,0.25); border-radius: 14px; padding: 14px; min-width: 0; }
    .tile .label { font-size: 11px; color: #94a3b8; letter-spacing: 0.08em; text-transform: uppercase; }
    .tile .value { font-size: 22px; font-weight: 700; margin-top: 6px; overflow-wrap: anywhere; word-break: break-all; line-height: 1.1; }
    .value-sm { font-size: 18px; }
    .value-id { font-family: ui-monospace,SFMono-Regular,Menlo,monospace; font-size: 14px !important; font-weight: 600; }
    .badge { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .badge-on { background: rgba(34,197,94,0.2); color: #4ade80; }
    .badge-off { background: rgba(148,163,184,0.2); color: #cbd5f5; }
    .log { background: rgba(2,6,23,0.8); border: 1px solid rgba(148,163,184,0.2); border-radius: 12px; padding: 12px; font-family: ui-monospace,SFMono-Regular,Menlo,monospace; font-size: 12.5px; max-height: 420px; overflow-y: auto; line-height: 1.55; }
    .log .l-info { color: #cbd5f5; }
    .log .l-success { color: #4ade80; font-weight: 600; }
    .log .l-warn { color: #facc15; }
    .log .l-error { color: #fca5a5; }
    .log time { color: #64748b; margin-right: 8px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 8px 10px; text-align: left; border-bottom: 1px solid rgba(148,163,184,0.15); }
    th { color: #94a3b8; text-transform: uppercase; font-size: 11px; letter-spacing: 0.08em; }
    .value-br { color: #4ade80; font-weight: 700; }
    .flag { font-weight: 700; font-size: 11px; background: rgba(59,130,246,0.2); color: #dbeafe; padding: 2px 8px; border-radius: 999px; }
    .section-title { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
    .section-title h2 { margin: 0; font-size: 18px; }
    .muted { color: #94a3b8; font-size: 13px; }
  </style>
</head>
<body>
  <div class="shell">
    <header>
      <h1>🕷️ Crawler · Art Cases</h1>
      <div style="display:flex; gap:12px; align-items:center;">
        <a class="back" href="/crawler/report" target="_blank" style="padding:8px 16px; border-radius:999px; background:rgba(34,197,94,0.2); color:#4ade80; font-weight:600; border:1px solid rgba(34,197,94,0.35);">📄 Abrir relatório</a>
        <a class="back" href="/">← análise padrão</a>
      </div>
    </header>

    <div class="card">
      <div class="row">
        <div>
          <label>SteamID semente</label>
          <input id="seed" type="text" placeholder="76561198000000000" />
        </div>
        <div>
          <label>Limite de contas</label>
          <input id="limit" type="number" value="200000" min="100" max="1000000" />
        </div>
        <button id="btnStart" class="btn-primary">Iniciar</button>
        <button id="btnStop" class="btn-stop" disabled>Parar</button>
        <button id="btnReset" class="btn-reset">Resetar</button>
        <button id="btnClearHistory" class="btn-reset">Limpar histórico de IDs</button>
      </div>
      <p class="muted" style="margin: 12px 0 0;">
        Filtros aplicados automaticamente: só contas <b>offline</b>, <b>públicas</b>, <b>sem VAC/Game ban</b>,
        <b>sem país ou com país = BR</b>, <b>inventário entre R$ 1.000 e R$ 8.000</b>.
      </p>
    </div>

    <div class="card">
      <div class="section-title">
        <h2>Status ao vivo</h2>
        <span id="badgeRunning" class="badge badge-off">parado</span>
      </div>
      <div class="grid">
        <div class="tile"><div class="label">Semente</div><div class="value value-id" id="statSeed">—</div></div>
        <div class="tile"><div class="label">🕒 Começou em</div><div class="value value-sm" id="statStartedAt">—</div><div class="muted" id="statDuration" style="margin-top:4px;"></div></div>
        <div class="tile" style="border-color: rgba(239,68,68,0.45);"><div class="label">⛔ Bloqueadas (já no histórico)</div><div class="value" id="statBlocked" style="color:#fca5a5;">0</div></div>
        <div class="tile" style="border-color: rgba(249,115,22,0.5);"><div class="label">🌐 Universo (fila + visitadas)</div><div class="value value-sm" id="statUniverse" style="color:#fdba74;">0 / 0</div></div>
        <div class="tile"><div class="label">Visitadas (explore)</div><div class="value" id="statExplored">0</div></div>
        <div class="tile"><div class="label">Visitadas (avaliar)</div><div class="value" id="statEvaluated">0</div></div>
        <div class="tile"><div class="label">Fila explorar</div><div class="value" id="statQueueExplore">0</div></div>
        <div class="tile"><div class="label">Fila avaliar</div><div class="value" id="statQueueEval">0</div></div>
        <div class="tile" style="border-color: rgba(34,197,94,0.5);"><div class="label">✅ Aprovadas</div><div class="value" id="statApproved" style="color:#4ade80;">0</div></div>
        <div class="tile"><div class="label">Fora da faixa</div><div class="value" id="statOOR">0</div></div>
        <div class="tile"><div class="label">Fora do BR</div><div class="value" id="statCountry">0</div></div>
        <div class="tile"><div class="label">Online/Jogando</div><div class="value" id="statOnline">0</div></div>
        <div class="tile"><div class="label">Privadas</div><div class="value" id="statPrivate">0</div></div>
        <div class="tile"><div class="label">Banidas</div><div class="value" id="statBanned">0</div></div>
        <div class="tile"><div class="label">Erros</div><div class="value" id="statErrors">0</div></div>
        <div class="tile"><div class="label">429 (rate limit)</div><div class="value" id="stat429">0</div></div>
        <div class="tile" style="border-color: rgba(250,204,21,0.5);"><div class="label">💰 Valor aprovado</div><div class="value value-sm" id="statValue">R$ 0</div></div>
      </div>
    </div>

    <div class="card">
      <div class="section-title">
        <h2>Últimas aprovadas</h2>
        <span class="muted">top 50</span>
      </div>
      <div style="max-height: 380px; overflow-y: auto;">
        <table>
          <thead><tr><th>#</th><th>Nome</th><th>Steam ID</th><th>País</th><th>Nível</th><th>Valor</th><th>Quando</th></tr></thead>
          <tbody id="approvedBody"></tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="section-title">
        <h2>📁 Relatórios salvos</h2>
        <span class="muted">salvo automaticamente ao parar, ao terminar ou antes de resetar</span>
      </div>
      <div style="max-height: 380px; overflow-y: auto;">
        <table>
          <thead><tr><th>Começou</th><th>Terminou</th><th>Semente</th><th>Aprovadas</th><th>Valor</th><th>Bloqueadas</th><th>Motivo</th><th></th></tr></thead>
          <tbody id="savedBody"><tr><td colspan="8" class="muted">carregando…</td></tr></tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="section-title">
        <h2>Log ao vivo</h2>
        <span class="muted">últimas 500 mensagens</span>
      </div>
      <div id="log" class="log"></div>
    </div>
  </div>

<script>
const fmtBRL = (v) => 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtInt = (v) => Number(v || 0).toLocaleString('pt-BR');
const fmtTime = (ts) => new Date(ts).toLocaleTimeString('pt-BR');
const fmtDateTime = (v) => v ? new Date(v).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
const fmtDuration = (ms) => { const m = Math.max(0, Math.floor(ms / 60000)); return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0'); };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const REASONS = { limite_atingido: 'terminou (limite)', fila_esgotada: 'terminou (fila vazia)', parada_manual: 'parado por você', reset: 'salvo antes do reset' };
let lastProgress = null;
let lastReportSaved = null;

function renderTiming(p) {
  document.getElementById('statStartedAt').textContent = fmtDateTime(p.startedAt);
  const dur = document.getElementById('statDuration');
  if (!p.startedAt) { dur.textContent = ''; return; }
  const end = p.running ? Date.now() : (p.stoppedAt || Date.now());
  dur.textContent = (p.running ? 'rodando há ' : 'durou ') + fmtDuration(end - p.startedAt);
}

async function loadSavedReports() {
  const body = document.getElementById('savedBody');
  try {
    const r = await fetch('/saved-reports?type=crawler');
    const j = await r.json();
    const list = (j.entries || []).filter((e) => e.successCount > 0 || e.processed > 0);
    if (!list.length) { body.innerHTML = '<tr><td colspan="8" class="muted">Nenhum relatório salvo ainda.</td></tr>'; return; }
    body.innerHTML = list.map((e) => {
      const id = encodeURIComponent(e.id);
      return '<tr>'
        + '<td>' + fmtDateTime(e.startedAt) + '</td>'
        + '<td>' + fmtDateTime(e.stoppedAt || e.generatedAt) + '</td>'
        + '<td style="font-family:monospace;color:#94a3b8">' + esc(e.seed || '—') + '</td>'
        + '<td style="color:#4ade80;font-weight:700">' + fmtInt(e.successCount) + '</td>'
        + '<td class="value-br">' + fmtBRL(e.approvedValueBRL) + '</td>'
        + '<td>' + (e.blockedByHistory == null ? '—' : fmtInt(e.blockedByHistory)) + '</td>'
        + '<td class="muted">' + esc(REASONS[e.reason] || (e.reason || '—')) + '</td>'
        + '<td style="white-space:nowrap"><a style="color:#bfdbfe" target="_blank" href="/saved-reports/' + id + '/html">abrir</a> · '
        + '<a style="color:#bfdbfe" href="/saved-reports/' + id + '/html?download=1">baixar</a></td>'
        + '</tr>';
    }).join('');
  } catch (e) {
    body.innerHTML = '<tr><td colspan="8" class="muted">Falha ao carregar relatórios.</td></tr>';
  }
}

function renderProgress(p) {
  lastProgress = p;
  if (lastReportSaved === false && p.reportSaved) loadSavedReports();
  lastReportSaved = Boolean(p.reportSaved);
  renderTiming(p);
  document.getElementById('statBlocked').textContent = fmtInt(p.blockedByHistory || 0);
  document.getElementById('statSeed').textContent = p.seed || '—';
  document.getElementById('statUniverse').textContent = fmtInt(p.universeSize || 0) + ' / ' + fmtInt(p.limit || 0) + (p.universeFull ? ' ✓ cheio' : '');
  document.getElementById('statExplored').textContent = fmtInt(p.visitedExplored);
  document.getElementById('statEvaluated').textContent = fmtInt(p.visitedEvaluated);
  document.getElementById('statQueueExplore').textContent = fmtInt(p.exploreQueueSize);
  document.getElementById('statQueueEval').textContent = fmtInt(p.evaluateQueueSize);
  document.getElementById('statApproved').textContent = fmtInt(p.stats.approved);
  document.getElementById('statOOR').textContent = fmtInt(p.stats.outOfRange);
  document.getElementById('statCountry').textContent = fmtInt(p.stats.wrongCountry);
  document.getElementById('statOnline').textContent = fmtInt(p.stats.online);
  document.getElementById('statPrivate').textContent = fmtInt(p.stats.privateProfiles);
  document.getElementById('statBanned').textContent = fmtInt(p.stats.banned);
  document.getElementById('statErrors').textContent = fmtInt(p.stats.errors);
  document.getElementById('stat429').textContent = fmtInt(p.stats.rateLimit429);
  document.getElementById('statValue').textContent = fmtBRL(p.stats.approvedValueBRL);
  const badge = document.getElementById('badgeRunning');
  badge.className = 'badge ' + (p.running ? 'badge-on' : 'badge-off');
  badge.textContent = p.running ? '● rodando' : 'parado';
  document.getElementById('btnStart').disabled = p.running;
  document.getElementById('btnStop').disabled = !p.running;
  document.getElementById('btnReset').disabled = p.running;
}

function appendLog(entry) {
  const log = document.getElementById('log');
  const line = document.createElement('div');
  line.className = 'l-' + (entry.type || 'info');
  line.innerHTML = '<time>' + fmtTime(entry.ts) + '</time>' + entry.msg.replace(/</g, '&lt;');
  log.appendChild(line);
  if (log.children.length > 500) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}

function renderApproved(list) {
  const body = document.getElementById('approvedBody');
  body.innerHTML = '';
  list.slice(0, 50).forEach((p, i) => {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td>' + (i + 1) + '</td>'
      + '<td><a style="color:#bfdbfe" target="_blank" href="https://steamcommunity.com/profiles/' + p.id + '">' + (p.name || 'N/A').replace(/</g, '&lt;') + '</a></td>'
      + '<td style="font-family:monospace;color:#94a3b8">' + p.id + '</td>'
      + '<td>' + (p.country ? '<span class="flag">' + p.country + '</span>' : '—') + '</td>'
      + '<td>' + (p.steamLevel ?? '—') + '</td>'
      + '<td class="value-br">' + fmtBRL(p.totalValueBRL) + '</td>'
      + '<td class="muted">' + new Date(p.approvedAt).toLocaleString('pt-BR') + '</td>';
    body.appendChild(tr);
  });
}

async function init() {
  try {
    const r = await fetch('/crawler/status');
    const s = await r.json();
    renderProgress(s.progress);
    s.logs.forEach(appendLog);
    renderApproved(s.approved);
    if (s.progress.seed) document.getElementById('seed').value = s.progress.seed;
    if (s.progress.limit) document.getElementById('limit').value = s.progress.limit;
  } catch (e) { console.error(e); }
  loadSavedReports();
  setInterval(() => { if (lastProgress) renderTiming(lastProgress); }, 30000);

  const es = new EventSource('/crawler/stream');
  es.addEventListener('progress', (e) => renderProgress(JSON.parse(e.data)));
  es.addEventListener('log', (e) => appendLog(JSON.parse(e.data)));
  es.addEventListener('approved', async () => {
    try {
      const r = await fetch('/crawler/approved?limit=50');
      const j = await r.json();
      renderApproved(j.approved);
    } catch (_) {}
  });
  es.onerror = () => console.warn('SSE desconectado, reconectando...');
}

document.getElementById('btnStart').addEventListener('click', async () => {
  const seed = document.getElementById('seed').value.trim();
  const limit = Number(document.getElementById('limit').value) || 200000;
  if (!/^\\d{17}$/.test(seed)) { alert('SteamID precisa ter 17 dígitos.'); return; }
  const r = await fetch('/crawler/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seed, limit }) });
  if (!r.ok) { const j = await r.json().catch(() => ({})); alert(j.error || 'Falha ao iniciar.'); return; }
});

document.getElementById('btnStop').addEventListener('click', async () => {
  await fetch('/crawler/stop', { method: 'POST' });
});

document.getElementById('btnReset').addEventListener('click', async () => {
  if (!confirm('Resetar vai apagar fila, visitadas e estatísticas (o relatório é salvo antes, e o histórico de IDs continua). Continuar?')) return;
  const r = await fetch('/crawler/reset', { method: 'POST' });
  if (!r.ok) { const j = await r.json().catch(() => ({})); alert(j.error || 'Falha ao resetar.'); return; }
  document.getElementById('log').innerHTML = '';
  document.getElementById('approvedBody').innerHTML = '';
  loadSavedReports();
});

document.getElementById('btnClearHistory').addEventListener('click', async () => {
  if (!confirm('Limpar TODO o histórico de IDs já processadas e resetar a fila do crawler? Essas contas poderão aparecer de novo. Um backup é salvo e os relatórios continuam.')) return;
  const clear = (password) => fetch('/history/processed/clear', { method: 'POST', headers: password ? { 'X-Panel-Password': password } : {} });
  try {
    let r = await clear();
    if (r.status === 401) {
      const password = prompt('Senha do painel:');
      if (!password) return;
      r = await clear(password);
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { alert(j.error || 'Falha ao limpar o histórico.'); return; }
    alert(fmtInt(j.removed) + ' IDs removidas do histórico.' + (j.backupFile ? ' Backup: ' + j.backupFile : ''));
    location.reload();
  } catch (e) {
    alert('Falha de conexão ao limpar o histórico.');
  }
});

init();
</script>
</body>
</html>`;
}

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/process') || req.path.startsWith('/download-history') || req.path.startsWith('/crawler')) {
    return next();
  }
  const indexFile = path.join(DIST_DIR, 'index.html');
  if (!existsSync(indexFile)) {
    return res.status(404).send('Aplicação front-end não está construída. Execute npm run build.');
  }
  res.sendFile(indexFile);
});

app.listen(PORT, () => console.log(`✅ Servidor iniciado em http://localhost:${PORT}`));
