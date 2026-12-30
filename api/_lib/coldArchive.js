import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { supabaseDisk, DISK_CRITICAL } from './disk.js';
import { openAlert, resolveAlert } from './health.js';

// Camada fria (CF-B): número arquivado há mais de 6 meses vai para o bucket privado `line-archive`.
//
// DESLIGADA. Duas chaves globais na Vercel, e a segunda não vale sem a primeira:
//   COLD_ARCHIVE=on        copia e confere. Não apaga nada.
//   COLD_ARCHIVE_PURGE=on  tira do banco as mensagens que estão no arquivo conferido.
//
// Quem entra: linha encerrada há mais de companies.features.archive_months (padrão 6). Com o banco a
// 85% ou mais, qualquer linha encerrada, da mais antiga para a mais nova, no máximo uma por semana:
// apagar não encolhe o arquivo do Postgres, só libera espaço dentro dele, e a medida segue alta.
//
// Formato: {empresa}/{linha}/{exportação}/ part-00001.json.gz… + conversations, labels, groups e
// manifest.json. Cada parte é relida do bucket e comparada antes de valer; o recibo dela é o arquivo
// vazio ok-{n}-{linhas}-{último id}-{sha256}, então uma rodada interrompida continua de onde parou.
// No fim, todas as partes são relidas (chk-…) e a contagem é comparada com a do banco: só então `verified`.
//
// Para apagar, por mensagem: estar numa parte com a soma do manifesto, continuar igual no banco, e a
// linha seguir encerrada. Qualquer diferença → a exportação vira `failed`, abre um alerta e para. Conversas,
// etiquetas e grupos são copiados, mas ficam no banco (pequenos; a conversa nova herda deles).
//
// NUNCA apagar a pasta de uma exportação, nem `failed`: se a exclusão já tinha começado, ela é a única
// cópia do que saiu.
// ANTES DE LIGAR A EXCLUSÃO: ensaio só com COLD_ARCHIVE=on no bucket real, e trocar "confere e apaga" por
// uma função SQL que trave a linha (hoje, se o número voltar entre as duas consultas, sai um lote de 100;
// ele está no arquivo, mas não no banco).
export const BUCKET = 'line-archive';
export const PART = 500;
const DELETE_BATCH = 100;
const DEFAULT_MONTHS = 6;
const RETRY_AFTER_MS = 24 * 3_600_000;   // depois de uma falha
const REOPENED = 'o número voltou a ser usado';
const PRESSURE_EVERY_MS = 7 * 24 * 3_600_000;

export const coldOn = () => process.env.COLD_ARCHIVE === 'on';
export const purgeOn = () => coldOn() && process.env.COLD_ARCHIVE_PURGE === 'on';

const sha = buf => createHash('sha256').update(buf).digest('hex');
const pad = n => String(n).padStart(5, '0');
// Erro do banco ou do bucket é passageiro: a exportação continua de onde parou na próxima rodada. Os
// outros (soma, contagem, mensagem diferente) invalidam a cópia.
// Arquivo que sumiu do bucket também: insistir não o traz de volta.
// (O Supabase costuma mandar HTTP 400 com statusCode "404": vale qualquer um dos dois. ENOTFOUND, de rede, não.)
const gone = e => [e?.status, e?.statusCode, e?.originalError?.status].some(s => Number(s) === 404) || /\b(object|resource) not found\b/i.test(e?.message || '');
const must = ({ data, error }, what) => {
  if (error && what.startsWith('ler ') && gone(error)) throw new Error(`${what}: não está no arquivo`);
  if (error) throw Object.assign(new Error(`${what}: ${error.message}`), { transient: true });
  return data;
};
// Igual em todas as colunas; coluna que só um lado tem conta como nula.
export function sameRow(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(k => JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null));
}

export function monthsOf(features) {
  const n = Number(features?.archive_months);
  return Number.isFinite(n) && n >= 1 ? n : DEFAULT_MONTHS;
}
export function isDue(line, months, now = Date.now()) {
  if (!line.ended_at) return false;
  const limit = new Date(now), day = limit.getUTCDate();
  limit.setUTCMonth(limit.getUTCMonth() - months);
  if (limit.getUTCDate() !== day) limit.setUTCDate(0);   // 31/08 menos 6 meses = 28/02, não 03/03
  return new Date(line.ended_at) < limit;
}

