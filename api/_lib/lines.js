import { twinJid } from './phone.js';

// Linha = um número de WhatsApp da empresa (docs/roadmap-api/DESENHO-LINHAS-E-RETENCAO.md).
// ended_at nulo = ativa; preenchido = ARQUIVADA (o número saiu). Conversas, mensagens e grupos têm
// line_id: tudo o que a tela, a /v1 e os eventos mostram é da linha ativa; o arquivado só aparece
// quando pedido (filtro "Número anterior" e ?archived=true).
//
// Empresa que nunca conectou não tem linha: line = null, e onLine(null) só acha registros sem linha
// (não há nenhum). Leitura com erro LANÇA: ninguém mistura números por não saber.

export const digits = jid => String(jid || '').replace(/[:@].*/, '').replace(/\D/g, '') || null;
export const lineIdOf = line => line?.id ?? null;
export const isArchivedLine = line => !!line?.ended_at;

export async function companyLines(db, companyId) {
  const { data, error } = await db.from('whatsapp_lines')
    .select('id, company_id, instance_name, phone, is_primary, started_at, ended_at, cold_at').eq('company_id', companyId);
  if (error) throw new Error(`whatsapp_lines: ${error.message}`);
  return data || [];
}
export const pickActive = lines => lines.find(l => !l.ended_at && l.is_primary) || null;
export async function activeLine(db, companyId) { return pickActive(await companyLines(db, companyId)); }

// Filtro de linha numa consulta. line: a linha, o id dela ou null.
export function onLine(query, line, col = 'line_id') {
  const id = typeof line === 'string' ? line : lineIdOf(line);
  return id ? query.eq(col, id) : query.is(col, null);
}

// O número que conectou (connect_whatsapp_line: mesmo número não muda nada; outro encerra a linha
// atual e abre, ou reabre, a dele). at = quando o número atual passou a valer.
export async function connectLine(db, { companyId, instanceName, phone, at = new Date() }) {
  const run = () => db.rpc('connect_whatsapp_line', {
    p_company: companyId, p_instance: instanceName, p_phone: digits(phone), p_at: new Date(at).toISOString(),
  });
  let { error } = await run();
  if (error) ({ error } = await run());   // a resposta pode ter se perdido; repetir não muda nada
  if (error) throw new Error(`connect_whatsapp_line: ${error.message}`);
}

// Quando o número antigo saiu, numa troca pela tela ainda sem o número novo. Vale como início do
// número novo: depois disso nada pode ser do antigo.
export async function pendingCut(db, companyId) {
  const { data, error } = await db.from('whatsapp_number_changes').select('status, disconnected_at')
    .eq('company_id', companyId).order('requested_at', { ascending: false }).limit(1);
  if (error) throw new Error(`whatsapp_number_changes: ${error.message}`);
  const r = data?.[0];
  return r?.status === 'disconnected' && r.disconnected_at ? r.disconnected_at : null;
}

// O telefone é o que saiu na última troca, e isto (ts, segundos) é de antes da saída? Vale enquanto ele
// não tem linha própria (antes da PARTE 2 de supabase_cf_b_lines.sql).
async function leftBefore(db, companyId, phone, ts) {
  const { data, error } = await db.from('whatsapp_number_changes').select('old_phone, disconnected_at')
    .eq('company_id', companyId).in('status', ['disconnected', 'connected']).order('requested_at', { ascending: false }).limit(1);
  if (error) throw new Error(`whatsapp_number_changes: ${error.message}`);
  const r = data?.[0];
  return !!r?.disconnected_at && digits(r.old_phone) === phone && ts <= new Date(r.disconnected_at).getTime() / 1000 + REOPEN_MARGIN_S;
}

