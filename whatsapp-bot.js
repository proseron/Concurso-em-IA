// Motor de WhatsApp (Baileys) + Fila de Validação de Tópicos por Questões
const QRCode = require('qrcode');
const pino = require('pino');

const clients = new Map(); // userId -> { sock, status, qrDataUrl, phone, lastError, manualClose, sentIds }

let baileysPromise = null;
function getBaileys() {
  if (!baileysPromise) baileysPromise = import('@whiskeysockets/baileys');
  return baileysPromise;
}

async function useDbAuthState(db, userId) {
  const { proto, BufferJSON, initAuthCreds } = await getBaileys();

  const readRow = async (keyType, keyId) => {
    const r = await db.execute({
      sql: 'SELECT data FROM wa_auth WHERE user_id=? AND key_type=? AND key_id=?',
      args: [userId, keyType, keyId]
    });
    if (!r.rows[0]) return null;
    return JSON.parse(r.rows[0].data, BufferJSON.reviver);
  };

  const writeRow = async (keyType, keyId, value) => {
    await db.execute({
      sql: 'INSERT INTO wa_auth(user_id, key_type, key_id, data) VALUES(?, ?, ?, ?) ON CONFLICT(user_id, key_type, key_id) DO UPDATE SET data=excluded.data',
      args: [userId, keyType, keyId, JSON.stringify(value, BufferJSON.replacer)]
    });
  };

  const creds = (await readRow('creds', 'creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!ids || !ids.length) return data;
          for (let i = 0; i < ids.length; i += 200) {
            const chunk = ids.slice(i, i + 200);
            const placeholders = chunk.map(() => '?').join(',');
            const r = await db.execute({
              sql: `SELECT key_id, data FROM wa_auth WHERE user_id=? AND key_type=? AND key_id IN (${placeholders})`,
              args: [userId, type, ...chunk]
            });
            for (const row of r.rows) {
              let value = JSON.parse(row.data, BufferJSON.reviver);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              if (value !== null && value !== undefined) {
                data[row.key_id] = value;
              }
            }
          }
          return data;
        },
        set: async (data) => {
          const writes = [];
          const deletions = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              if (value) {
                writes.push({
                  sql: 'INSERT INTO wa_auth(user_id, key_type, key_id, data) VALUES(?, ?, ?, ?) ON CONFLICT(user_id, key_type, key_id) DO UPDATE SET data=excluded.data',
                  args: [userId, category, id, JSON.stringify(value, BufferJSON.replacer)]
                });
              } else {
                deletions.push({
                  sql: 'DELETE FROM wa_auth WHERE user_id=? AND key_type=? AND key_id=?',
                  args: [userId, category, id]
                });
              }
            }
          }
          const stmts = [...writes, ...deletions];
          for (let i = 0; i < stmts.length; i += 200) {
            await db.batch(stmts.slice(i, i + 200), 'write');
          }
        },
        clear: async () => {
          await db.execute({
            sql: "DELETE FROM wa_auth WHERE user_id=? AND key_type!='creds'",
            args: [userId]
          });
        },
        list: async function* (type) {
          const r = await db.execute({
            sql: 'SELECT key_id, data FROM wa_auth WHERE user_id=? AND key_type=?',
            args: [userId, type]
          });
          for (const row of r.rows) {
            let value = JSON.parse(row.data, BufferJSON.reviver);
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            if (value !== null && value !== undefined) {
              yield [row.key_id, value];
            }
          }
        },
        listIds: async function* (type) {
          const r = await db.execute({
            sql: 'SELECT key_id FROM wa_auth WHERE user_id=? AND key_type=?',
            args: [userId, type]
          });
          for (const row of r.rows) {
            yield row.key_id;
          }
        }
      }
    },
    saveCreds: async () => {
      await writeRow('creds', 'creds', creds);
    }
  };
}

async function clearUserAuth(db, userId) {
  await db.execute({ sql: 'DELETE FROM wa_auth WHERE user_id=?', args: [userId] });
}