// ── bucket ───────────────────────────────────────────────────────────────────
async function put(store, path, buf, { upsert = false } = {}) {
  must(await store.upload(path, buf, { contentType: 'application/octet-stream', cacheControl: '0', upsert }), `gravar ${path.split('/').pop()}`);
}
async function get(store, path) {
  const blob = must(await store.download(path), `ler ${path.split('/').pop()}`);
  return Buffer.from(await blob.arrayBuffer());
}
async function names(store, dir) {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const page = must(await store.list(dir, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } }), 'listar o arquivo') || [];
    out.push(...page.map(f => f.name));
    if (page.length < 1000) return out;
  }
}
// Grava, relê e compara byte a byte. → sha256
async function putChecked(store, path, buf, opts) {
  await put(store, path, buf, opts);
  const back = await get(store, path);
  if (!back.equals(buf)) throw new Error(`o arquivo relido difere do gravado: ${path.split('/').pop()}`);
  return sha(buf);
}
const receipts = files => files.map(f => /^ok-(\d{5})-(\d+)-([0-9a-f-]{36})-([0-9a-f]{64})$/.exec(f)).filter(Boolean)
  .map(m => ({ n: Number(m[1]), count: Number(m[2]), last: m[3], sha256: m[4] })).sort((a, b) => a.n - b.n);

// ── copiar e conferir ────────────────────────────────────────────────────────
async function readAll(db, table, filter) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const page = must(await filter(db.from(table).select('*')).range(from, from + 999), table) || [];
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

async function countMessages(db, line) {
  const r = await db.from('whatsapp_messages').select('id', { count: 'exact', head: true }).eq('company_id', line.company_id).eq('line_id', line.id);
  must(r, 'whatsapp_messages');
  return r.count ?? 0;
}

async function exportStep(db, store, exp, line, deadline) {
  const files = await names(store, exp.path);
  let done = receipts(files);
  while (Date.now() < deadline) {
    const last = done.at(-1);
    let q = db.from('whatsapp_messages').select('*').eq('company_id', line.company_id).eq('line_id', line.id);
    if (last) q = q.gt('id', last.last);
    const rows = must(await q.order('id', { ascending: true }).limit(PART), 'whatsapp_messages') || [];
    if (!rows.length) return finishExport(db, store, exp, line, done, files, deadline);
    const n = (last?.n || 0) + 1;
    // Sem recibo, a parte de uma rodada interrompida não vale: grava por cima.
    const sha256 = await putChecked(store, `${exp.path}/part-${pad(n)}.json.gz`, gzipSync(JSON.stringify(rows)), { upsert: true });
    const r = { n, count: rows.length, last: rows.at(-1).id, sha256 };
    // Recibo já existe = outra rodada ao mesmo tempo: esta para (e a soma dirá qual parte vale).
    await put(store, `${exp.path}/ok-${pad(n)}-${r.count}-${r.last}-${sha256}`, Buffer.from('ok'));
    done = [...done, r];
  }
  return { status: 'exporting', parts: done.length };
}

// Em passos, cada um com o seu recibo: acabou o prazo, a próxima rodada segue do ponto em que parou.
async function finishExport(db, store, exp, line, parts, files, deadline) {
  const pending = { status: 'exporting', parts: parts.length };
  if (parts.some((p, i) => p.n !== i + 1)) throw new Error('faltam partes, ou há recibo repetido');
  for (const p of parts) {
    const mark = `chk-${pad(p.n)}-${p.sha256}`;
    if (files.includes(mark)) continue;
    if (Date.now() >= deadline) return pending;
    if (sha(await get(store, `${exp.path}/part-${pad(p.n)}.json.gz`)) !== p.sha256) throw new Error(`a soma da parte ${p.n} não confere`);
    await put(store, `${exp.path}/${mark}`, Buffer.from('ok'), { upsert: true });
  }
  const mine = q => q.eq('company_id', line.company_id).eq('line_id', line.id).order('id', { ascending: true });
  const read = {
    conversations: () => readAll(db, 'conversations', mine),
    groups: () => readAll(db, 'whatsapp_groups', mine),
    labels: async () => {
      const ids = must(await db.from('labels').select('id').eq('company_id', line.company_id), 'labels').map(l => l.id);
      const convs = new Set((await readAll(db, 'conversations', mine)).map(c => c.id));
      const rows = ids.length ? await readAll(db, 'conversation_labels', q => q.eq('company_id', line.company_id)
        .order('conversation_id', { ascending: true }).order('label_id', { ascending: true })) : [];
      return rows.filter(r => convs.has(r.conversation_id));
    },
  };
  const extra = {};
  for (const name of Object.keys(read)) {
    const seen = files.map(f => new RegExp(`^${name}-(\\d+)-([0-9a-f]{64})$`).exec(f)).find(Boolean);
    if (seen) { extra[name] = { count: Number(seen[1]), sha256: seen[2] }; continue; }
    if (Date.now() >= deadline) return pending;
    const rows = await read[name]();
    const sha256 = await putChecked(store, `${exp.path}/${name}.json.gz`, gzipSync(JSON.stringify(rows)), { upsert: true });
    await put(store, `${exp.path}/${name}-${rows.length}-${sha256}`, Buffer.from('ok'), { upsert: true });
    extra[name] = { count: rows.length, sha256 };
  }
  // Outra rodada ao mesmo tempo pode ter gravado por cima.
  for (const name of Object.keys(extra)) {
    if (Date.now() >= deadline) return pending;
    if (sha(await get(store, `${exp.path}/${name}.json.gz`)) !== extra[name].sha256) throw new Error(`a soma de ${name} não confere`);
  }
  const messages = parts.reduce((s, p) => s + p.count, 0);
  const inDb = await countMessages(db, line);
  if (inDb !== messages) throw new Error(`a contagem não confere: ${inDb} no banco, ${messages} no arquivo`);
  const manifest = Buffer.from(JSON.stringify({
    version: 1, company_id: line.company_id, line, export_id: exp.id, messages,
    parts: parts.map(({ n, count, sha256 }) => ({ file: `part-${pad(n)}.json.gz`, count, sha256 })), ...extra,
  }));
  const sha256 = await putChecked(store, `${exp.path}/manifest.json`, manifest, { upsert: true });
  must(await db.from('line_exports').update({
    status: 'verified', sha256, bytes: manifest.length, conversations_count: extra.conversations.count,
    messages_count: messages, verified_at: new Date().toISOString(),
  }).eq('id', exp.id).eq('status', 'exporting'), 'line_exports');
  return { status: 'verified', messages };
}

