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
// Nomes das pastas do gallery.json (lidos do disco no máximo de 30 em 30 s)
let pastasCache = { t: 0, nomes: new Set() };
async function nomesPastas() {
  if (Date.now() - pastasCache.t < 30000) return pastasCache.nomes;
  const g = JSON.parse(await fs.readFile(path.join(__dirname, 'site', 'gallery.json'), 'utf8'));
  pastasCache = { t: Date.now(), nomes: new Set((g.pastas || []).map(p => p.nome)) };
  return pastasCache.nomes;
}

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
  mensagens: [{ _id: false, de: String, texto: String, t: { type: Date, default: Date.now } }],
}, { timestamps: { createdAt: 'criado', updatedAt: 'atualizado' }, versionKey: false }));

const limpa = (v, max) => typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, max) : '';
const idOk = id => mongoose.isValidObjectId(id) && /^[0-9a-f]{24}$/i.test(String(id));
const vista = t => ({
  id: String(t._id), assunto: t.assunto, nome: t.nome, estado: t.estado, criado: t.criado, atualizado: t.atualizado,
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
    const t = await Ticket.create({ tokenHash: sha(token), assunto, nome, mensagens: [{ de: 'user', texto }] });
    e.n++; criacoes.set(ip, e);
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
      { $push: { mensagens: { de: 'user', texto, t: new Date() } }, $set: { naoLidoAdmin: true } },
      { new: true }).lean();
    if (!r) return res.status(409).json({ erro: 'Não foi possível enviar (ticket fechado ou com demasiadas mensagens)' });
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
  falhas.delete(ip); next();
}

app.get('/api/admin/tickets', soAdmin, async (_req, res) => {
  try {
    const l = await Ticket.find({}, { tokenHash: 0, mensagens: { $slice: -1 } }).sort({ atualizado: -1 }).limit(200).lean();
    res.json(l.map(t => { const m = (t.mensagens || [])[0]; return {
      id: String(t._id), assunto: t.assunto, nome: t.nome, estado: t.estado, naoLido: !!t.naoLidoAdmin,
      atualizado: t.atualizado, ultima: m ? { de: m.de, texto: String(m.texto).slice(0, 90) } : null }; }));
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
      { $push: { mensagens: { de: 'admin', texto, t: new Date() } }, $set: { naoLidoUser: true, naoLidoAdmin: false } },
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

// ----- Fila de vídeos (marca de água em segundo plano) -----
// O painel põe o original no GitHub (pasta pendentes/) e regista aqui o trabalho. O servidor vai buscá-lo,
// marca-o e publica-o, mesmo com o painel fechado. Também serve para marcar vídeos já publicados.
// Variáveis no Render: GITHUB_TOKEN (Contents: Read and write), GITHUB_REPO (utilizador/nome), GITHUB_BRANCH (opcional, main)
const { criarGithub } = require('./github');
const { criarFila } = require('./fila');
const criarStoreMongo = require('./fila-mongo');
const { marcar, EXTS } = require('./marcar-video');
const { GITHUB_TOKEN, GITHUB_REPO, GITHUB_BRANCH = 'main' } = process.env;
const filaStore = criarStoreMongo(mongoose);
const fila = (GITHUB_TOKEN && GITHUB_REPO)
  ? criarFila({ store: filaStore, gh: criarGithub({ repo: GITHUB_REPO, token: GITHUB_TOKEN, branch: GITHUB_BRANCH }), marcar, base: 'site/' })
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
      else if (it && it.tipo === 'atualizar' && caminhoOk(it.src, 'media/')) lista.push({ tipo: 'atualizar', src: it.src });
      else return res.status(400).json({ erro: 'Pedido inválido' });
    }
    let novos = 0;
    for (const j of lista) if (await filaStore.adicionar(j)) novos++;
    fila.cutucar();
    res.json({ ok: true, novos, repetidos: lista.length - novos });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.get('/api/admin/fila', soAdmin, async (_req, res) => {
  try { res.json({ configurada: !!fila, ...(await filaStore.resumo()), atual: fila ? fila.estado() : null }); }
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

// JSON inválido ou demasiado grande
app.use('/api', (err, _req, res, _next) => res.status(err.status || 400).json({ erro: 'Pedido inválido' }));

// O site (só a pasta site/ é pública; server.js e package.json nunca são servidos)
// HTML e JSON: o browser confirma sempre (resposta 304 rápida); fotos e vídeos: ficam 7 dias no browser.
// Os vídeos .dat são enviados como video/mp4, para tocarem logo enquanto descarregam (suporta saltar no vídeo).
app.use(express.static(path.join(__dirname, 'site'), {
  extensions: ['html'],
  setHeaders: (res, file) => {
    if (/\.(html|json)$/i.test(file)) res.setHeader('Cache-Control', 'no-cache');
    else if (/[\\/]media[\\/]/.test(file)) {
      res.setHeader('Cache-Control', 'public, max-age=604800');
      if (/\.dat$/i.test(file)) res.setHeader('Content-Type', 'video/mp4');
    } else res.setHeader('Cache-Control', 'public, max-age=3600');
  },
}));
app.use((_req, res) => res.status(404).send('Not Found'));

app.listen(PORT, () => console.log('A ouvir na porta', PORT));
mongoose.connect(MONGODB_URI).then(() => { console.log('MongoDB ligado'); filaStore.limparAntigos().catch(() => {}); if (fila) fila.iniciar(); }).catch(e => console.error('Erro no MongoDB:', e.message));
