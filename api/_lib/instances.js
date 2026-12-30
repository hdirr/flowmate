// Estado da conexão guardado em whatsapp_instances (uma linha por empresa; a Evolution é a fonte).
// Exige a chave única em company_id (supabase_whatsapp_instances_unique.sql): sem ela o Postgres
// recusa todo upsert (42P10). Por isso o erro sempre vai para o log e volta para quem chamou.
// Desconectada que continua desconectada não é regravada: updated_at diz desde quando, e o alerta de
// linha caída conta a partir dele (uma linha oscilando manda "connecting"/"close" o tempo todo).
export async function saveInstance(db, row) {
  if (row.status === 'disconnected') {
    const { data: cur } = await db.from('whatsapp_instances').select('status, phone').eq('company_id', row.company_id).maybeSingle();
    if (cur?.status === 'disconnected' && (!('phone' in row) || (cur.phone || null) === (row.phone || null))) return { error: null };
  }
  const { error } = await db.from('whatsapp_instances').upsert(row, { onConflict: 'company_id' });
  if (error) console.error(`[instances] estado da linha não gravado (${error.code || '-'}): ${error.message}`);
  return { error };
}

// Resposta do connectionState → 'connected' | 'disconnected' | null (não deu para saber).
export function statusFromEvolution(httpStatus, json) {
  if (httpStatus === 404) return 'disconnected';           // instância não existe
  if (!(httpStatus >= 200 && httpStatus < 300)) return null;
  const state = json?.instance?.state || json?.state;
  return state ? (state === 'open' ? 'connected' : 'disconnected') : null;
}
