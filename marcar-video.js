// Põe a marca de água "vzdL0rd" num vídeo (ffmpeg). Usado pelo painel de admin em /api/admin/marcar.
// Usa o ffmpeg do pacote "ffmpeg-static"; se não existir, tenta o "ffmpeg" instalado no sistema.
const { spawn } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

let FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
if (!process.env.FFMPEG_PATH) { try { FFMPEG = require('ffmpeg-static') || FFMPEG; } catch (_) {} }

const TEXTO = 'vzdL0rd';
const ETIQUETA = 'vzdL0rd-wm1';            // fica nos metadados; serve para não marcar duas vezes
const FONTE = path.join(__dirname, 'fontes', 'DejaVuSans-Bold.ttf');
const EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'm4v']);
// Ajustáveis pelas variáveis do Render, sem mexer no código:
const LADO_MAX = +process.env.WM_LADO_MAX || 1280;                 // lado maior do vídeo final (mais pequeno = muito mais rápido; ex.: 854)
const PRESET = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium'].includes(process.env.WM_PRESET) ? process.env.WM_PRESET : 'veryfast';
const PARADO_MAX = +process.env.WM_STALL_MS || 3 * 60 * 1000;      // desiste se o ffmpeg ficar tanto tempo SEM avançar
const TEMPO_MAX = +process.env.WM_MAX_MS || 45 * 60 * 1000;        // e, de qualquer forma, ao fim deste tempo total

const esc = p => p.replace(/\\/g, '/').replace(/:/g, '\\:');

function filtro() {
  const base = `text='${TEXTO}':fontfile='${esc(FONTE)}':fontcolor=white@0.6:shadowcolor=black@0.5:shadowx=2:shadowy=2`;
  const centro = base.replace('white@0.6', 'white@0.22');
  return [
    `scale=w='if(gt(iw,ih),min(${LADO_MAX},iw),-2)':h='if(gt(iw,ih),-2,min(${LADO_MAX},ih))'`,
    `drawtext=${centro}:fontsize=min(h/6\\,w/6.5):x=(w-tw)/2:y=(h-th)/2`,
    `drawtext=${base}:fontsize=min(h/14\\,w/10):x=w/30:y=h/30:enable='lt(mod(t,12),4)'`,
    `drawtext=${base}:fontsize=min(h/14\\,w/10):x=w-tw-w/30:y=h/30:enable='between(mod(t,12),4,8)'`,
    `drawtext=${base}:fontsize=min(h/14\\,w/10):x=w-tw-w/30:y=h-th-h/30:enable='gte(mod(t,12),8)'`,
    'format=yuv420p',
  ].join(',');
}

const jaTemMarca = buf => buf.subarray(0, 4 << 20).includes(ETIQUETA);