// ── apagar o que está no arquivo conferido ───────────────────────────────────
async function purgeStep(db, store, exp, line, deadline) {
  const raw = await get(store, `${exp.path}/manifest.json`);
  if (!exp.verified_at || !exp.sha256 || sha(raw) !== exp.sha256) throw new Error('o manifesto não confere');
  const manifest = JSON.parse(raw.toString('utf8'));
  if (manifest.line?.id !== line.id || manifest.company_id !== line.company_id || manifest.export_id !== exp.id) throw new Error('o manifesto é de outra linha');
  if (exp.status === 'verified') {
    const got = must(await db.from('line_exports').update({ status: 'purging' }).eq('id', exp.id).eq('status', 'verified').select('id'), 'line_exports');
    if (!got?.length) return { status: 'waiting' };   // outra rodada já pegou
    exp.status = 'purging';
  }
  const cleared = new Set((await names(store, exp.path)).filter(f => f.startsWith('del-')));
  let deleted = 0;
  for (const part of manifest.parts) {
    const mark = `del-${part.file}`;
    if (cleared.has(mark)) continue;
    if (Date.now() >= deadline) return { status: 'purging', deleted };
    const buf = await get(store, `${exp.path}/${part.file}`);
    if (sha(buf) !== part.sha256) throw new Error(`a soma de ${part.file} não confere`);
    const saved = JSON.parse(gunzipSync(buf).toString('utf8'));
    if (saved.length !== part.count) throw new Error(`a contagem de ${part.file} não confere`);
    for (let i = 0; i < saved.length; i += DELETE_BATCH) {
      if (Date.now() >= deadline) return { status: 'purging', deleted };
      const batch = saved.slice(i, i + DELETE_BATCH);
      // O número pode ter voltado (a linha reabre): relê antes de cada lote.
      const now = must(await db.from('whatsapp_lines').select('ended_at').eq('id', line.id).eq('company_id', line.company_id).maybeSingle(), 'whatsapp_lines');
      if (!now?.ended_at || now.ended_at !== line.ended_at) throw new Error(REOPENED);
      const mineNow = must(await db.from('line_exports').select('status').eq('id', exp.id).maybeSingle(), 'line_exports');
      if (mineNow?.status !== 'purging') return { status: mineNow?.status || 'waiting', deleted };   // outra rodada parou ou terminou
      const mine = q => q.eq('company_id', line.company_id).eq('line_id', line.id).in('id', batch.map(m => m.id));
      const current = must(await mine(db.from('whatsapp_messages').select('*')), 'whatsapp_messages') || [];
      if (!current.length) continue;   // já saíram numa rodada interrompida
      const byId = new Map(batch.map(m => [m.id, m]));
      if (current.some(m => !sameRow(m, byId.get(m.id)))) throw new Error('uma mensagem mudou depois da cópia');
      must(await mine(db.from('whatsapp_messages').delete()), 'apagar mensagens');
      deleted += current.length;
    }
    await put(store, `${exp.path}/${mark}`, Buffer.from('ok'), { upsert: true });
  }
  const at = new Date().toISOString();
  // Sobrou mensagem que chegou depois da cópia: a linha segue visível e entra numa cópia nova.
  const rest = must(await db.from('whatsapp_messages').select('id').eq('company_id', line.company_id).eq('line_id', line.id).limit(1), 'whatsapp_messages');
  if (!rest?.length) must(await db.from('whatsapp_lines').update({ cold_at: at }).eq('id', line.id).eq('ended_at', line.ended_at), 'whatsapp_lines');
  must(await db.from('line_exports').update({ status: 'purged', purged_at: at }).eq('id', exp.id).eq('status', 'purging'), 'line_exports');
  return { status: 'purged', deleted };
}

