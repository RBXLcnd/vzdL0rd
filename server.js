// Servidor da galeria: serve o site (pasta site/) e guarda os contadores no MongoDB
// Variáveis de ambiente: MONGODB_URI (obrigatória), PORT (o Render define sozinho)
const express = require('express');
const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs/promises');

const { MONGODB_URI, PORT = 3000 } = process.env;
if (!MONGODB_URI) { console.error('Falta a variável MONGODB_URI'); process.exit(1); }

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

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
app.use('/api', express.json({ limit: '2kb' }));
setInterval(() => { const a = Date.now(); for (const [k, v] of lim) if (a - v.t > 60000) lim.delete(k); }, 60000).unref();

const Contador = mongoose.model('Contador', new mongoose.Schema({
  _id: String,
  n: { type: Number, default: 0 },
}, { versionKey: false }));

const somar = async k => (await Contador.findOneAndUpdate({ _id: k }, { $inc: { n: 1 } }, { upsert: true, new: true }).lean()).n;
const ler = async k => (await Contador.findById(k).lean())?.n || 0;

// Visitas ao site
app.post('/api/visita', async (_req, res) => {
  try { res.json({ total: await somar('visitas') }); }
  catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.get('/api/visitas', async (_req, res) => {
  try { res.json({ total: await ler('visitas') }); }
  catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// Desbloqueios por pasta (só conta pastas que existem no gallery.json)
app.post('/api/desbloqueio', async (req, res) => {
  try {
    const nome = req.body && req.body.pasta;
    if (typeof nome !== 'string' || !nome || nome.length > 200) return res.status(400).json({ erro: 'Pasta inválida' });
    const g = JSON.parse(await fs.readFile(path.join(__dirname, 'site', 'gallery.json'), 'utf8'));
    if (!(g.pastas || []).some(p => p.nome === nome)) return res.status(404).json({ erro: 'Pasta não existe' });
    res.json({ total: await somar('desbloqueio:' + nome) });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});
app.get('/api/desbloqueios', async (_req, res) => {
  try {
    const docs = await Contador.find({ _id: /^desbloqueio:/ }).lean();
    const pastas = {};
    for (const d of docs) pastas[d._id.slice('desbloqueio:'.length)] = d.n;
    res.json({ pastas });
  } catch (e) { console.error(e); res.status(500).json({ erro: 'Falhou' }); }
});

// O site (só a pasta site/ é pública; server.js e package.json nunca são servidos)
app.use(express.static(path.join(__dirname, 'site'), { extensions: ['html'] }));
app.use((_req, res) => res.status(404).send('Not Found'));

app.listen(PORT, () => console.log('A ouvir na porta', PORT));
mongoose.connect(MONGODB_URI).then(() => console.log('MongoDB ligado')).catch(e => console.error('Erro no MongoDB:', e.message));
