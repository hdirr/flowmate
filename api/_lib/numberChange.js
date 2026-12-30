// Troca do número de WhatsApp da empresa pela tela (só admin).
//
// changeNumber faz SÓ o logout da instância na Evolution. O QR vem depois, pelo mesmo /connect de
// sempre (a tela chama em seguida): se o QR falhar, a linha está desconectada e basta gerar outro.
// O logout tira as credenciais da sessão; mensagens, chats e webhook da instância ficam (v2.3.7),
// e nada é apagado do Supabase.
//
// A troca é registrada em whatsapp_number_changes ANTES do logout. Sem conseguir registrar (tabela
// ainda não criada, banco fora), não desconecta.
import { activeLine, digits } from './lines.js';

const STATE_TIMEOUT_MS = 4_000;
const LOGOUT_TIMEOUT_MS = 10_000;
const CLOSE_WAIT_MS = 4_000;     // espera o estado sair de open depois do logout
const CLOSE_GRACE_MS = 1_000;    // a Evolution limpa a sessão antiga logo depois do close

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 'open' | 'connecting' | 'close' | 'missing' (instância não existe) | null (não deu para saber)
async function connectionState(evo, instanceName) {
  try {
    const r = await evo(`/instance/connectionState/${instanceName}`, { timeoutMs: STATE_TIMEOUT_MS });
    if (r.status === 404) return 'missing';
    return (r.ok && (r.json?.instance?.state || r.json?.state)) || null;
  } catch { return null; }
}

// Número conectado agora: a Evolution é a fonte (o phone do banco é zerado a cada "connecting").
export async function currentPhone(db, evo, companyId, instanceName) {
  try {
    const r = await evo(`/instance/fetchInstances?instanceName=${encodeURIComponent(instanceName)}`, { timeoutMs: STATE_TIMEOUT_MS });
    const list = Array.isArray(r.json) ? r.json : [];
    const phone = digits(list.find(i => i?.name === instanceName)?.ownerJid);
    if (phone) return phone;
  } catch { /* cai no banco */ }
  const { data } = await db.from('whatsapp_instances').select('phone').eq('company_id', companyId).maybeSingle();
  return digits(data?.phone);
}

// Última troca concluída (para a tela). available: false = tabela ausente → sem botão.
export async function numberChangeInfo(db, companyId) {
  const { data, error } = await db.from('whatsapp_number_changes')
    .select('old_phone, new_phone, status, disconnected_at, connected_at')
    .eq('company_id', companyId).in('status', ['disconnected', 'connected'])
    .order('requested_at', { ascending: false }).limit(1);
  if (error) return { available: false, last: null };
  return { available: true, last: data?.[0] || null };
}

// Desde quando (segundos) o número ATUAL é o dono da instância; null = a empresa nunca trocou.
// A Evolution guarda na mesma instância as mensagens do número anterior: importar e reconciliar só
// podem trazer o que veio depois do corte (a saída do número antigo). Vale o mais recente entre o
// início da linha ativa e a última troca registrada (antes da PARTE 2 de supabase_cf_b_lines.sql a
// linha ainda não tem início). Leitura com erro lança: quem chama não importa nem apaga sem saber.
export async function currentNumberSince(db, companyId, line) {
  if (line === undefined) line = await activeLine(db, companyId);
  const { data, error } = await db.from('whatsapp_number_changes')
    .select('old_phone, new_phone, disconnected_at, connected_at')
    .eq('company_id', companyId).in('status', ['disconnected', 'connected'])
    .order('requested_at', { ascending: false });
  if (error) throw new Error(`whatsapp_number_changes: ${error.message}`);
  // Religar o mesmo número não é troca.
  const last = (data || []).find(r => !(r.old_phone && r.old_phone === r.new_phone));
  const at = Math.max(last ? new Date(last.disconnected_at || last.connected_at).getTime() : 0,
    line?.started_at ? new Date(line.started_at).getTime() : 0);
  return at ? Math.floor(at / 1000) : null;
}

