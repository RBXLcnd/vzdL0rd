// Servidor da galeria: serve o site (pasta site/) e guarda os contadores no MongoDB
// Variáveis de ambiente: MONGODB_URI (obrigatória), PORT (o Render define sozinho)
const express = require('express');
const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs/promises');
const compression = require('compression');

const { MONGODB_URI, PORT = 3000 } = process.env;
if (!MONGODB_URI) { console.error('Falta a variável MONGODB_URI'); process.exit(1); }

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Resposta instantânea para o "keep-alive" (não usa a base de dados), ver nota no fim do ficheiro
app.get('/health', (_req, res) => res.type('text').send('ok'));
// Comprime HTML, CSS, JS e JSON (fotos e vídeos já vêm comprimidos e ficam de fora)
app.use(compression({ filter: (req, res) => /^\/media\//.test(req.path) ? false : compression.filter(req, res) }));

// Limite simples por IP nos contadores: 60 pedidos por minuto (só em /api)
const lim = new Map();
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/admin/') || req.path === '/live/evento') return next(); // painel admin: exige código (soAdmin) e tem o seu próprio limite de tentativas
  const ip = req.ip, agora = Date.now();
  let e = lim.get(ip);
  if (!e || agora - e.t > 60000) e = { n: 0, t: agora };
  e.n++; lim.set(ip, e);
  if (e.n > 60) return res.status(429).json({ erro: 'Demasiados pedidos' });
  next();
});
app.use('/api', express.json({ limit: '16kb' }));
setInterval(() => { const a = Date.now(); for (const [k, v] of lim) if (a - v.t > 60000) lim.delete(k); }, 60000).unref();

const Contador = mongoose.model('Contador', new mongoose.Schema({
  _id: String,
  n: { type: Number, default: 0 },
}, { versionKey: false }));

const somar = async k => (await Contador.findOneAndUpdate({ _id: k }, { $inc: { n: 1 } }, { upsert: true, new: true }).lean()).n;
const ler = async k => (await Contador.findById(k).lean())?.n || 0;

// Memória curta (10 s) para o que todos pedem ao abrir o site, para não ir à base de dados de cada vez
const memo = new Map();
const lembrar = async (k, ms, fn) => { const m = memo.get(k); if (m && Date.now() - m.t < ms) return m.v; const v = await fn(); memo.set(k, { v, t: Date.now() }); return v; };
// ---------- Acesso temporário aos ficheiros das pastas ----------
// Ao abrir uma pasta, o browser recebe um cookie assinado, válido 2 h. O link de um ficheiro, enviado a outra pessoa, não abre.
const { createHmac, createHash, randomBytes } = require('crypto');
const SEGREDO = process.env.SEGREDO || randomBytes(32).toString('hex');
const ACESSO_MS = 2 * 3600 * 1000;
const assina = t => createHmac('sha256', SEGREDO).update(t).digest('hex');
const nomeCookie = k => 'ac_' + createHash('sha1').update(k).digest('hex').slice(0, 16);
const darAcesso = (req, res, k) => {
  const exp = Date.now() + ACESSO_MS;
  res.append('Set-Cookie', `${nomeCookie(k)}=${exp}.${assina(k + '|' + exp)}; Path=/; Max-Age=${ACESSO_MS / 1000}; HttpOnly; SameSite=Lax${req.secure ? '; Secure' : ''}`);
};
const temAcesso = (req, k) => {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|; )' + nomeCookie(k) + '=(\\d+)\\.([0-9a-f]{64})'));
  return !!m && Number(m[1]) > Date.now() && m[2] === assina(k + '|' + m[1]);
};
let _gal = { m: 0, v: [] };
const lerPastas = async () => {
  const f = path.join(__dirname, 'site', 'gallery.json'), st = await fs.stat(f);
  if (st.mtimeMs === _gal.m) return _gal.v;
  const v = JSON.parse(await fs.readFile(f, 'utf8')).pastas || [];
  _gal = { m: st.mtimeMs, v }; return v;
};
// pode ver este ficheiro (ou vídeo do R2)? Admin, ou cookie de uma pasta que o contenha
const eCapa = async f => (await lerPastas()).some(p => (p.itens || []).slice(0, 3).some(i => (i.tipo === 'video' ? i.capa : i.src) === f));
async function podeVer(req, ficheiro) {
  if (temAcesso(req, '*admin')) return true;
  return (await lerPastas()).some(p => temAcesso(req, p.nome) && (p.itens || []).some(i => [i.src, i.capa, i.r2].includes(ficheiro)));
}
app.use(async (req, res, next) => {
  try {
    const c = path.posix.normalize(decodeURIComponent(req.path));
    if (!/^\/media\//i.test(c) || await eCapa(c.slice(1)) || await podeVer(req, c.slice(1))) return next();
  } catch (_) {}
  res.status(403).send('Link expirado ou sem acesso');
});
// Nomes das pastas do gallery.json (lidos do disco no máximo de 30 em 30 s)
let pastasCache = { t: 0, nomes: new Set() };
async function nomesPastas() {
  if (Date.now() - pastasCache.t < 30000) return pastasCache.nomes;
  const g = JSON.parse(await fs.readFile(path.join(__dirname, 'site', 'gallery.json'), 'utf8'));
  pastasCache = { t: Date.now(), nomes: new Set((g.pastas || []).map(p => p.nome)) };
  return pastasCache.nomes;
}

app.post('/api/abrir', async (req, res) => {
  try {
    const nome = req.body && req.body.pasta;
    if (!(await lerPastas()).some(p => p.nome === nome)) return res.status(404).json({ erro: 'Pasta não existe' });
    darAcesso(req, res, nome); res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// Visitas ao site
app.post('/api/visita', async (_req, res) => {
  try { const n = await somar('visitas'); memo.set('visitas', { v: n, t: Date.now() }); res.json({ total: n }); }
  catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.get('/api/visitas', async (_req, res) => {
  try { res.json({ total: await lembrar('visitas', 10000, () => ler('visitas')) }); }
  catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// Desbloqueios por pasta (só conta pastas que existem no gallery.json)
app.post('/api/desbloqueio', async (req, res) => {
  try {
    const nome = req.body && req.body.pasta;
    if (typeof nome !== 'string' || !nome || nome.length > 200) return res.status(400).json({ erro: 'Pasta inválida' });
    if (!(await nomesPastas()).has(nome)) return res.status(404).json({ erro: 'Pasta não existe' });
    const n = await somar('desbloqueio:' + nome); memo.delete('desb');
    res.json({ total: n });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.get('/api/desbloqueios', async (_req, res) => {
  try {
    res.json(await lembrar('desb', 10000, async () => {
      const docs = await Contador.find({ _id: /^desbloqueio:/ }).lean();
      const pastas = {};
      for (const d of docs) pastas[d._id.slice('desbloqueio:'.length)] = d.n;
      return { pastas };
    }));
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// ---------- Likes e dislikes por pasta ----------
// Um voto por browser e por pasta (id aleatório guardado no browser). v: 1 = like, -1 = dislike, 0 = retirar.
const Voto = mongoose.model('Voto', new mongoose.Schema({ _id: String, pasta: { type: String, index: true }, v: Number }, { versionKey: false }));
const contarVotos = async filtro => {
  const r = await Voto.aggregate([{ $match: filtro }, { $group: { _id: '$pasta',
    likes: { $sum: { $cond: [{ $eq: ['$v', 1] }, 1, 0] } }, dislikes: { $sum: { $cond: [{ $eq: ['$v', -1] }, 1, 0] } } } }]);
  return Object.fromEntries(r.map(x => [x._id, { likes: x.likes, dislikes: x.dislikes }]));
};
app.get('/api/votos', async (_req, res) => {
  try { res.json({ pastas: await lembrar('votos', 10000, () => contarVotos({})) }); }
  catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.post('/api/voto', async (req, res) => {
  try {
    const { pasta, id, v } = req.body || {};
    if (typeof pasta !== 'string' || !pasta || pasta.length > 200 || !/^[a-z0-9]{8,40}$/.test(String(id)) || ![1, -1, 0].includes(v))
      return res.status(400).json({ erro: 'Pedido inválido' });
    if (!(await nomesPastas()).has(pasta)) return res.status(404).json({ erro: 'Pasta não existe' });
    const _id = id + ':' + pasta;
    if (v) await Voto.updateOne({ _id }, { $set: { pasta, v } }, { upsert: true });
    else await Voto.deleteOne({ _id });
    memo.delete('votos');
    res.json((await contarVotos({ pasta }))[pasta] || { likes: 0, dislikes: 0 });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// ---------- Tickets (chat de suporte) ----------
// Visitante: cria um ticket e recebe um token secreto (guardado no browser dele). Só quem tem o token vê a conversa.
// Admin: usa o mesmo código do painel (enviado no cabeçalho x-admin). O servidor compara o SHA-256 com ADMIN_HASH.
const crypto = require('crypto');
const sha = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const ADMIN_HASH = process.env.ADMIN_HASH || '54dd0df4cf723bf3415453bae95eddb64cf57e975bba51d2a63c080f570a9423';
const igual = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

const MAX_MSGS = 200;
const Ticket = mongoose.model('Ticket', new mongoose.Schema({
  tokenHash: { type: String, required: true },
  assunto: { type: String, required: true },
  nome: { type: String, default: '' },
  estado: { type: String, enum: ['aberto', 'fechado'], default: 'aberto' },
  naoLidoAdmin: { type: Boolean, default: true },
  naoLidoUser: { type: Boolean, default: false },
  ultimaDe: { type: String, enum: ['user', 'admin'], default: 'user' }, // quem escreveu a última mensagem
  humano: { type: Boolean, default: false }, // o visitante pediu uma pessoa
  mensagens: [{ _id: false, de: String, texto: String, t: { type: Date, default: Date.now } }],
}, { timestamps: { createdAt: 'criado', updatedAt: 'atualizado' }, versionKey: false }));

const limpa = (v, max) => typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, max) : '';
const idOk = id => mongoose.isValidObjectId(id) && /^[0-9a-f]{24}$/i.test(String(id));
const vista = t => ({
  id: String(t._id), assunto: t.assunto, nome: t.nome, estado: t.estado, humano: !!t.humano, criado: t.criado, atualizado: t.atualizado,
  mensagens: (t.mensagens || []).map(m => ({ de: m.de, texto: m.texto, t: m.t })),
});
const SEM_TS = { timestamps: false }; // ler um ticket não muda a data de "última atividade"

// No máximo 5 tickets novos por hora e por IP
const criacoes = new Map();
setInterval(() => { const a = Date.now(); for (const [k, v] of criacoes) if (a - v.t > 3600000) criacoes.delete(k); }, 600000).unref();

// Devolve o ticket se o token (cabeçalho x-ticket-token) estiver certo; senão responde 404 e devolve null
async function doVisitante(req, res) {
  const tok = req.get('x-ticket-token') || '';
  if (!idOk(req.params.id) || !tok) { res.status(404).json({ erro: 'Ticket não encontrado' }); return null; }
  const t = await Ticket.findById(req.params.id).lean();
  if (!t || !igual(sha(tok), t.tokenHash)) { res.status(404).json({ erro: 'Ticket não encontrado' }); return null; }
  return t;
}

const ia = require('./ia');
// Responde só se ninguém pediu uma pessoa e o admin ainda não entrou na conversa
const Pedido = mongoose.model('Pedido', new mongoose.Schema({ nome: { type: String, unique: true }, n: Number, t: Date }));
app.get('/api/admin/pedidos', soAdmin, async (_req, res) => {
  try { res.json(await Pedido.find().sort({ n: -1, t: -1 }).limit(200).lean()); }
  catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.delete('/api/admin/pedidos/:id', soAdmin, async (req, res) => {
  try { await Pedido.deleteOne({ _id: req.params.id }); res.json({ ok: true }); }
  catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
async function respostaIA(id) {
  try {
    const t = await Ticket.findById(id).lean();
    if (!t || t.humano || t.mensagens.some(m => m.de === 'admin') || t.mensagens.filter(m => m.de === 'ia').length >= 20) return;
    const pastas = [...await nomesPastas()];
    const pedido = ia.pedidoDe(t.mensagens[t.mensagens.length - 1].texto);
    let texto;
    if (pedido && !pastas.some(p => p.toLowerCase().replace(/-/g, ' ') === pedido)) {
      await Pedido.updateOne({ nome: pedido }, { $inc: { n: 1 }, $set: { t: new Date() } }, { upsert: true });
      texto = 'Pedido registado: "' + pedido + '". Não prometemos quando ou se será adicionado.';
    } else texto = await ia.responder(t.mensagens, pastas);
    await Ticket.updateOne({ _id: id, estado: 'aberto', humano: { $ne: true }, 'mensagens.de': { $ne: 'admin' } },
      { $push: { mensagens: { de: 'ia', texto, t: new Date() } }, $set: { naoLidoUser: true, ultimaDe: 'admin' } });
  } catch (e) { console.error('IA:', e.message); }
}

app.post('/api/tickets/:id/humano', async (req, res) => {
  try {
    const t = await doVisitante(req, res); if (!t) return;
    await Ticket.updateOne({ _id: t._id, estado: 'aberto', humano: { $ne: true } },
      { $set: { humano: true, naoLidoAdmin: true, ultimaDe: 'user' },
        $push: { mensagens: { de: 'ia', texto: 'Pedido registado. Uma pessoa vai responder aqui assim que puder.', t: new Date() } } });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

app.post('/api/tickets', async (req, res) => {
  try {
    const ip = req.ip, agora = Date.now();
    let e = criacoes.get(ip);
    if (!e || agora - e.t > 3600000) e = { n: 0, t: agora };
    if (e.n >= 5) return res.status(429).json({ erro: 'Demasiados tickets seguidos. Tente mais tarde.' });
    const b = req.body || {};
    const assunto = limpa(b.assunto, 80), nome = limpa(b.nome, 40), texto = limpa(b.texto, 2000);
    if (!assunto || !texto) return res.status(400).json({ erro: 'Preencha o assunto e a mensagem' });
    const token = crypto.randomBytes(24).toString('hex');
    const t = await Ticket.create({ tokenHash: sha(token), assunto, nome, ultimaDe: 'user', mensagens: [{ de: 'user', texto }] });
    e.n++; criacoes.set(ip, e);
    await respostaIA(t._id);
    res.json({ id: String(t._id), token });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// Estado de vários tickets de uma vez (para o aviso "nova resposta"); só devolve os que o token confirma
app.post('/api/tickets/resumo', async (req, res) => {
  try {
    const lista = Array.isArray(req.body && req.body.tickets) ? req.body.tickets.slice(0, 20) : [];
    const validos = lista.filter(x => x && idOk(x.id) && typeof x.token === 'string');
    // uma só consulta para todos os tickets (antes era uma por ticket)
    const docs = validos.length ? await Ticket.find({ _id: { $in: validos.map(x => x.id) } }, { mensagens: 0 }).lean() : [];
    const por = new Map(docs.map(d => [String(d._id), d]));
    const out = [];
    for (const x of validos) {
      const t = por.get(String(x.id).toLowerCase());
      if (t && igual(sha(x.token), t.tokenHash)) out.push({ id: String(t._id), estado: t.estado, naoLido: !!t.naoLidoUser });
    }
    res.json({ tickets: out });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

app.get('/api/tickets/:id', async (req, res) => {
  try {
    const t = await doVisitante(req, res); if (!t) return;
    if (t.naoLidoUser) await Ticket.updateOne({ _id: t._id }, { $set: { naoLidoUser: false } }, SEM_TS);
    res.json(vista(t));
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

app.post('/api/tickets/:id/msg', async (req, res) => {
  try {
    const t = await doVisitante(req, res); if (!t) return;
    if (t.estado === 'fechado') return res.status(409).json({ erro: 'Este ticket está fechado' });
    const texto = limpa(req.body && req.body.texto, 2000);
    if (!texto) return res.status(400).json({ erro: 'Mensagem vazia' });
    const r = await Ticket.findOneAndUpdate(
      { _id: t._id, estado: 'aberto', ['mensagens.' + (MAX_MSGS - 1)]: { $exists: false } },
      { $push: { mensagens: { de: 'user', texto, t: new Date() } }, $set: { naoLidoAdmin: true, ultimaDe: 'user' } },
      { new: true }).lean();
    if (!r) return res.status(409).json({ erro: 'Não foi possível enviar (ticket fechado ou com demasiadas mensagens)' });
    await respostaIA(t._id);
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// ----- Admin -----
const falhas = new Map(); // tentativas erradas por IP: 10 em 15 min
setInterval(() => { const a = Date.now(); for (const [k, v] of falhas) if (a - v.t > 900000) falhas.delete(k); }, 60000).unref();
function soAdmin(req, res, next) {
  const ip = req.ip, agora = Date.now();
  let f = falhas.get(ip); if (f && agora - f.t > 900000) f = null;
  if (f && f.n >= 10) return res.status(429).json({ erro: 'Demasiadas tentativas. Tente mais tarde.' });
  const k = req.get('x-admin') || '';
  if (!k || !igual(sha(k), ADMIN_HASH)) { falhas.set(ip, { n: (f ? f.n : 0) + 1, t: f ? f.t : agora }); return res.status(401).json({ erro: 'Código errado' }); }
  falhas.delete(ip); darAcesso(req, res, '*admin'); next();
}

// ----- Tickets (admin): filtros, pesquisa, contagens e ações em lote -----
const escRe = x => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let backfillFeito = false;
async function backfillUltimaDe() { // tickets antigos (de antes de existir "ultimaDe"): ver quem escreveu por último
  const l = await Ticket.find({ ultimaDe: { $exists: false } }, { mensagens: { $slice: -1 } }).limit(5000).lean();
  for (const t of l) { const m = (t.mensagens || [])[0]; await Ticket.updateOne({ _id: t._id }, { $set: { ultimaDe: m && m.de === 'admin' ? 'admin' : 'user' } }, SEM_TS); }
}
const contagensTickets = async () => {
  const [abertos, porResponder, fechados, naoLidos] = await Promise.all([
    Ticket.countDocuments({ estado: 'aberto' }), Ticket.countDocuments({ estado: 'aberto', ultimaDe: 'user' }),
    Ticket.countDocuments({ estado: 'fechado' }), Ticket.countDocuments({ naoLidoAdmin: true })]);
  return { abertos, porResponder, fechados, naoLidos };
};
function filtroTickets(estado, q) {
  const f = {};
  if (estado === 'abertos') f.estado = 'aberto';
  else if (estado === 'porresponder') { f.estado = 'aberto'; f.ultimaDe = 'user'; }
  else if (estado === 'fechados') f.estado = 'fechado';
  q = limpa(q, 60);
  if (q) { const re = new RegExp(escRe(q), 'i'); f.$or = [{ assunto: re }, { nome: re }, { 'mensagens.texto': re }]; }
  return f;
}
app.get('/api/admin/tickets', soAdmin, async (req, res) => {
  try {
    if (!backfillFeito) { backfillFeito = true; await backfillUltimaDe().catch(e => console.error(e)); }
    const estado = ['abertos', 'porresponder', 'fechados', 'todos'].includes(req.query.estado) ? req.query.estado : 'abertos';
    const limite = Math.min(100, Math.max(1, parseInt(req.query.limite) || 40)), skip = Math.max(0, parseInt(req.query.skip) || 0);
    const f = filtroTickets(estado, req.query.q);
    // "por responder": o que espera há mais tempo primeiro. "abertos": por responder primeiro. Resto: mais recentes primeiro.
    const ord = estado === 'porresponder' ? { atualizado: 1 } : estado === 'abertos' ? { ultimaDe: -1, atualizado: -1 } : { atualizado: -1 };
    const [l, total, contagens] = await Promise.all([
      Ticket.find(f, { tokenHash: 0, mensagens: { $slice: -1 } }).sort(ord).skip(skip).limit(limite).lean(),
      Ticket.countDocuments(f), contagensTickets()]);
    res.json({ total, contagens, tickets: l.map(t => { const m = (t.mensagens || [])[0]; return {
      id: String(t._id), assunto: t.assunto, nome: t.nome, estado: t.estado, naoLido: !!t.naoLidoAdmin,
      atualizado: t.atualizado, ultima: m ? { de: m.de, texto: String(m.texto).slice(0, 90) } : null }; }) });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

app.get('/api/admin/tickets/contagens', soAdmin, async (_req, res) => {
  try { res.json(await contagensTickets()); } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

app.post('/api/admin/tickets/lote', soAdmin, async (req, res) => {
  try {
    const b = req.body || {}, acao = b.acao;
    if (acao === 'limpar') { // apaga tickets fechados há mais de N dias
      const dias = Math.min(3650, Math.max(1, parseInt(b.dias) || 30));
      const r = await Ticket.deleteMany({ estado: 'fechado', atualizado: { $lt: new Date(Date.now() - dias * 864e5) } });
      return res.json({ ok: true, apagados: r.deletedCount || 0 });
    }
    const ids = (Array.isArray(b.ids) ? b.ids : []).filter(idOk).slice(0, 200);
    if (!ids.length || !['fechar', 'reabrir', 'lido', 'apagar'].includes(acao)) return res.status(400).json({ erro: 'Pedido inválido' });
    const filtro = { _id: { $in: ids } };
    if (acao === 'apagar') await Ticket.deleteMany(filtro);
    else if (acao === 'lido') await Ticket.updateMany(filtro, { $set: { naoLidoAdmin: false } }, SEM_TS);
    else await Ticket.updateMany(filtro, { $set: { estado: acao === 'fechar' ? 'fechado' : 'aberto' } });
    res.json({ ok: true, n: ids.length });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

app.get('/api/admin/tickets/:id', soAdmin, async (req, res) => {
  try {
    if (!idOk(req.params.id)) return res.status(404).json({ erro: 'Ticket não encontrado' });
    const t = await Ticket.findById(req.params.id).lean();
    if (!t) return res.status(404).json({ erro: 'Ticket não encontrado' });
    if (t.naoLidoAdmin) await Ticket.updateOne({ _id: t._id }, { $set: { naoLidoAdmin: false } }, SEM_TS);
    res.json(vista(t));
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

app.post('/api/admin/tickets/:id/msg', soAdmin, async (req, res) => {
  try {
    if (!idOk(req.params.id)) return res.status(404).json({ erro: 'Ticket não encontrado' });
    const texto = limpa(req.body && req.body.texto, 2000);
    if (!texto) return res.status(400).json({ erro: 'Mensagem vazia' });
    const r = await Ticket.findOneAndUpdate(
      { _id: req.params.id, ['mensagens.' + (MAX_MSGS - 1)]: { $exists: false } },
      { $push: { mensagens: { de: 'admin', texto, t: new Date() } }, $set: { naoLidoUser: true, naoLidoAdmin: false, ultimaDe: 'admin', ...(req.body && req.body.fechar ? { estado: 'fechado' } : {}) } },
      { new: true }).lean();
    if (!r) return res.status(409).json({ erro: 'Ticket não existe ou já tem o máximo de mensagens' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

app.post('/api/admin/tickets/:id/estado', soAdmin, async (req, res) => {
  try {
    const estado = req.body && req.body.estado;
    if (!idOk(req.params.id) || !['aberto', 'fechado'].includes(estado)) return res.status(400).json({ erro: 'Pedido inválido' });
    const r = await Ticket.findOneAndUpdate({ _id: req.params.id }, { $set: { estado } }, { new: true }).lean();
    if (!r) return res.status(404).json({ erro: 'Ticket não encontrado' });
    res.json({ ok: true, estado });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// ----- Convites: cada amigo que entra pelo link de alguém e confirma o TikTok vale 1 crédito (1 crédito = 1 foto/vídeo) -----
const Convite = mongoose.model('Convite', new mongoose.Schema({ _id: String, codigo: { type: String, unique: true } }, { versionKey: false })); // _id = id anónimo do dono
const Indicacao = mongoose.model('Indicacao', new mongoose.Schema({
  dono: { type: String, index: true }, convidado: { type: String, unique: true }, tiktok: { type: String, unique: true },
  ip: String, em: { type: Date, default: Date.now }, anulada: Boolean }, { versionKey: false }));
Indicacao.collection.createIndex({ dono: 1, ip: 1 }, { unique: true }).catch(() => {});   // um amigo por rede e por dono
const Gasto = mongoose.model('Gasto', new mongoose.Schema({ uid: { type: String, index: true }, pasta: String, custo: Number, em: { type: Date, default: Date.now } }, { versionKey: false }));
const UID_OK = /^[a-z0-9]{8,40}$/, TT_OK = /^[a-z0-9._]{2,24}$/;
const saldoDe = async uid => {
  const [conv, g] = await Promise.all([Indicacao.countDocuments({ dono: uid, anulada: { $ne: true } }),
    Gasto.aggregate([{ $match: { uid } }, { $group: { _id: null, t: { $sum: '$custo' } } }])]);
  return { convidados: conv, saldo: Math.max(0, conv - (g[0] ? g[0].t : 0)) };
};
app.post('/api/ref/estado', async (req, res) => {
  try {
    const uid = req.body && req.body.uid;
    if (!UID_OK.test(String(uid))) return res.status(400).json({ erro: 'Pedido inválido' });
    let c = await Convite.findById(uid).lean();
    for (let t = 0; !c && t < 5; t++) { try { c = (await Convite.create({ _id: uid, codigo: randomBytes(5).toString('hex').toUpperCase() })).toObject(); } catch (e) { c = await Convite.findById(uid).lean(); } }
    if (!c) return res.status(500).json({ erro: 'Falhou' });
    res.json({ codigo: c.codigo, ...(await saldoDe(uid)) });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.post('/api/ref/confirmar', async (req, res) => {
  try {
    const { uid, codigo } = req.body || {}, tiktok = limpa(req.body && req.body.tiktok, 40).replace(/^@/, '').toLowerCase();
    if (!UID_OK.test(String(uid)) || !/^[A-Z0-9]{4,12}$/.test(String(codigo))) return res.status(400).json({ erro: 'Pedido inválido' });
    if (!TT_OK.test(tiktok)) return res.status(400).json({ erro: 'Escreva o seu @ do TikTok (só letras, números, ponto e _).' });
    const c = await Convite.findOne({ codigo }).lean();
    if (!c) return res.status(404).json({ erro: 'Este link de convite não é válido.' });
    if (c._id === uid) return res.status(400).json({ erro: 'Não pode usar o seu próprio link.' });
    const ip = sha(req.ip);
    if (await Indicacao.countDocuments({ ip, em: { $gt: new Date(Date.now() - 864e5) } }) >= 3) return res.status(429).json({ erro: 'Já houve confirmações a mais desta rede hoje. Tente amanhã.' });
    try { await Indicacao.create({ dono: c._id, convidado: uid, tiktok, ip }); }
    catch (e) { if (e && e.code === 11000) return res.status(409).json({ erro: 'Este convite (ou este TikTok) já foi usado.' }); throw e; }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
const trancasRef = new Set();
app.post('/api/ref/gastar', async (req, res) => {
  const uid = req.body && req.body.uid;
  try {
    if (!UID_OK.test(String(uid)) || trancasRef.has(uid)) return res.status(400).json({ erro: 'Pedido inválido' });
    trancasRef.add(uid);
    const p = (await lerPastas()).find(x => x.nome === (req.body && req.body.pasta));
    if (!p || !(p.itens || []).length) return res.status(404).json({ erro: 'Pasta não existe ou está vazia' });
    const custo = p.itens.length, { saldo } = await saldoDe(uid);
    if (saldo < custo) return res.status(402).json({ erro: 'Créditos insuficientes', custo, saldo });
    await Gasto.create({ uid, pasta: p.nome, custo });
    res.json({ ok: true, custo, ...(await saldoDe(uid)) });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
  finally { trancasRef.delete(uid); }
});
app.get('/api/admin/ref', soAdmin, async (_req, res) => {
  try {
    const l = await Indicacao.find().sort({ em: -1 }).limit(200).lean(), cs = await Convite.find({ _id: { $in: [...new Set(l.map(x => x.dono))] } }).lean();
    const cod = Object.fromEntries(cs.map(c => [c._id, c.codigo]));
    res.json(l.map(x => ({ id: String(x._id), dono: cod[x.dono] || '?', tiktok: x.tiktok, em: x.em, anulada: !!x.anulada })));
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.post('/api/admin/ref/anular', soAdmin, async (req, res) => {
  try {
    const id = req.body && req.body.id;
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ erro: 'Pedido inválido' });
    await Indicacao.updateOne({ _id: id }, { $set: { anulada: true } }); res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// ----- Pass VIP (códigos com validade; o pagamento é tratado fora do site) -----
const Vip = mongoose.model('Vip', new mongoose.Schema({ _id: String, ate: Date }, { versionKey: false })); // _id = SHA-256 do código
app.post('/api/admin/vip', soAdmin, async (req, res) => {
  try {
    const dias = Number(req.body && req.body.dias);
    if (!Number.isInteger(dias) || dias < 1 || dias > 365) return res.status(400).json({ erro: 'Dias: 1 a 365' });
    const codigo = 'VIP-' + crypto.randomBytes(6).toString('hex').toUpperCase(), ate = new Date(Date.now() + dias * 864e5);
    await Vip.create({ _id: sha(codigo), ate });
    res.json({ codigo, ate });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.post('/api/vip', async (req, res) => {
  try {
    const v = await Vip.findById(sha(limpa(req.body && req.body.codigo, 40).toUpperCase())).lean();
    if (!v || v.ate.getTime() <= Date.now()) return res.status(404).json({ erro: 'Código inválido ou expirado' });
    res.json({ ate: v.ate.getTime() });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// ----- Live do TikTok: presentes, códigos VIP e eventos para a página /live -----
// O TikFinity (ou outra app) chama /api/live/evento?chave=...&tipo=presente[&usuario=..&presente=..&qtd=..]
// A página /live (com o admin ligado) lê os eventos, mostra os agradecimentos e gera os códigos VIP.
const LIVE_CHAVE = process.env.LIVE_CHAVE || sha('live|' + ADMIN_HASH).slice(0, 24);
const liveEv = []; let liveSeq = 0;
const liveZero = () => ({ inicio: Date.now(), presentes: 0, moedas: 0, seguidores: 0, likes: 0, top: new Map(), vencedores: new Set() });
let liveSt = liveZero();
const liveStats = () => ({
  inicio: liveSt.inicio, presentes: liveSt.presentes, moedas: liveSt.moedas, seguidores: liveSt.seguidores, likes: liveSt.likes,
  top: [...liveSt.top.entries()].map(([usuario, v]) => ({ usuario, ...v })).sort((a, b) => b.moedas - a.moedas || b.presentes - a.presentes).slice(0, 5),
});
const liveFalhas = new Map(); let liveJan = { n: 0, t: 0 };
const inteiro = (v, max) => Math.max(0, Math.min(max, Math.floor(Number(v)) || 0));
app.all('/api/live/evento', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).end();
    const ip = req.ip, agora = Date.now();
    let f = liveFalhas.get(ip); if (f && agora - f.t > 900000) f = null;
    if (f && f.n >= 10) return res.status(429).json({ erro: 'Demasiadas tentativas' });
    const q = { ...req.query, ...(req.body && typeof req.body === 'object' ? req.body : {}) };
    if (!q.chave || !igual(String(q.chave), LIVE_CHAVE)) { liveFalhas.set(ip, { n: (f ? f.n : 0) + 1, t: f ? f.t : agora }); return res.status(401).json({ erro: 'Chave errada' }); }
    liveFalhas.delete(ip);
    if (agora - liveJan.t > 60000) liveJan = { n: 0, t: agora };
    if (++liveJan.n > 240) return res.status(429).json({ erro: 'Eventos a mais' });
    const tipo = ['presente', 'seguidor', 'like', 'comentario', 'teste'].includes(q.tipo) ? q.tipo : 'presente';
    const txt = (...v) => limpa(String(v.find(x => typeof x === 'string' && x) || ''), 40).replace(/^@/, '');
    const ev = { id: 0, t: agora, tipo, usuario: txt(q.usuario, q.user, q.nickname, q.nome), presente: txt(q.presente, q.gift, q.giftName),
      qtd: inteiro(q.qtd || q.quantidade || q.repeatCount || 1, 9999) || 1, moedas: inteiro(q.moedas || q.diamonds, 1e7) };
    // likes e comentários chegam aos montes: só entram na contagem (não na lista de eventos, para não esconderem presentes)
    if (tipo === 'like') { liveSt.likes += ev.qtd; return res.json({ ok: true }); }
    if (tipo === 'comentario') return res.json({ ok: true });
    ev.id = ++liveSeq; liveEv.push(ev); if (liveEv.length > 200) liveEv.shift();
    if (tipo === 'presente') {
      liveSt.presentes += ev.qtd; liveSt.moedas += ev.moedas;
      const nome = ev.usuario || 'anónimo', t = liveSt.top.get(nome) || (liveSt.top.size < 500 ? { moedas: 0, presentes: 0 } : null);
      if (t) { t.moedas += ev.moedas; t.presentes += ev.qtd; liveSt.top.set(nome, t); }
    } else if (tipo === 'seguidor') liveSt.seguidores++;
    res.json({ ok: true, id: ev.id });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.get('/api/admin/live/info', soAdmin, (_req, res) => res.json({ chave: LIVE_CHAVE, ultimo: liveSeq }));
app.get('/api/admin/live/eventos', soAdmin, (req, res) => {
  const desde = Math.max(0, parseInt(req.query.desde) || 0);
  res.json({ eventos: liveEv.filter(e => e.id > desde).slice(-50), ultimo: liveSeq, stats: liveStats() });
});
app.post('/api/admin/live/reset', soAdmin, (_req, res) => { liveSt = liveZero(); res.json({ ok: true, stats: liveStats() }); });
app.post('/api/admin/live/sorteio', soAdmin, async (req, res) => { // sorteia um apoiante (quem enviou presentes com nome) e dá-lhe um código VIP
  try {
    const dias = Number(req.body && req.body.dias) || 7;
    if (!Number.isInteger(dias) || dias < 1 || dias > 365) return res.status(400).json({ erro: 'Dias: 1 a 365' });
    const elegiveis = [...liveSt.top.entries()].filter(([n, v]) => n !== 'anónimo' && v.presentes > 0 && !liveSt.vencedores.has(n)).map(([n]) => n);
    if (!elegiveis.length) return res.status(400).json({ erro: 'Ainda não há apoiantes elegíveis (precisam de ter enviado um presente com nome e não ter ganho já).' });
    const vencedor = elegiveis[crypto.randomInt(elegiveis.length)];
    const codigo = 'VIP-' + crypto.randomBytes(6).toString('hex').toUpperCase(), ate = new Date(Date.now() + dias * 864e5);
    await Vip.create({ _id: sha(codigo), ate });
    liveSt.vencedores.add(vencedor);
    res.json({ vencedor, codigo, ate, dias, participantes: elegiveis.length, nomes: elegiveis.slice(0, 40) });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.post('/api/admin/live/codigos', soAdmin, async (req, res) => { // vários códigos VIP de uma vez (para os presentes)
  try {
    const n = Number(req.body && req.body.n) || 3, dias = Number(req.body && req.body.dias) || 1;
    if (!Number.isInteger(n) || n < 1 || n > 5 || !Number.isInteger(dias) || dias < 1 || dias > 365) return res.status(400).json({ erro: 'n: 1 a 5, dias: 1 a 365' });
    const ate = new Date(Date.now() + dias * 864e5), codigos = [];
    for (let i = 0; i < n; i++) { const c = 'VIP-' + crypto.randomBytes(6).toString('hex').toUpperCase(); await Vip.create({ _id: sha(c), ate }); codigos.push(c); }
    res.json({ codigos, ate });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// ----- Fila de vídeos (marca de água em segundo plano) -----
// O painel põe o original no GitHub (pasta pendentes/) e regista aqui o trabalho. O servidor vai buscá-lo,
// marca-o e publica-o, mesmo com o painel fechado. Também serve para marcar vídeos já publicados.
// Variáveis no Render: GITHUB_TOKEN (Contents: Read and write), GITHUB_REPO (utilizador/nome), GITHUB_BRANCH (opcional, main)
const { criarGithub } = require('./github');
const { criarFila } = require('./fila');
const criarStoreMongo = require('./fila-mongo');
const { marcar, marcarFicheiro, EXTS } = require('./marcar-video');
const { GITHUB_TOKEN, GITHUB_REPO, GITHUB_BRANCH = 'main' } = process.env;
const filaStore = criarStoreMongo(mongoose);
const gh = (GITHUB_TOKEN && GITHUB_REPO)
  ? criarGithub({ repo: GITHUB_REPO, token: GITHUB_TOKEN, branch: GITHUB_BRANCH })
  : null;
const fila = gh
  ? criarFila({
      store: filaStore,
      gh,
      marcar,
      r2Processar: (job, contexto) => processarVideoR2(job, gh, contexto),
      r2: { // só é chamado mais tarde, quando o bloco do R2 (mais abaixo) já está carregado
        disponivel: () => !!getR2(),
        enviar: async (chave, buf, mime) => {
          const { PutObjectCommand } = require('@aws-sdk/client-s3'), R = getR2();
          await R.s3.send(new PutObjectCommand({ Bucket: R.bucket, Key: chave, Body: buf, ContentLength: buf.length, ContentType: mime }));
        }
      },
      base: 'site/'
    })
  : null;
const SEM_GH = 'Falta configurar GITHUB_TOKEN e GITHUB_REPO nas variáveis do Render.';
const caminhoOk = (s, pref) => typeof s === 'string' && s.length < 300 && s.startsWith(pref) && /^[\w\-./]+$/.test(s) && !s.includes('..') && !s.includes('//');

app.post('/api/admin/fila', soAdmin, async (req, res) => {
  try {
    if (!fila) return res.status(503).json({ erro: SEM_GH });
    const itens = Array.isArray(req.body && req.body.itens) ? req.body.itens.slice(0, 40) : [];
    if (!itens.length) return res.status(400).json({ erro: 'Nada para pôr na fila' });
    const lista = [];
    for (const it of itens) {
      if (it && it.tipo === 'novo' && typeof it.pasta === 'string' && it.pasta && it.pasta.length <= 200
          && caminhoOk(it.orig, 'pendentes/') && caminhoOk(it.src, 'media/') && caminhoOk(it.capa, 'media/') && EXTS.has(String(it.ext).toLowerCase()))
        lista.push({ tipo: 'novo', pasta: it.pasta, orig: it.orig, src: it.src, capa: it.capa, ext: String(it.ext).toLowerCase() });
      else if (it && it.tipo === 'atualizar' && caminhoOk(it.src, 'media/')) lista.push({ tipo: 'atualizar', src: it.src, ...(it.semMarca ? { semMarca: true } : {}) });
      else return res.status(400).json({ erro: 'Pedido inválido' });
    }
    let novos = 0;
    for (const j of lista) if (await filaStore.adicionar(j)) novos++;
    fila.cutucar();
    res.json({ ok: true, novos, repetidos: lista.length - novos });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

app.get('/api/admin/fila', soAdmin, async (_req, res) => {
  try { res.json({ configurada: !!fila, r2: !!getR2(), ...(await filaStore.resumo()), atual: fila ? fila.estado() : null }); }
  catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.post('/api/admin/fila/repetir', soAdmin, async (_req, res) => {
  try { if (!fila) return res.status(503).json({ erro: SEM_GH }); await filaStore.repetirErros(); fila.cutucar(); res.json({ ok: true }); }
  catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
// No plano grátis o Render adormece o servidor 15 min depois da última visita, o que cortaria um vídeo a meio.
// Enquanto houver vídeos na fila, o servidor "visita-se" a si próprio de 4 em 4 minutos para ficar acordado.
if (fila && process.env.RENDER_EXTERNAL_URL) {
  setInterval(async () => {
    try { const r = await filaStore.resumo(); if (r.pendentes + r.aProcessar > 0) await fetch(process.env.RENDER_EXTERNAL_URL + '/health'); } catch (_) {}
  }, 4 * 60 * 1000).unref();
}
// O Render desliga o servidor a cada alteração no GitHub: devolve o vídeo em curso à fila para o próximo arranque o retomar
process.on('SIGTERM', async () => { try { if (fila) await fila.parar(); } finally { process.exit(0); } });

app.delete('/api/admin/tickets/:id', soAdmin, async (req, res) => {
  try {
    if (!idOk(req.params.id)) return res.status(404).json({ erro: 'Ticket não encontrado' });
    await Ticket.deleteOne({ _id: req.params.id });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// ---------- Vídeos grandes no Cloudflare R2 (o GitHub só aceita até 100 MB por ficheiro) ----------
// Variáveis no Render: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
// O admin envia o vídeo direto do browser para o R2 com um link temporário (o ficheiro não passa pelo Render).
let r2 = null;
function getR2() {
  if (r2) return r2;
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET } = process.env;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET) return null;
  const { S3Client } = require('@aws-sdk/client-s3');
  r2 = { bucket: R2_BUCKET, s3: new S3Client({ region: 'auto', forcePathStyle: true, endpoint: 'https://' + R2_ACCOUNT_ID + '.r2.cloudflarestorage.com',
    credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY } }) };
  return r2;
}
const MAX_VIDEO = 1.6 * 1024 ** 3; // 1,5 GB com folga (um único envio no R2 aguenta até 5 GiB)
const CHAVE_OK = /^videos\/[a-z0-9-]{1,60}\/[a-z0-9]{6,40}\.[a-z0-9]{2,5}$/;
const semR2 = res => res.status(503).json({ erro: 'O armazenamento R2 ainda não está configurado no Render' });

// Processa vídeos grandes sem os carregar inteiros na memória do Render.
// O original só é apagado depois de a galeria apontar para o vídeo marcado.
async function processarVideoR2(job, github, contexto = {}) {
  const R = getR2();
  if (!R) throw new Error('O armazenamento R2 não está configurado no Render');

  const chaveOriginal = String(job.src || '');
  if (!CHAVE_OK.test(chaveOriginal)) throw new Error('Chave R2 inválida na fila');

  const ext = path.posix.extname(chaveOriginal).slice(1).toLowerCase();
  if (!EXTS.has(ext)) throw new Error('Formato de vídeo não suportado: ' + ext);

  const pastaTmp = await fs.mkdtemp(path.join(require('os').tmpdir(), 'vzd-r2-'));
  const entrada = path.join(pastaTmp, 'original.' + ext);
  const saida = path.join(pastaTmp, 'marcado.mp4');
  const etapa = (texto, frac) => {
    if (contexto.etapa) contexto.etapa(texto, frac);
  };

  let chaveMarcada = null;

  try {
    const { HeadObjectCommand, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } =
      require('@aws-sdk/client-s3');

    etapa('A verificar o vídeo no R2', 0.02);
    const originalInfo = await R.s3.send(new HeadObjectCommand({
      Bucket: R.bucket,
      Key: chaveOriginal
    }));

    if (!originalInfo.ContentLength || originalInfo.ContentLength > MAX_VIDEO) {
      throw new Error('O vídeo original excede o limite de 1,5 GB ou está vazio');
    }

    etapa('A descarregar do R2', 0.05);
    const objeto = await R.s3.send(new GetObjectCommand({
      Bucket: R.bucket,
      Key: chaveOriginal
    }));

    await require('stream/promises').pipeline(
      objeto.Body,
      require('fs').createWriteStream(entrada)
    );

    etapa('A marcar', 0.08);
        const resultadoMarca = await marcarFicheiro(
      entrada,
      ext,
      saida,
      p => contexto.aoMarcar && contexto.aoMarcar(p)
    );

    const ficheiroFinal = resultadoMarca.jaTinha ? entrada : saida;
    const extFinal = resultadoMarca.jaTinha ? ext : 'mp4';

    chaveMarcada = path.posix.dirname(chaveOriginal) + '/' +
      path.posix.basename(chaveOriginal, path.posix.extname(chaveOriginal)) +
      'wm.' + extFinal;

    const infoSaida = await fs.stat(ficheiroFinal);
    if (!infoSaida.size) throw new Error('O vídeo final está vazio');

    etapa('A enviar o vídeo marcado para o R2', 0.91);
    await R.s3.send(new PutObjectCommand({
      Bucket: R.bucket,
      Key: chaveMarcada,
      Body: require('fs').createReadStream(ficheiroFinal),
      ContentLength: infoSaida.size,
      ContentType: extFinal === 'webm' ? 'video/webm' : 'video/mp4'
    }));

    etapa('A atualizar a galeria', 0.96);
    const h = await github.head();
    const dados = await github.raw('site/gallery.json', h.commit);
    if (!dados) throw new Error('Não foi possível encontrar site/gallery.json no GitHub');

    const galeria = JSON.parse(dados.toString('utf8'));
    let encontrado = false;

    for (const p of galeria.pastas || []) {
      for (const item of p.itens || []) {
        if (item.r2 === chaveOriginal) {
          item.r2 = chaveMarcada;
          item.mime = extFinal === 'webm' ? 'video/webm' : 'video/mp4';
          item.tamanho = infoSaida.size;
          encontrado = true;
        }
      }
    }

    if (encontrado) {
      await github.commit({
        parent: h,
        upserts: [{
          path: 'site/gallery.json',
          buf: Buffer.from(JSON.stringify(galeria, null, 2), 'utf8')
        }],
        mensagem: 'Vídeo R2 marcado com marca de água'
      });
    } else {
      // Recuperação segura se o commit da galeria já aconteceu antes de uma falha/repetição.
      const hAtual = await github.head();
      const dadosAtuais = await github.raw('site/gallery.json', hAtual.commit);
      if (!dadosAtuais) throw new Error('Não foi possível confirmar a galeria atualizada');
      const atual = JSON.parse(dadosAtuais.toString('utf8'));
      const jaAtualizado = (atual.pastas || []).some(p =>
        (p.itens || []).some(item => item.r2 === chaveMarcada)
      );
      if (!jaAtualizado) throw new Error('O vídeo original já não está associado a nenhum item da galeria');
    }

    // Só apagar o original depois de confirmar que a galeria já usa a versão marcada.
    await R.s3.send(new DeleteObjectCommand({
      Bucket: R.bucket,
      Key: chaveOriginal
    }));

    return 'Vídeo R2 marcado e publicado';
  } finally {
    await fs.rm(pastaTmp, { recursive: true, force: true }).catch(() => {});
  }
}

app.post('/api/admin/upload-url', soAdmin, async (req, res) => {
  try {
    const R = getR2(); if (!R) return semR2(res);
    const b = req.body || {};
    let tipo = /^video\/[a-z0-9.+-]{2,30}$/i.test(String(b.tipo)) ? String(b.tipo).toLowerCase() : 'video/mp4';
    if (tipo === 'video/quicktime') tipo = 'video/mp4'; // .mov do iPhone toca como mp4
    const tamanho = Number(b.tamanho);
    if (!(tamanho > 0) || tamanho > MAX_VIDEO) return res.status(400).json({ erro: 'Vídeo demasiado grande (máximo 1,5 GB)' });
    const pasta = String(b.pasta || 'geral').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'geral';
    const ext = { 'video/mp4': 'mp4', 'video/webm': 'webm' }[tipo] || 'mp4';
    const key = 'videos/' + pasta + '/' + crypto.randomBytes(8).toString('hex') + '.' + ext;
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
    const url = await getSignedUrl(R.s3, new PutObjectCommand({ Bucket: R.bucket, Key: key, ContentType: tipo }), { expiresIn: 7200 });
    res.json({ key, url, tipo });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// Coloca na fila o vídeo que acabou de ser enviado diretamente para o R2.
app.post('/api/admin/r2-fila', soAdmin, async (req, res) => {
  try {
    if (!fila) return res.status(503).json({ erro: SEM_GH });
    const R = getR2();
    if (!R) return semR2(res);

    const key = String(req.body && req.body.key || '');
    const pasta = String(req.body && req.body.pasta || '');
    if (!CHAVE_OK.test(key) || !pasta || pasta.length > 200) {
      return res.status(400).json({ erro: 'Dados do vídeo inválidos' });
    }

    const { HeadObjectCommand } = require('@aws-sdk/client-s3');
    const info = await R.s3.send(new HeadObjectCommand({
      Bucket: R.bucket,
      Key: key
    }));

    if (!info.ContentLength || info.ContentLength > MAX_VIDEO) {
      return res.status(400).json({ erro: 'Vídeo vazio ou superior a 1,5 GB' });
    }

    const ext = path.posix.extname(key).slice(1).toLowerCase();
    if (!EXTS.has(ext)) return res.status(400).json({ erro: 'Formato de vídeo não suportado' });

    const novo = await filaStore.adicionar({
      tipo: 'r2',
      src: key,
      pasta,
      ext
    });

    fila.cutucar();
    res.json({ ok: true, novo });
  } catch (e) {
    console.error('Fila R2:', e);
    res.status(500).json({ erro: 'Não foi possível adicionar o vídeo à fila' });
  }
});

app.delete('/api/admin/video', soAdmin, async (req, res) => {
  try {
    const R = getR2(); if (!R) return semR2(res);
    const k = String(req.query.k || '');
    if (!CHAVE_OK.test(k)) return res.status(400).json({ erro: 'Chave inválida' });
    const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
    await R.s3.send(new DeleteObjectCommand({ Bucket: R.bucket, Key: k }));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// Visitantes: link temporário (2 h) para ver o vídeo; o bucket continua privado
app.get('/api/video', async (req, res) => {
  try {
    const R = getR2(), k = String(req.query.k || '');
    if (!R || !CHAVE_OK.test(k)) return res.status(404).json({ erro: 'Vídeo não encontrado' });
    if (!(await podeVer(req, k))) return res.status(403).json({ erro: 'Sem acesso' });
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
    const url = await getSignedUrl(R.s3, new GetObjectCommand({ Bucket: R.bucket, Key: k }), { expiresIn: 7200 });
    res.set('Cache-Control', 'no-store').json({ url });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// ---------- Mensagem do dono (aparece no topo do site) ----------
// Uma única mensagem de cada vez. "ate" vazio = fica até o dono a retirar.
const Aviso = mongoose.model('Aviso', new mongoose.Schema({
  _id: String,
  texto: String,
  ate: { type: Date, default: null },
}, { versionKey: false }));
const MAX_MINUTOS = 365 * 24 * 60;

// Devolve a mensagem em vigor. "restaMs" é calculado aqui para não depender do relógio do visitante.
app.get('/api/aviso', async (_req, res) => {
  try {
    const a = await lembrar('aviso', 10000, () => Aviso.findById('dono').lean());
    const resta = a && a.ate ? new Date(a.ate).getTime() - Date.now() : null;
    res.set('Cache-Control', 'no-store');
    if (!a || !a.texto || (resta !== null && resta <= 0)) return res.json({ texto: '' });
    res.json({ texto: a.texto, restaMs: resta });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.post('/api/admin/aviso', soAdmin, async (req, res) => {
  try {
    const b = req.body || {}, texto = limpa(b.texto, 500), minutos = Number(b.minutos);
    if (!texto) return res.status(400).json({ erro: 'Escreve a mensagem' });
    if (!Number.isInteger(minutos) || minutos < 0 || minutos > MAX_MINUTOS) return res.status(400).json({ erro: 'Duração inválida (máximo 365 dias)' });
    const ate = minutos ? new Date(Date.now() + minutos * 60000) : null;
    await Aviso.findOneAndUpdate({ _id: 'dono' }, { $set: { texto, ate } }, { upsert: true });
    memo.delete('aviso');
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.delete('/api/admin/aviso', soAdmin, async (_req, res) => {
  try { await Aviso.deleteOne({ _id: 'dono' }); memo.delete('aviso'); res.json({ ok: true }); }
  catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// JSON inválido ou demasiado grande
app.use('/api', (err, _req, res, _next) => res.status(err.status || 400).json({ erro: 'Pedido inválido' }));

// ---------- Velocidade: miniaturas e cache ----------
// /thumb?src=media/pasta/id.jpg&w=480 devolve a foto reduzida em WebP (guardada em cache).
// Se o "sharp" não estiver instalado ou algo falhar, devolve a foto original.
let sharp = null; try { sharp = require('sharp'); } catch (_) {}
const fsSync = require('fs'), os = require('os');
const SITE = path.join(__dirname, 'site');
const THUMBS = path.join(os.tmpdir(), 'thumbs-galeria');
try { fsSync.mkdirSync(THUMBS, { recursive: true }); } catch (_) {}
const SRC_OK = /^media\/[a-z0-9-]{1,60}\/[a-z0-9]{1,40}(-capa)?\.jpg$/;
const LARGURAS = [240, 320, 480, 800, 1200];
const emCurso = new Map();
async function thumbPronta(src, w) { // devolve o caminho da miniatura (cria-a se ainda não existir) ou null
  const orig = path.join(SITE, src);
  if (!sharp || !fsSync.existsSync(orig)) return null;
  const dest = path.join(THUMBS, crypto.createHash('sha1').update(src + '|' + w).digest('hex') + '.webp');
  if (fsSync.existsSync(dest)) return dest;
  let p = emCurso.get(dest);
  if (!p) {
    const tmp = dest.replace(/\.webp$/, '.tmp.webp');
    p = sharp(orig).rotate().resize({ width: w, withoutEnlargement: true }).webp({ quality: 72 }).toFile(tmp)
      .then(() => fsSync.renameSync(tmp, dest)).finally(() => emCurso.delete(dest));
    emCurso.set(dest, p);
  }
  await p; return dest;
}
app.get('/thumb', async (req, res) => {
  const src = String(req.query.src || ''), w = Number(req.query.w);
  if (!SRC_OK.test(src) || !LARGURAS.includes(w)) return res.status(400).end();
  let capa = false;
  try { capa = await eCapa(src); if (!(capa || await podeVer(req, src))) return res.status(403).end(); } catch (_) { return res.status(403).end(); }
  // as capas já são públicas: o browser pode guardá-las 7 dias; o resto só 2 h e só para quem tem acesso
  const cc = capa ? 'public, max-age=604800' : 'private, max-age=7200';
  const original = () => res.sendFile(path.join(SITE, src), { headers: { 'Cache-Control': cc } }, e => { if (e && !res.headersSent) res.status(404).end(); });
  try {
    const dest = await thumbPronta(src, w);
    if (!dest) return original();
    res.sendFile(dest, { headers: { 'Content-Type': 'image/webp', 'Cache-Control': cc } }, e => { if (e && !res.headersSent) original(); });
  } catch (e) { console.error('thumb:', e.message); original(); }
});
// Ao arrancar, prepara em segundo plano as miniaturas das capas (as 3 primeiras de cada pasta),
// para ninguém ter de esperar que sejam criadas na primeira visita.
async function aquecerCapas() {
  if (!sharp) return;
  try {
    for (const p of await lerPastas()) for (const [k, i] of (p.itens || []).slice(0, 3).entries()) {
      const src = i.tipo === 'video' ? i.capa : i.src;
      if (typeof src === 'string' && SRC_OK.test(src)) await thumbPronta(src, k ? 240 : 480).catch(() => {});
    }
  } catch (_) {}
}

// O site (só a pasta site/ é pública; server.js e package.json nunca são servidos)
// HTML e JSON: o browser confirma sempre (resposta 304 rápida); fotos e vídeos: ficam 7 dias no browser.
// Os vídeos .dat são enviados como video/mp4, para tocarem logo enquanto descarregam (suporta saltar no vídeo).
app.use(express.static(path.join(__dirname, 'site'), {
  extensions: ['html'],
  setHeaders: (res, file) => {
    if (/\.(html|json)$/i.test(file)) res.setHeader('Cache-Control', 'no-cache');
    else if (/[\\/]media[\\/]/.test(file)) {
      res.setHeader('Cache-Control', 'private, max-age=7200');
      if (/\.dat$/i.test(file)) res.setHeader('Content-Type', 'video/mp4');
    } else res.setHeader('Cache-Control', 'public, max-age=3600');
  },
}));
app.use((_req, res) => res.status(404).send('Not Found'));

app.listen(PORT, () => { console.log('A ouvir na porta', PORT); setTimeout(aquecerCapas, 1500); });
mongoose.connect(MONGODB_URI).then(() => { console.log('MongoDB ligado'); filaStore.limparAntigos().catch(() => {}); if (fila) fila.iniciar(); }).catch(e => console.error('Erro no MongoDB:', e.message));
