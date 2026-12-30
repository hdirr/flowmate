// Uso de disco (CF-B): banco do Supabase e volumes do Railway (Evolution). Só mede; quem abre os
// alertas é o evaluateAlerts (health.js), com OPS_ALERTS=on.
//
// Supabase: database_size_bytes() sobre SUPABASE_DB_LIMIT_MB (padrão 500, o plano grátis).
// Railway: RAILWAY_PROJECT_TOKEN, token de PROJETO (nunca de conta), header Project-Access-Token.
//   Só consultas (query), e o token nunca vai para log nem para o alerta. Sem o token → não mede.
export const DISK_HIGH = 70, DISK_CRITICAL = 85;
export const DISK_MARGIN = 3;            // só fecha 3 pontos abaixo, para não abrir e fechar na borda
const INTERVAL_MS = 15 * 60_000;
const RAILWAY_URL = 'https://backboard.railway.com/graphql/v2';
const RAILWAY_TIMEOUT_MS = 4_000;   // para as duas consultas juntas
const MIN_TIME_MS = 1_000;          // com menos que isto até o prazo, fica para a próxima rodada
const hide = (text, token) => (token ? String(text).split(token).join('***') : String(text));

// → { subject, name, usedMB, limitMB, pct }. Erro lança.
export async function supabaseDisk(db) {
  const { data, error } = await db.rpc('database_size_bytes');
  if (error) throw new Error(`database_size_bytes: ${error.message}`);
  const usedMB = Number(data) / 1_048_576;
  if (!(usedMB > 0)) throw new Error('database_size_bytes: resposta inválida');
  const limitMB = Number(process.env.SUPABASE_DB_LIMIT_MB) > 0 ? Number(process.env.SUPABASE_DB_LIMIT_MB) : 500;
  return { subject: 'supabase', name: 'Banco do Supabase', usedMB, limitMB, pct: (usedMB / limitMB) * 100 };
}

let environmentId = null;   // do token; não muda
async function railway(query, variables, { token, fetchFn, signal }) {
  const r = await fetchFn(RAILWAY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Project-Access-Token': token },
    body: JSON.stringify({ query, variables }),
    redirect: 'error',   // num redirecionamento, este cabeçalho iria junto
    signal,
  });
  const json = await r.json().catch(() => null);
  if (!r.ok || json?.errors?.length || !json?.data) {
    throw new Error(`railway ${r.status}: ${hide(json?.errors?.[0]?.message || 'sem dados', token).slice(0, 150)}`);
  }
  return json.data;
}

// → null (sem token) ou a lista de volumes do ambiente do token; pct null = existe, mas veio sem medida.
// Erro lança.
export async function railwayDisks({ token: raw = process.env.RAILWAY_PROJECT_TOKEN, fetchFn = fetch, timeoutMs = RAILWAY_TIMEOUT_MS } = {}) {
  const token = String(raw || '').trim();
  if (!token) return null;
  // Com quebra de linha no meio, o fetch recusa o cabeçalho e põe o valor inteiro na mensagem de erro.
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('RAILWAY_PROJECT_TOKEN inválido (espaço ou quebra de linha)');
  const ctx = { token, fetchFn, signal: AbortSignal.timeout(timeoutMs) };
  if (!environmentId) {
    const d = await railway('query { projectToken { environmentId } }', {}, ctx);
    if (!d.projectToken?.environmentId) throw new Error('railway: o token não é de projeto');
    environmentId = d.projectToken.environmentId;
  }
  const d = await railway(`query ($id: String!) { environment(id: $id) { volumeInstances { edges { node {
    currentSizeMB sizeMB deletedAt isPendingDeletion volume { id name } } } } } }`, { id: environmentId }, ctx);
  const edges = d.environment?.volumeInstances?.edges;
  if (!Array.isArray(edges)) throw new Error('railway: volumes não informados');
  return edges.map(e => e.node).filter(n => n && !n.deletedAt && !n.isPendingDeletion)
    .map(n => ({
      subject: `railway:${n.volume?.id || n.volume?.name}`, name: `Volume ${n.volume?.name || ''} do Railway`.replace('  ', ' '),
      usedMB: n.currentSizeMB, limitMB: n.sizeMB, pct: n.sizeMB > 0 && Number.isFinite(n.currentSizeMB) ? (n.currentSizeMB / n.sizeMB) * 100 : null,
    }));
}

// O que fazer com cada alerta: true abre, false fecha, null deixa como está (perto da borda).
export const diskState = (pct, limit) => (pct >= limit ? true : pct < limit - DISK_MARGIN ? false : null);
export const diskDetail = d => `${d.name}: ${Math.round(d.pct)}% (${Math.round(d.usedMB)} de ${Math.round(d.limitMB)} MB)`;

let lastRun = 0;
// Mede tudo, no máximo a cada 15 min. Uma medição que falha não esconde a outra, nem mexe no alerta dela.
export async function measureDisks(db, { now = Date.now(), force = false, deadline = Date.now() + RAILWAY_TIMEOUT_MS, ...opts } = {}) {
  if (!force && now - lastRun < INTERVAL_MS) return null;
  const left = deadline - Date.now();
  if (left < MIN_TIME_MS) return null;
  lastRun = now;
  const results = await Promise.allSettled([supabaseDisk(db), railwayDisks({ timeoutMs: Math.min(left, RAILWAY_TIMEOUT_MS), ...opts })]);
  const errors = results.filter(r => r.status === 'rejected').map(r => hide(r.reason?.message || r.reason, String(opts.token ?? process.env.RAILWAY_PROJECT_TOKEN ?? '').trim()).slice(0, 200));
  for (const e of errors) console.error('[disk]', e);
  return { disks: results.flatMap(r => (r.status === 'fulfilled' && r.value ? r.value : [])), errors, railwayRead: results[1].status === 'fulfilled' };
}

// Só para os testes locais.
export function _resetDisk() { lastRun = 0; environmentId = null; }