// → { status, body } para a rota. wait injetável (teste).
export async function changeNumber(db, evo, { companyId, instanceName, userId, wait = sleep }) {
  const before = await connectionState(evo, instanceName);
  if (!before) {
    return { status: 502, body: { error: 'evolution_unavailable', message: 'O servidor do WhatsApp não respondeu. Nada foi alterado; tente de novo em instantes.' } };
  }
  // connecting também precisa de logout: a sessão oscilando ainda tem as credenciais do número antigo.
  if (before === 'close' || before === 'missing') {
    // Já desconectada: nada a desligar. Fecha o registro de uma troca interrompida no meio.
    await db.from('whatsapp_number_changes').update({ status: 'disconnected', disconnected_at: new Date().toISOString() })
      .eq('company_id', companyId).eq('status', 'started');
    return { status: 200, body: { disconnected: true, already: true } };
  }

  const { data: row, error: insErr } = await db.from('whatsapp_number_changes').insert({
    company_id: companyId, instance_name: instanceName, requested_by: userId || null, status: 'started',
    old_phone: await currentPhone(db, evo, companyId, instanceName),
  }).select('id').single();
  if (insErr || !row) {
    console.error('[number-change] registro falhou; nada desconectado:', insErr?.message || 'sem linha');
    return { status: 503, body: { error: 'history_unavailable', message: 'Não foi possível registrar a troca, então nada foi desconectado. Tente de novo.' } };
  }
  const mark = async patch => {
    const { error } = await db.from('whatsapp_number_changes').update(patch).eq('id', row.id).eq('company_id', companyId);
    if (error) console.error('[number-change] atualização do registro falhou:', error.message);
  };

  let out;
  try { out = await evo(`/instance/logout/${instanceName}`, { method: 'DELETE', timeoutMs: LOGOUT_TIMEOUT_MS }); }
  catch (e) { out = { ok: false, status: 0, text: String(e?.message || e) }; }

  // A resposta não basta: vale o estado real (o logout pode ter ido apesar do tempo esgotado).
  let after = null;
  const closeBy = Date.now() + CLOSE_WAIT_MS;   // pelo relógio: a própria consulta pode demorar
  for (let i = 0; i <= CLOSE_WAIT_MS / 1_000 && Date.now() < closeBy; i++) {
    after = await connectionState(evo, instanceName);
    if (after === 'close' || after === 'missing') break;
    await wait(1_000);
  }
  const done = after === 'close' || after === 'missing' || (out.ok && after !== 'open');
  if (!done) {
    await mark({ status: 'failed', error: `logout ${out.status}; estado ${after || 'desconhecido'}` });
    console.error(`[number-change] logout não confirmado (http ${out.status}, estado ${after || 'desconhecido'})`);
    return after === 'open'
      ? { status: 502, body: { error: 'logout_failed', message: 'Não foi possível desconectar o número atual. Ele continua conectado; tente de novo.' } }
      : { status: 502, body: { error: 'logout_unconfirmed', message: 'Não deu para confirmar se o número foi desconectado. Aguarde um minuto e clique em atualizar para ver a situação.' } };
  }

  await mark({ status: 'disconnected', disconnected_at: new Date().toISOString() });
  const { error: upErr } = await db.from('whatsapp_instances').update({ status: 'disconnected', phone: null }).eq('company_id', companyId);
  if (upErr) console.error('[number-change] status da linha não gravado:', upErr.message);
  await wait(CLOSE_GRACE_MS);
  return { status: 200, body: { disconnected: true } };
}

// O número novo conectou (connection.update open): completa o registro pendente. Nunca derruba o
// webhook: sem a tabela ou com erro, só não registra.
export async function recordNumberConnected(db, { companyId, phone }) {
  const table = () => db.from('whatsapp_number_changes');
  const now = new Date().toISOString();
  const newPhone = digits(phone);
  const done = { status: 'connected', new_phone: newPhone, connected_at: now };
  try {
    const { data, error } = await table().update(done).eq('company_id', companyId).eq('status', 'disconnected').select('id');
    if (error) {
      // Tabela ainda não criada é o normal antes do SQL; o resto precisa aparecer no log.
      if (error.code !== 'PGRST205' && error.code !== '42P01') console.error('[number-change] número novo não registrado:', error.message);
      return;
    }
    if (data?.length) return;
    // Troca que ficou no meio (a função caiu, ou o logout não pôde ser confirmado): só conta se
    // entrou um número DIFERENTE. Reconexão do mesmo número não é troca.
    const { data: last, error: lErr } = await table().select('id, status, old_phone, disconnected_at')
      .eq('company_id', companyId).order('requested_at', { ascending: false }).limit(1);
    if (lErr) { console.error('[number-change] última troca não lida:', lErr.message); return; }
    const r = last?.[0];
    if (!r || r.status === 'connected' || !r.old_phone || r.old_phone === newPhone) return;
    const { error: uErr } = await table().update({ ...done, disconnected_at: r.disconnected_at || now }).eq('id', r.id).eq('company_id', companyId);
    if (uErr) console.error('[number-change] número novo não registrado:', uErr.message);
  } catch (e) { console.error('[number-change] número novo não registrado:', e?.message || e); }
}