function getClientState(userId) {
  if (!clients.has(userId)) {
    clients.set(userId, {
      sock: null,
      status: 'disconnected', // disconnected | connecting | qr | connected
      qrDataUrl: '',
      phone: '',
      lastError: '',
      manualClose: false,
      sentIds: new Set(),
    });
  }
  return clients.get(userId);
}

function cleanPhoneToJid(phone, fallbackJid) {
  const digits = String(phone || '').replace(/\D+/g, '');
  if (!digits) return fallbackJid || '';
  const full = digits.length <= 11 && !digits.startsWith('55') ? '55' + digits : digits;
  return `${full}@s.whatsapp.net`;
}

function normalizeUserJid(jid) {
  if (!jid) return '';
  return String(jid).replace(/:\d+@/, '@');
}

async function getKv(db, userId, key, defVal = null) {
  const r = await db.execute({ sql: 'SELECT v FROM kv WHERE user_id=? AND k=?', args: [userId, key] });
  if (!r.rows[0]) return defVal;
  try { return JSON.parse(r.rows[0].v); } catch { return defVal; }
}

async function setKv(db, userId, key, val) {
  await db.execute({
    sql: 'INSERT INTO kv(user_id, k, v) VALUES(?, ?, ?) ON CONFLICT(user_id, k) DO UPDATE SET v=excluded.v',
    args: [userId, key, JSON.stringify(val ?? null)]
  });
}

async function callGeminiJson(cfg, prompt) {
  if (!cfg || !cfg.key) throw new Error('Chave da API Gemini não configurada em Configurações.');
  const fallbacks = [cfg.model, 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash']
    .filter((m, i, a) => m && a.indexOf(m) === i);
  const body = JSON.stringify({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: 'application/json' }
  });
  let lastErr = 'Erro na API Gemini';
  for (const model of fallbacks) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${cfg.key}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok) {
        const raw = d.candidates?.[0]?.content?.parts?.map(p => p.text).join('') || '';
        const clean = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').replace(/,\s*([}\]])/g, '$1').trim();
        try { return JSON.parse(clean); } catch (e) {
          lastErr = 'JSON inválido da IA: ' + e.message;
          if (attempt === 0) { await new Promise(ok => setTimeout(ok, 1500)); continue; }
          break;
        }
      }
      lastErr = d.error?.message || `Erro ${r.status} na API Gemini`;
      const transient = r.status === 503 || r.status === 429 || r.status === 500 || /high demand|overloaded|unavailable/i.test(lastErr);
      const notFound = r.status === 404 || /not found/i.test(lastErr);
      if (notFound) break;
      if (transient) {
        if (attempt === 0) { await new Promise(ok => setTimeout(ok, 2000)); continue; }
        break;
      }
      throw new Error(lastErr);
    }
  }
  throw new Error(lastErr);
}