const REOPEN_MARGIN_S = 60;
// Linha de uma mensagem do webhook. sender = número dono da sessão, que a Evolution põe no evento:
// - da linha ativa, ou não informado → a ativa;
// - de uma linha arquivada → ela (evento atrasado do número antigo)…
//   … a não ser que a mensagem seja de DEPOIS do fim dela: o número voltou e o aviso de conexão se
//   perdeu → reabre;
// - de número desconhecido (também sem aviso de conexão) → abre a linha dele, a não ser que seja o que
//   saiu na última troca, com mensagem de antes da saída (late: só guarda).
// opened: a linha foi aberta aqui; quem chama completa o registro da troca.
export async function lineForSender(db, { companyId, instanceName, sender, timestamp }) {
  const lines = await companyLines(db, companyId);
  const active = pickActive(lines);
  // Só telefone de verdade: um identificador @lid abriria uma linha que não existe.
  const phone = String(sender || '').endsWith('@s.whatsapp.net') ? digits(sender) : null;
  if (!phone || active?.phone === phone) return { line: active, lines };
  const own = lines.find(l => l.phone === phone);
  if (own && !own.ended_at) return { line: own, lines };
  const ts = Number(timestamp) || 0;
  if (own && ts <= new Date(own.ended_at).getTime() / 1000 + REOPEN_MARGIN_S) return { line: own, lines };
  if (!own && active && await leftBefore(db, companyId, phone, ts)) return { line: active, lines, late: true };
  await connectLine(db, { companyId, instanceName, phone, at: own ? ts * 1000 : (await pendingCut(db, companyId)) || new Date() });
  const now = await companyLines(db, companyId);
  const line = now.find(l => l.phone === phone && !l.ended_at);
  return { line: line || pickActive(now), lines: now, opened: line ? phone : undefined };
}

// ─── conversa nova: o que vem do número anterior ─────────────────────────────
// Se um atendente estava na conversa deste telefone no número anterior, a nova já começa em
// atendimento humano (senão a automação responderia por cima). As etiquetas de usuário vêm junto.
// → Map(jid → { state, state_by, from: [ids das conversas antigas] }). Erro lança.
export async function inheritFromArchived(db, companyId, lines, line, jids) {
  const out = new Map();
  const old = lines.filter(l => l.ended_at && l.id !== lineIdOf(line)).sort((a, b) => (a.ended_at < b.ended_at ? 1 : -1));
  if (!old.length || !line || isArchivedLine(line) || !jids.length) return out;
  const wanted = [...new Set(jids.flatMap(j => [j, twinJid(j)]).filter(Boolean))];
  const rows = [];
  for (let i = 0; i < wanted.length; i += 100) {
    const { data, error } = await db.from('conversations').select('id, remote_jid, line_id, state, state_by')
      .eq('company_id', companyId).in('line_id', old.map(l => l.id)).in('remote_jid', wanted.slice(i, i + 100));
    if (error) throw new Error(`conversations (número anterior): ${error.message}`);
    rows.push(...(data || []));
  }
  for (const jid of jids) {
    const mine = rows.filter(r => r.remote_jid === jid || r.remote_jid === twinJid(jid));
    const last = old.find(l => mine.some(r => r.line_id === l.id));   // o número mais recente em que ele falou
    if (!last) continue;
    const convs = mine.filter(r => r.line_id === last.id);
    const human = jid.endsWith('@g.us') ? null : convs.find(r => r.state === 'human');
    out.set(jid, { state: human ? 'human' : 'automation', state_by: human?.state_by ?? null, from: convs.map(r => r.id) });
  }
  return out;
}

