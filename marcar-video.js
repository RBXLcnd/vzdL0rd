// Põe a marca de água "vzdL0rd" num vídeo (ffmpeg). Usado pelo painel de admin em /api/admin/marcar.
// Usa o ffmpeg do pacote "ffmpeg-static"; se não existir, tenta o "ffmpeg" instalado no sistema.
const { spawn } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

let FFMPEG = 'ffmpeg';
try { FFMPEG = require('ffmpeg-static') || FFMPEG; } catch (_) {}

const TEXTO = 'vzdL0rd';
const ETIQUETA = 'vzdL0rd-wm1';            // fica nos metadados; serve para não marcar duas vezes
const FONTE = path.join(__dirname, 'fontes', 'DejaVuSans-Bold.ttf');
const EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'm4v']);
const LADO_MAX = 1280;                      // lado maior do vídeo final (mais leve e mais rápido)
const TEMPO_MAX = 4 * 60 * 1000;            // desiste ao fim de 4 minutos

const esc = p => p.replace(/\\/g, '/').replace(/:/g, '\\:');

function filtro() {
  const base = `text='${TEXTO}':fontfile='${esc(FONTE)}':fontcolor=white@0.6:shadowcolor=black@0.5:shadowx=2:shadowy=2`;
  const centro = base.replace('white@0.6', 'white@0.22');
  return [
    `scale=w='if(gt(iw,ih),min(${LADO_MAX},iw),-2)':h='if(gt(iw,ih),-2,min(${LADO_MAX},ih))'`,
    `drawtext=${centro}:fontsize=h/6:x=(w-tw)/2:y=(h-th)/2`,
    `drawtext=${base}:fontsize=h/14:x=w/30:y=h/30:enable='lt(mod(t,12),4)'`,
    `drawtext=${base}:fontsize=h/14:x=w-tw-w/30:y=h/30:enable='between(mod(t,12),4,8)'`,
    `drawtext=${base}:fontsize=h/14:x=w-tw-w/30:y=h-th-h/30:enable='gte(mod(t,12),8)'`,
    'format=yuv420p',
  ].join(',');
}

const jaTemMarca = buf => buf.subarray(0, 4 << 20).includes(ETIQUETA);

function correr(args) {
  return new Promise((ok, no) => {
    const p = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    const t = setTimeout(() => { p.kill('SIGKILL'); no(new Error('O ffmpeg demorou demasiado')); }, TEMPO_MAX);
    p.on('error', e => { clearTimeout(t); no(new Error('Não consegui correr o ffmpeg: ' + e.message)); });
    p.on('close', c => { clearTimeout(t); c === 0 ? ok() : no(new Error('ffmpeg falhou: ' + err.trim().split('\n').slice(-3).join(' | '))); });
  });
}

// buf: ficheiro de vídeo original. Devolve { buf, jaTinha }
async function marcar(buf, ext) {
  ext = String(ext || 'mp4').toLowerCase();
  if (!EXTS.has(ext)) throw new Error('Formato de vídeo não suportado: ' + ext);
  if (jaTemMarca(buf)) return { buf, jaTinha: true };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wm-' + crypto.randomBytes(4).toString('hex') + '-'));
  const ent = path.join(dir, 'in.' + ext), sai = path.join(dir, 'out.mp4');
  try {
    await fs.writeFile(ent, buf);
    await correr(['-y', '-loglevel', 'error', '-i', ent,
      '-map', '0:v:0', '-map', '0:a:0?', '-vf', filtro(),
      '-c:v', 'libx264', '-crf', '26', '-preset', 'veryfast',
      '-c:a', 'aac', '-b:a', '128k',
      '-metadata', 'comment=' + ETIQUETA, '-movflags', '+faststart', '-f', 'mp4', sai]);
    return { buf: await fs.readFile(sai), jaTinha: false };
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { marcar, ETIQUETA, EXTS };