// Hora da falha: vem no começo do texto do erro (a tabela só guarda o início da exportação).
const failedAt = e => Date.parse(String(e.error || '').slice(0, 24)) || new Date(e.started_at).getTime();

async function fail(db, exp, line, reason) {
  let error = `${new Date().toISOString()} ${reason}`;
  if (exp.status === 'purging') {
    const left = await countMessages(db, line).catch(() => null);
    error += `. A exclusão já tinha começado${left === null ? '' : ` (${Math.max(0, exp.messages_count - left)} mensagens)`}: esta pasta é a única cópia do que saiu`;
  }
  // Só se ainda estava em andamento: uma rodada atrasada não desfaz o que outra terminou.
  const hit = must(await db.from('line_exports').update({ status: 'failed', error }).eq('id', exp.id)
    .in('status', ['exporting', 'verified', 'purging']).select('id'), 'line_exports');
  // Número que voltou não é defeito, e a linha ativa não teria cópia nova para fechar o alerta.
  if (!hit?.length || reason === REOPENED) return error;
  await openAlert(db, { companyId: line.company_id, kind: 'cold_archive_failed', subject: line.id, detail: error });
  return error;
}

// ── uma rodada: uma linha por vez, a encerrada há mais tempo primeiro ─────────
export async function runColdArchive(db, { now = Date.now(), deadline = Date.now() + 1_500 } = {}) {
  if (!coldOn()) return null;
  const store = db.storage.from(BUCKET);
  const lines = must(await db.from('whatsapp_lines').select('*').not('ended_at', 'is', null).is('cold_at', null)
    .order('ended_at', { ascending: true }).limit(200), 'whatsapp_lines') || [];
  if (!lines.length) return { status: 'idle' };
  const companies = must(await db.from('companies').select('id, features').in('id', [...new Set(lines.map(l => l.company_id))]), 'companies') || [];
  const features = new Map(companies.map(c => [c.id, c.features]));
  const exports = must(await db.from('line_exports').select('*').in('line_id', lines.map(l => l.id))
    .order('started_at', { ascending: false }), 'line_exports') || [];
  let pressure = false;
  try {
    if ((await supabaseDisk(db)).pct >= DISK_CRITICAL) {
      const recent = must(await db.from('line_exports').select('id').gte('purged_at', new Date(now - PRESSURE_EVERY_MS).toISOString()).limit(1), 'line_exports');
      pressure = !recent?.length;
    }
  } catch (e) { console.error('[cold]', e.message); }

  let stuck = null;   // erro passageiro numa linha não segura as outras
  for (const line of lines) {
    const last = exports.find(e => e.line_id === line.id);
    let exp = last && !['failed', 'purged'].includes(last.status) ? last : null;
    if (last?.status === 'failed' && now - failedAt(last) < RETRY_AFTER_MS) continue;
    if (exp?.status !== 'purging' && !pressure && !isDue(line, monthsOf(features.get(line.company_id)), now)) continue;
    if (exp && exp.status !== 'exporting' && !purgeOn()) continue;   // copiada e conferida: espera a segunda chave
    if (Date.now() >= deadline) return stuck || { status: 'waiting' };
    try {
      if (!exp) {
        exp = must(await db.from('line_exports').insert({ company_id: line.company_id, line_id: line.id }).select('*').single(), 'line_exports');
      }
      if (!exp.path) {
        exp.path = `${line.company_id}/${line.id}/${exp.id}`;
        must(await db.from('line_exports').update({ path: exp.path }).eq('id', exp.id), 'line_exports');
      }
      // O número voltou e saiu de novo depois desta cópia: ela não serve mais.
      if (new Date(line.ended_at) > new Date(exp.started_at)) throw new Error(REOPENED);
      const r = exp.status === 'exporting' ? await exportStep(db, store, exp, line, deadline) : await purgeStep(db, store, exp, line, deadline);
      if (r.status === 'verified') await resolveAlert(db, { companyId: line.company_id, kind: 'cold_archive_failed', subject: line.id });
      return r;
    } catch (e) {
      const error = String(e?.message || e).slice(0, 200);
      console.error('[cold] parou:', error);
      if (e?.transient || !exp?.id) { stuck = { status: exp?.status || 'waiting', error }; continue; }
      try { await fail(db, exp, line, error); } catch (x) { console.error('[cold] falha não registrada:', x?.message || x); }
      return { status: 'failed', error };
    }
  }
  return stuck || { status: 'idle' };
}