// Etiquetas de usuário das conversas antigas para as novas. pairs: [{ id, from: [ids] }].
// Complemento: erro só no log.
export async function copyUserLabels(db, companyId, pairs) {
  try {
    const from = [...new Set(pairs.flatMap(p => p.from))];
    const rows = [];
    for (let i = 0; i < from.length; i += 100) {
      const { data, error } = await db.from('conversation_labels').select('conversation_id, label_id, source, label:labels(kind)')
        .eq('company_id', companyId).in('conversation_id', from.slice(i, i + 100));
      if (error) throw error;
      rows.push(...(data || []).filter(r => r.label?.kind === 'user'));
    }
    const add = new Map();
    for (const p of pairs) for (const r of rows) {
      if (p.from.includes(r.conversation_id)) add.set(`${p.id} ${r.label_id}`, { company_id: companyId, conversation_id: p.id, label_id: r.label_id, source: r.source });
    }
    if (!add.size) return;
    const { error } = await db.from('conversation_labels').upsert([...add.values()], { onConflict: 'conversation_id,label_id', ignoreDuplicates: true });
    if (error) throw error;
  } catch (e) { console.error('[lines] etiquetas do número anterior não copiadas:', e?.message || e); }
}

// ─── contato pelo telefone ───────────────────────────────────────────────────
// Últimos 8 dígitos (resolve o 9º dígito). Só telefone de verdade: grupo e @lid não são.
export function phoneKey(value) {
  const s = String(value || '');
  if (s.includes('@') && !s.endsWith('@s.whatsapp.net')) return null;
  const d = s.replace(/@.*/, '').replace(/\D/g, '');
  return d.length >= 8 ? d.slice(-8) : null;
}
export async function contactsByPhone(db, companyId) {
  const map = new Map();
  for (let from = 0; from < 50_000; from += 1000) {
    const { data, error } = await db.from('crm_contacts').select('id, phone')
      .eq('company_id', companyId).not('phone', 'is', null).order('id').range(from, from + 999);
    if (error) throw new Error(`crm_contacts: ${error.message}`);
    for (const c of data || []) { const k = phoneKey(c.phone); if (k && !map.has(k)) map.set(k, c.id); }
    if (!data || data.length < 1000) break;
  }
  return map;
}

// Garante a conversa de cada telefone importado (importar grava a mensagem direto, sem passar pelo
// webhook) → Map(jid → id). Sem evento por conversa. Erro lança.
export async function ensureConversations(db, companyId, lines, line, jids) {
  const ids = new Map();
  const list = [...new Set(jids)];
  const read = async some => {
    for (let i = 0; i < some.length; i += 100) {
      const { data, error } = await onLine(db.from('conversations').select('id, remote_jid').eq('company_id', companyId), line)
        .in('remote_jid', some.slice(i, i + 100));
      if (error) throw new Error(`conversations: ${error.message}`);
      for (const c of data || []) ids.set(c.remote_jid, c.id);
    }
  };
  await read(list);
  const missing = list.filter(j => !ids.has(j));
  if (!missing.length) return ids;
  const [prev, contacts] = [await inheritFromArchived(db, companyId, lines, line, missing), await contactsByPhone(db, companyId)];
  const now = new Date().toISOString();
  const rows = missing.map(jid => ({
    company_id: companyId, line_id: lineIdOf(line), remote_jid: jid, contact_id: contacts.get(phoneKey(jid)) ?? null,
    state: prev.get(jid)?.state || 'automation', state_by: prev.get(jid)?.state_by ?? null, state_since: now,
  }));
  const { data: created, error } = await db.from('conversations')
    .upsert(rows, { onConflict: 'company_id,line_id,remote_jid', ignoreDuplicates: true }).select('id, remote_jid');
  if (error) throw new Error(`conversations (criação): ${error.message}`);
  await copyUserLabels(db, companyId, (created || []).filter(c => prev.has(c.remote_jid)).map(c => ({ id: c.id, from: prev.get(c.remote_jid).from })));
  await read(missing);
  return ids;
}

// ─── tela ────────────────────────────────────────────────────────────────────
// Linhas para a tela: a atual e, só para o admin, as arquivadas (mais recente primeiro; do número, só
// o final). As já exportadas para o arquivo frio (cold_at) não têm o que mostrar.
export function linesForScreen(lines, isAdmin) {
  const active = pickActive(lines);
  const brief = l => ({ id: l.id, phone_end: l.phone ? l.phone.slice(-4) : null, started_at: l.started_at, ended_at: l.ended_at });
  return {
    current: active ? brief(active) : null,
    archived: isAdmin ? lines.filter(l => l.ended_at && !l.cold_at).sort((a, b) => (a.ended_at < b.ended_at ? 1 : -1)).map(brief) : [],
  };
}