async function ensurePoolForTopic(db, userId, materia, topico, banca, cargo) {
  const existing = await db.execute({
    sql: 'SELECT COUNT(*) AS n FROM wa_pool WHERE user_id=? AND materia=? AND topico=? AND usada=0',
    args: [userId, materia, topico]
  });
  if (Number(existing.rows[0]?.n || 0) > 0) return;

  const cfg = await getKv(db, userId, 'cfg', {});
  const isCebraspe = /cebraspe|cespe/i.test(banca || '');
  const tipoPrompt = isCebraspe
    ? 'Use estilo Certo/Errado (2 alternativas: ["Certo", "Errado"]) OU múltipla escolha (4 alternativas) conforme o padrão da banca.'
    : 'Use 4 alternativas (A, B, C, D) no padrão real da banca.';

  const prompt = `Você é examinador de concursos públicos (${banca || 'Banca oficial'}, cargo ${cargo || 'Concurso Público'}).
Crie 5 questões INÉDITAS ou fiéis ao estilo real de provas anteriores EXCLUSIVAMENTE sobre o tópico:
- Disciplina: ${materia}
- Tópico: ${topico}

${tipoPrompt}
As questões devem cobrar jurisprudência atual (STF/STJ), letra de lei e pegadinhas reais da banca, em nível de prova real (não faça questões óbvias).
Responda ESTRITAMENTE em JSON (array de 5 objetos):
[
  {
    "enunciado": "Texto completo da questão...",
    "alternativas": ["Alternativa A", "Alternativa B", "Alternativa C", "Alternativa D"],
    "correta": 0,
    "explicacao": "Explicação objetiva do gabarito com fundamento legal/jurisprudencial."
  }
]`;

  const qs = await callGeminiJson(cfg, prompt);
  if (!Array.isArray(qs) || !qs.length) throw new Error('IA não retornou questões válidas.');
  for (const q of qs) {
    if (!q.enunciado || !Array.isArray(q.alternativas) || q.alternativas.length < 2) continue;
    await db.execute({
      sql: `INSERT INTO wa_pool(user_id, materia, topico, banca, enunciado, alternativas, correta, explicacao, usada)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      args: [
        userId, materia, topico, banca || 'Geral',
        String(q.enunciado).trim(),
        JSON.stringify(q.alternativas.map(x => String(x))),
        Number(q.correta) || 0,
        String(q.explicacao || '').trim()
      ]
    });
  }
}

function formatQuestionMsg(q, masteryRow, metaPct) {
  const alts = Array.isArray(q.alternativas) ? q.alternativas : JSON.parse(q.alternativas || '[]');
  const letters = ['A', 'B', 'C', 'D', 'E'];
  const isCE = alts.length === 2 && /certo/i.test(alts[0]) && /errado/i.test(alts[1]);
  const numAtual = (Number(masteryRow?.respondidas) || 0) + 1;
  const metaQ = Number(masteryRow?.meta_questoes) || 20;
  const header = `🎯 *Estuda AI · Validação de Tópico*\n📚 *${q.materia}* → ${q.topico}\n📊 Questão *${numAtual}/${metaQ}* (Meta: ${metaPct}%)\n━━━━━━━━━━━━━━━━━━━━\n\n`;
  const body = `${q.enunciado}\n\n` + alts.map((a, i) => isCE ? `*${i === 0 ? 'C' : 'E'})* ${a}` : `*${letters[i]})* ${a}`).join('\n');
  const footer = isCE
    ? `\n\n✍️ Responda *C* (Certo) ou *E* (Errado).`
    : `\n\n✍️ Responda com a letra (${letters.slice(0, alts.length).join(', ')}).`;
  return header + body + footer;
}

function parseAnswer(text, alts) {
  const t = String(text || '').trim().toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (!t) return null;
  const isCE = alts.length === 2 && /certo/i.test(alts[0]) && /errado/i.test(alts[1]);
  if (isCE) {
    if (/^(C|CERTO|V|VERDADEIRO|1|A)$/.test(t)) return 0;
    if (/^(E|ERRADO|F|FALSO|2|B)$/.test(t)) return 1;
    return null;
  }
  const m = t.match(/^([A-E])[\)\.\s]*$/);
  if (m) {
    const idx = m[1].charCodeAt(0) - 65;
    return idx < alts.length ? idx : null;
  }
  const n = t.match(/^([1-5])$/);
  if (n) {
    const idx = Number(n[1]) - 1;
    return idx < alts.length ? idx : null;
  }
  return null;
}

function createWhatsAppManager(db) {
  async function sendText(userId, jid, text) {
    const st = getClientState(userId);
    if (!st.sock || st.status !== 'connected') throw new Error('WhatsApp não está conectado.');
    const sent = await st.sock.sendMessage(jid, { text });
    if (sent?.key?.id) {
      st.sentIds.add(sent.key.id);
      if (st.sentIds.size > 200) {
        const first = st.sentIds.values().next().value;
        st.sentIds.delete(first);
      }
    }
    return sent;
  }

  async function sendNextQuestion(userId, specificTopic = null) {
    const st = getClientState(userId);
    if (st.status !== 'connected' || !st.sock) throw new Error('Conecte o WhatsApp primeiro.');
    const waCfg = await getKv(db, userId, 'wa', {});
    const prof = await getKv(db, userId, 'prof', null);
    const metaPct = Number(waCfg?.metaPct) || 90;
    const intervalMin = Math.max(5, Number(waCfg?.intervalMin) || 30);
    const myJid = normalizeUserJid(st.sock.user?.id);
    const targetJid = cleanPhoneToJid(waCfg?.phone, myJid);
    if (!targetJid) throw new Error('Número do WhatsApp não identificado.');

    let row = null;
    if (specificTopic && specificTopic.materia && specificTopic.topico) {
      const r = await db.execute({
        sql: 'SELECT * FROM topic_mastery WHERE user_id=? AND materia=? AND topico=?',
        args: [userId, specificTopic.materia, specificTopic.topico]
      });
      row = r.rows[0] || null;
    } else {
      const now = Date.now();
      // Prioriza tópicos ativos que ainda não foram dominados (ou dominados cujo prazo de revisão chegou)
      const r = await db.execute({
        sql: `SELECT * FROM topic_mastery
              WHERE user_id=? AND ativo=1 AND (status!='dominado' OR prox_envio<=?)
              ORDER BY prox_envio ASC, respondidas ASC LIMIT 1`,
        args: [userId, now]
      });
      row = r.rows[0] || null;
    }
    if (!row) throw new Error('Nenhum tópico na fila de validação. Marque um tópico como estudado no Plano de Estudos primeiro!');

    const banca = prof?.analise?.banca || 'Geral';
    const cargo = prof?.analise?.cargo || 'Concurso Público';
    await ensurePoolForTopic(db, userId, row.materia, row.topico, banca, cargo);

    const qRes = await db.execute({
      sql: 'SELECT * FROM wa_pool WHERE user_id=? AND materia=? AND topico=? AND usada=0 ORDER BY id ASC LIMIT 1',
      args: [userId, row.materia, row.topico]
    });
    const q = qRes.rows[0];
    if (!q) throw new Error('Não foi possível obter questão para este tópico.');

    await db.execute({ sql: 'UPDATE wa_pool SET usada=1 WHERE id=?', args: [q.id] });
    const now = Date.now();
    await db.execute({
      sql: `INSERT INTO wa_pending(user_id, materia, topico, banca, enunciado, alternativas, correta, explicacao, enviado_em)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET
              materia=excluded.materia, topico=excluded.topico, banca=excluded.banca,
              enunciado=excluded.enunciado, alternativas=excluded.alternativas,
              correta=excluded.correta, explicacao=excluded.explicacao, enviado_em=excluded.enviado_em`,
      args: [userId, row.materia, row.topico, q.banca, q.enunciado, q.alternativas, q.correta, q.explicacao || '', now]
    });
    await db.execute({
      sql: 'UPDATE topic_mastery SET prox_envio=?, atualizado_em=CURRENT_TIMESTAMP WHERE id=?',
      args: [now + intervalMin * 60000, row.id]
    });

    const msgText = formatQuestionMsg(q, row, metaPct);
    await sendText(userId, targetJid, msgText);
    return { ok: true, materia: row.materia, topico: row.topico };
  }

  async function handleIncoming(userId, jid, text) {
    const clean = String(text || '').trim();
    const cmd = clean.toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

    if (cmd === 'PAUSAR') {
      const wa = (await getKv(db, userId, 'wa', {})) || {};
      wa.enabled = false;
      await setKv(db, userId, 'wa', wa);
      await sendText(userId, jid, '⏸️ Envios automáticos *pausados*. Responda *RETOMAR* quando quiser voltar.');
      return;
    }
    if (cmd === 'RETOMAR') {
      const wa = (await getKv(db, userId, 'wa', {})) || {};
      wa.enabled = true;
      await setKv(db, userId, 'wa', wa);
      await sendText(userId, jid, '▶️ Envios automáticos *retomados*! Responda *MAIS* se quiser uma questão agora.');
      return;
    }
    if (cmd === 'STATUS') {
      const r = await db.execute({
        sql: 'SELECT materia, topico, respondidas, acertos, meta_questoes, status FROM topic_mastery WHERE user_id=? ORDER BY atualizado_em DESC LIMIT 12',
        args: [userId]
      });
      if (!r.rows.length) {
        await sendText(userId, jid, '📊 Nenhum tópico na fila de validação ainda. Marque tópicos estudados no Estuda AI!');
        return;
      }
      const lines = r.rows.map(x => {
        const resp = Number(x.respondidas) || 0;
        const ac = Number(x.acertos) || 0;
        const pct = resp ? Math.round((ac / resp) * 100) : 0;
        const ic = x.status === 'dominado' ? '🟢' : (x.status === 'critico' ? '🔴' : (x.status === 'reforco' ? '🟡' : '🔵'));
        return `${ic} *${x.topico}* (${x.materia}): ${resp}/${x.meta_questoes} q · ${pct}%`;
      });
      await sendText(userId, jid, `📊 *Seu Desempenho por Tópico*\n\n${lines.join('\n')}\n\nEnvie *MAIS* para a próxima questão.`);
      return;
    }
    if (cmd === 'MAIS' || cmd === 'PROXIMA' || cmd === 'QUESTAO') {
      try {
        await sendNextQuestion(userId);
      } catch (e) {
        await sendText(userId, jid, `⚠️ ${e.message}`);
      }
      return;
    }

    // Verifica se há questão pendente aguardando resposta
    const pRes = await db.execute({ sql: 'SELECT * FROM wa_pending WHERE user_id=?', args: [userId] });
    const pend = pRes.rows[0];
    if (!pend) return;

    const alts = JSON.parse(pend.alternativas || '[]');
    const ans = parseAnswer(clean, alts);
    if (ans === null) return; // ignora conversas normais no WhatsApp!

    const ok = ans === Number(pend.correta);
    const isCE = alts.length === 2 && /certo/i.test(alts[0]) && /errado/i.test(alts[1]);
    const letters = ['A', 'B', 'C', 'D', 'E'];
    const gabaritoLabel = isCE ? (Number(pend.correta) === 0 ? 'C (Certo)' : 'E (Errado)') : `${letters[Number(pend.correta)]}) ${alts[Number(pend.correta)] || ''}`;

    const waCfg = (await getKv(db, userId, 'wa', {})) || {};
    const metaPct = Number(waCfg.metaPct) || 90;
    const intervalMin = Math.max(5, Number(waCfg.intervalMin) || 30);

    // Atualiza topic_mastery
    const mRes = await db.execute({
      sql: 'SELECT * FROM topic_mastery WHERE user_id=? AND materia=? AND topico=?',
      args: [userId, pend.materia, pend.topico]
    });
    const m = mRes.rows[0];
    let resp = 1, ac = ok ? 1 : 0, metaQ = Number(waCfg.metaQuestoes) || 20, newStatus = 'em_validacao';
    if (m) {
      resp = (Number(m.respondidas) || 0) + 1;
      ac = (Number(m.acertos) || 0) + (ok ? 1 : 0);
      metaQ = Number(m.meta_questoes) || metaQ;
      const pct = Math.round((ac / resp) * 100);
      if (resp >= metaQ) {
        newStatus = pct >= metaPct ? 'dominado' : (pct >= 70 ? 'reforco' : 'critico');
      }
      const nextTime = newStatus === 'dominado'
        ? Date.now() + 7 * 86400000 // revisão espaçada em 7 dias
        : Date.now() + intervalMin * 60000;
      await db.execute({
        sql: 'UPDATE topic_mastery SET respondidas=?, acertos=?, status=?, prox_envio=?, atualizado_em=CURRENT_TIMESTAMP WHERE id=?',
        args: [resp, ac, newStatus, nextTime, m.id]
      });
    }

    // Atualiza stats gerais por matéria para sincronizar com Dashboard e Plano
    const stats = (await getKv(db, userId, 'stats', {})) || {};
    const s = stats[pend.materia] || { ok: 0, total: 0 };
    s.total += 1;
    if (ok) s.ok += 1;
    stats[pend.materia] = s;
    await setKv(db, userId, 'stats', stats);

    // Registra histórico detalhado da resposta (Caderno de Erros / Histórico)
    await db.execute({
      sql: `INSERT INTO wa_history(user_id, materia, topico, banca, enunciado, alternativas, resposta_usuario, correta, acertou, explicacao)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [userId, pend.materia, pend.topico, pend.banca || 'Geral', pend.enunciado, pend.alternativas, ans, Number(pend.correta), ok ? 1 : 0, pend.explicacao || '']
    });

    // Limpa questão pendente
    await db.execute({ sql: 'DELETE FROM wa_pending WHERE user_id=?', args: [userId] });

    const pct = Math.round((ac / resp) * 100);
    let veredito = '';
    if (resp >= metaQ) {
      if (newStatus === 'dominado') veredito = `\n\n🏆 *TÓPICO DOMINADO!* Você atingiu ${pct}% (meta ${metaPct}%). Próxima revisão automática em 7 dias.`;
      else if (newStatus === 'reforco') veredito = `\n\n🟡 *PRECISA DE REFORÇO* (${pct}% < ${metaPct}%). Vou continuar enviando questões deste tópico.`;
      else veredito = `\n\n🔴 *TÓPICO CRÍTICO* (${pct}%). Ele foi priorizado de volta no topo do seu Plano de Estudos!`;
    }

    const reply = `${ok ? '✅ *ACERTOU!*' : '❌ *ERROU!*'}\n*Gabarito:* ${gabaritoLabel}\n\n💡 *Comentário:* ${pend.explicacao || 'Sem comentário adicional.'}\n\n📊 *${pend.topico}:* ${resp}/${metaQ} questões · *${pct}% de acerto* (meta: ${metaPct}%)${veredito}\n\n_Envie *MAIS* para a próxima questão agora, *STATUS* para o resumo ou *PAUSAR*._`;
    await sendText(userId, jid, reply);
  }

  async function connect(userId) {
    const st = getClientState(userId);
    if (st.status === 'connected' || st.status === 'connecting' || st.status === 'qr') {
      return getStatus(userId);
    }
    st.manualClose = false;
    st.status = 'connecting';
    st.lastError = '';
    st.qrDataUrl = '';

    const { makeWASocket, DisconnectReason, fetchLatestBaileysVersion } = await getBaileys();
    const { state, saveCreds } = await useDbAuthState(db, userId);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['Estuda AI', 'Chrome', '1.0.0'],
      syncFullHistory: false,
    });
    st.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        st.status = 'qr';
        try { st.qrDataUrl = await QRCode.toDataURL(qr, { width: 260, margin: 1 }); } catch {}
      }
      if (connection === 'open') {
        st.status = 'connected';
        st.qrDataUrl = '';
        st.lastError = '';
        st.phone = normalizeUserJid(sock.user?.id).replace('@s.whatsapp.net', '');
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        st.sock = null;
        st.qrDataUrl = '';
        if (st.manualClose) {
          st.status = 'disconnected';
          return;
        }
        if (code === DisconnectReason.loggedOut) {
          st.status = 'disconnected';
          st.phone = '';
          st.lastError = 'Sessão desconectada no WhatsApp. Escaneie o QR Code novamente.';
          await clearUserAuth(db, userId).catch(() => {});
        } else {
          st.status = 'disconnected';
          setTimeout(() => {
            if (!st.manualClose) connect(userId).catch(() => {});
          }, 4000);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;
      const waCfg = (await getKv(db, userId, 'wa', {})) || {};
      const myJid = normalizeUserJid(sock.user?.id);
      const myLid = normalizeUserJid(sock.user?.lid);
      const allowedJid = cleanPhoneToJid(waCfg.phone, myJid);
      const tail8 = j => String(j || '').replace(/@.*/, '').replace(/\D+/g, '').slice(-8);
      const allowedSet = new Set([myJid, myLid, allowedJid].filter(Boolean));
      const allowedTails = new Set([myJid, allowedJid].map(tail8).filter(x => x.length === 8));

      const extractText = (msg) => {
        let cur = msg;
        for (let depth = 0; depth < 4 && cur; depth++) {
          if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
          else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
          else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
          else if (cur.deviceSentMessage?.message) cur = cur.deviceSentMessage.message;
          else break;
        }
        return cur?.conversation
          || cur?.extendedTextMessage?.text
          || cur?.buttonsResponseMessage?.selectedDisplayText
          || cur?.listResponseMessage?.title
          || '';
      };

      for (const m of messages || []) {
        if (!m.message) continue;
        if (m.key?.id && st.sentIds.has(m.key.id)) continue; // ignora mensagens enviadas pelo próprio bot
        const remote = normalizeUserJid(m.key?.remoteJid);
        const remoteAlt = normalizeUserJid(m.key?.remoteJidAlt);
        if (!remote || remote.endsWith('@g.us') || remote === 'status@broadcast') continue;

        const matchesExact = allowedSet.has(remote) || (remoteAlt && allowedSet.has(remoteAlt));
        const matchesTail = allowedTails.has(tail8(remote)) || (remoteAlt && allowedTails.has(tail8(remoteAlt)));
        if (!matchesExact && !matchesTail) continue;

        const text = extractText(m.message);
        if (!text.trim()) continue;
        // Ignora eco das próprias mensagens do bot mesmo após restart
        if (/^(🎯 \*Estuda AI|✅ \*ACERTOU|❌ \*ERROU|📊 \*Seu Desempenho|⏸️ Envios|▶️ Envios)/i.test(text.trim())) continue;

        console.log(`[WA user=${userId}] Mensagem recebida de ${remote}: "${text.trim()}"`);
        try {
          await handleIncoming(userId, remote, text);
        } catch (err) {
          console.warn('Erro ao processar resposta WhatsApp:', err.message);
        }
      }
    });

    return getStatus(userId);
  }

  async function disconnect(userId, clearAuth = false) {
    const st = getClientState(userId);
    st.manualClose = true;
    try {
      if (st.sock) {
        if (clearAuth) await st.sock.logout().catch(() => {});
        else st.sock.end?.();
      }
    } catch {}
    st.sock = null;
    st.status = 'disconnected';
    st.qrDataUrl = '';
    st.phone = '';
    if (clearAuth) {
      await clearUserAuth(db, userId).catch(() => {});
    }
    return getStatus(userId);
  }

  function getStatus(userId) {
    const st = getClientState(userId);
    return {
      status: st.status,
      qrDataUrl: st.qrDataUrl,
      phone: st.phone,
      lastError: st.lastError,
    };
  }

  // Auto-reconecta sessões salvas no banco ao iniciar o servidor
  async function restoreSavedSessions() {
    const r = await db.execute("SELECT DISTINCT user_id FROM wa_auth WHERE key_type='creds' AND key_id='creds'");
    for (const row of r.rows) {
      const uid = Number(row.user_id);
      if (uid) connect(uid).catch(e => console.warn('Falha ao restaurar WA user', uid, e.message));
    }
  }

  // Loop agendador: roda a cada 60 segundos verificando usuários conectados
  async function schedulerTick() {
    const now = Date.now();
    const hour = new Date().getHours();
    for (const [userId, st] of clients.entries()) {
      if (st.status !== 'connected' || !st.sock) continue;
      try {
        const waCfg = (await getKv(db, userId, 'wa', {})) || {};
        if (!waCfg.enabled) continue;
        const startH = Number(waCfg.startHour ?? 8);
        const endH = Number(waCfg.endHour ?? 21);
        if (hour < startH || hour >= endH) continue;

        // Não envia nova questão se ainda houver uma aguardando resposta
        const pend = await db.execute({ sql: 'SELECT enviado_em FROM wa_pending WHERE user_id=?', args: [userId] });
        if (pend.rows[0]) continue;

        // Verifica se existe tópico pronto para envio (prox_envio <= now)
        const ready = await db.execute({
          sql: `SELECT id, materia, topico FROM topic_mastery
                WHERE user_id=? AND ativo=1 AND prox_envio<=? AND (status!='dominado' OR prox_envio<=?)
                ORDER BY prox_envio ASC, respondidas ASC LIMIT 1`,
          args: [userId, now, now]
        });
        if (ready.rows[0]) {
          await sendNextQuestion(userId, { materia: ready.rows[0].materia, topico: ready.rows[0].topico });
        }
      } catch (err) {
        console.warn('Scheduler WA user', userId, err.message);
      }
    }
  }

  let timer = null;
  function startScheduler() {
    if (timer) return;
    timer = setInterval(() => { schedulerTick().catch(() => {}); }, 60000);
    restoreSavedSessions().catch(() => {});
  }

  return { connect, disconnect, getStatus, sendNextQuestion, startScheduler };
}

module.exports = { createWhatsAppManager };