// Duração do vídeo em segundos (o ffmpeg escreve-a ao abrir o ficheiro); null se não conseguir saber.
function duracao(ficheiro) {
  return new Promise(ok => {
    const p = spawn(FFMPEG, ['-hide_banner', '-i', ficheiro], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', d => { err = (err + d).slice(0, 8000); });
    const t = setTimeout(() => { p.kill('SIGKILL'); ok(null); }, 15000);
    p.on('error', () => { clearTimeout(t); ok(null); });
    p.on('close', () => {
      clearTimeout(t);
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
      const seg = m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : 0;
      ok(seg > 0 ? seg : null);
    });
  });
}

// onp(fração 0..1) é chamado enquanto o ffmpeg trabalha; dur = duração do vídeo em segundos (ou null).
// Um vídeo lento mas a avançar acaba sempre; só se desiste se o ffmpeg ficar PARADO (ou passar o tempo total máximo).
function correr(args, onp, dur) {
  return new Promise((ok, no) => {
    const p = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '', resto = '', maxUs = 0, fim = false;
    const inicio = Date.now();
    let ultimoAvanco = inicio;
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    p.stdout.on('data', d => {
      resto += d;
      const linhas = resto.split('\n'); resto = linhas.pop();
      for (const l of linhas) {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(l);   // (o "ms" do ffmpeg está, na verdade, em microssegundos)
        if (!m) continue;
        const us = +m[1];
        if (us > maxUs) { maxUs = us; ultimoAvanco = Date.now(); }   // só conta se o vídeo AVANÇOU
        if (onp && dur) onp(Math.max(0, Math.min(0.99, (us / 1e6) / dur)));
      }
    });
    const acabar = (f, v) => { if (fim) return; fim = true; clearInterval(vig); f(v); };
    const matar = msg => { p.kill('SIGKILL'); acabar(no, new Error(msg)); };
    const vig = setInterval(() => {
      const a = Date.now();
      if (a - ultimoAvanco > PARADO_MAX) matar('O ffmpeg ficou parado há ' + Math.round((a - ultimoAvanco) / 1000) + ' s (' + Math.round(maxUs / 1e6) + ' s do vídeo feitos)');
      else if (a - inicio > TEMPO_MAX) matar('O ffmpeg demorou mais de ' + Math.round(TEMPO_MAX / 60000) + ' minutos');
    }, Math.max(200, Math.min(5000, Math.floor(PARADO_MAX / 4))));
    p.on('error', e => acabar(no, new Error('Não consegui correr o ffmpeg: ' + e.message)));
    p.on('close', c => c === 0 ? acabar(ok) : acabar(no, new Error('ffmpeg falhou: ' + err.trim().split('\n').slice(-3).join(' | '))));
  });
}

// buf: ficheiro de vídeo original. Devolve { buf, jaTinha }.  onp(0..1) = progresso (opcional)
async function marcar(buf, ext, onp) {
  ext = String(ext || 'mp4').toLowerCase();
  if (!EXTS.has(ext)) throw new Error('Formato de vídeo não suportado: ' + ext);
  if (jaTemMarca(buf)) return { buf, jaTinha: true };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wm-' + crypto.randomBytes(4).toString('hex') + '-'));
  const ent = path.join(dir, 'in.' + ext), sai = path.join(dir, 'out.mp4');
  try {
    await fs.writeFile(ent, buf);
    const dur = onp ? await duracao(ent) : null;
    await correr(['-y', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-i', ent,
      '-map', '0:v:0', '-map', '0:a:0?', '-vf', filtro(),
      '-c:v', 'libx264', '-crf', '26', '-preset', PRESET,
      '-c:a', 'aac', '-b:a', '128k',
      '-metadata', 'comment=' + ETIQUETA, '-movflags', '+faststart', '-f', 'mp4', sai], onp, dur);
    return { buf: await fs.readFile(sai), jaTinha: false };
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Versão para ficheiros grandes: lê a entrada do disco e escreve o resultado em `saida`, sem carregar o vídeo na memória.
// Devolve { jaTinha }: se for true, o vídeo já tinha marca e `saida` NÃO foi criado (usar a entrada).
async function marcarFicheiro(entrada, ext, saida, onp) {
  ext = String(ext || 'mp4').toLowerCase();
  if (!EXTS.has(ext)) throw new Error('Formato de vídeo não suportado: ' + ext);
  const fh = await fs.open(entrada, 'r');
  try {
    const b = Buffer.alloc(4 << 20);
    const { bytesRead } = await fh.read(b, 0, b.length, 0);
    if (b.subarray(0, bytesRead).includes(ETIQUETA)) return { jaTinha: true };
  } finally { await fh.close(); }
  const dur = onp ? await duracao(entrada) : null;
  await correr(['-y', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-i', entrada,
    '-map', '0:v:0', '-map', '0:a:0?', '-vf', filtro(),
    '-c:v', 'libx264', '-crf', '26', '-preset', PRESET,
    '-c:a', 'aac', '-b:a', '128k',
    '-metadata', 'comment=' + ETIQUETA, '-movflags', '+faststart', '-f', 'mp4', saida], onp, dur);
  return { jaTinha: false };
}

module.exports = { marcar, marcarFicheiro, ETIQUETA, EXTS };