const LIST_COLS = 'id, remote_jid, contact_id, last_message_at';
const LAST_COLS = 'id, remote_jid, from_me, content, contact_name, timestamp';
// Lista do Chats de uma linha: conversas com contato no CRM e grupos, cada uma com a última mensagem.
// Conversa sem contato vinculado: procura pelo telefone e já vincula.
export async function chatList(db, companyId, line, { limit = 500 } = {}) {
  const convs = () => onLine(db.from('conversations').select(LIST_COLS).eq('company_id', companyId), line)
    .not('last_message_at', 'is', null).order('last_message_at', { ascending: false, nullsFirst: false }).order('id', { ascending: false });
  const [linked, loose, groupConvs, groups] = await Promise.all([
    convs().not('contact_id', 'is', null).limit(limit),
    convs().is('contact_id', null).not('remote_jid', 'like', '%@g.us').limit(1000),
    convs().like('remote_jid', '%@g.us').limit(limit),
    onLine(db.from('whatsapp_groups').select('*').eq('company_id', companyId), line).order('updated_at', { ascending: false }).limit(1000),
  ]);
  for (const r of [linked, loose, groupConvs, groups]) if (r.error) throw new Error(`lista do Chats: ${r.error.message}`);

  const found = [];
  if (loose.data?.length) {
    const contacts = await contactsByPhone(db, companyId);
    for (const c of loose.data) { const id = contacts.get(phoneKey(c.remote_jid)); if (id) found.push({ ...c, contact_id: id }); }
    // Vincular é complemento (a lista já sai certa sem isso): poucas por vez, erro só no log.
    const r = await Promise.all(found.slice(0, 20).map(c => db.from('conversations').update({ contact_id: c.contact_id }).eq('id', c.id).is('contact_id', null)));
    const bad = r.find(x => x.error); if (bad) console.error('[lines] contato não vinculado:', bad.error.message);
  }
  const known = new Set((groups.data || []).map(g => g.jid));
  const items = [...(linked.data || []), ...found, ...(groupConvs.data || []).filter(c => known.has(c.remote_jid))];
  const last = await lastMessages(db, companyId, line, items);
  return {
    conversations: items.map(c => ({ ...c, last: last.get(c.remote_jid) || null })),
    groups: groups.data || [],
    empty: ![linked, loose, groupConvs].some(r => r.data?.length),   // nada importado ainda
  };
}

// Última mensagem de cada conversa. last_message_at é exatamente a hora dela, então basta pedir as
// mensagens daquelas horas (índice linha + hora), sem baixar o resto da conversa.
async function lastMessages(db, companyId, line, convs) {
  const secs = c => Math.round(new Date(c.last_message_at).getTime() / 1000);
  const out = new Map();
  const chunks = [];
  for (let i = 0; i < convs.length; i += 80) chunks.push(convs.slice(i, i + 80));
  await Promise.all(chunks.map(async part => {
    const { data, error } = await onLine(db.from('whatsapp_messages').select(LAST_COLS).eq('company_id', companyId), line)
      .in('timestamp', [...new Set(part.map(secs))]).in('remote_jid', [...new Set(part.map(c => c.remote_jid))])
      .order('id', { ascending: false });
    if (error) throw new Error(`última mensagem: ${error.message}`);
    const when = new Map(part.map(c => [c.remote_jid, secs(c)]));
    for (const m of data || []) if (Number(m.timestamp) === when.get(m.remote_jid) && !out.has(m.remote_jid)) out.set(m.remote_jid, m);
  }));
  return out;
}
