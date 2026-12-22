
// Põe a marca de água "vzdL0rd" num vídeo (ffmpeg).
// Suporta Buffer (fila antiga) e ficheiros no disco (vídeos grandes do R2).
const { spawn } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

let FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
if (!process.env.FFMPEG_PATH) {
  try { FFMPEG = require('ffmpeg-static') || FFMPEG; } catch (_) {}
}

const TEXTO = 'vzdL0rd';
const ETIQUETA = 'vzdL0rd-wm1';
const FONTE = path.join(__dirname, 'fontes', 'DejaVuSans-Bold.ttf');
const EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'm4v']);

const LADO_MAX = +process.env.WM_LADO_MAX || 1280;
const PRESET = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium'].includes(process.env.WM_PRESET)
  ? process.env.WM_PRESET : 'veryfast';
const PARADO_MAX = +process.env.WM_STALL_MS || 3 * 60 * 1000;
const TEMPO_MAX = +process.env.WM_MAX_MS || 45 * 60 * 1000;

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

async function ficheiroJaTemMarca(ficheiro) {
  const h = await fs.open(ficheiro, 'r');
  try {
    const b = Buffer.alloc(4 << 20);
    const { bytesRead } = await h.read(b, 0, b.length, 0);
    return jaTemMarca(b.subarray(0, bytesRead));
  } finally {
    await h.close();
  }
}

function duracao(ficheiro) {
  return new Promise(ok => {
    const p = spawn(FFMPEG, ['-hide_banner', '-i', ficheiro], {
      stdio: ['ignore', 'ignore', 'pipe']
    });

    let err = '';
    p.stderr.on('data', d => { err = (err + d).slice(0, 8000); });

    const t = setTimeout(() => {
      p.kill('SIGKILL');
      ok(null);
    }, 15000);

    p.on('error', () => {
      clearTimeout(t);
      ok(null);
    });

    p.on('close', () => {
      clearTimeout(t);
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
      const seg = m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : 0;
      ok(seg > 0 ? seg : null);
    });
  });
}

function correr(args, onp, dur) {
  return new Promise((ok, no) => {
    const p = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });

    let err = '', resto = '', maxUs = 0, fim = false;
    const inicio = Date.now();
    let ultimoAvanco = inicio;

    p.stderr.on('data', d => { err = (err + d).slice(-2000); });

    p.stdout.on('data', d => {
      resto += d;
      const linhas = resto.split('\n');
      resto = linhas.pop();

      for (const l of linhas) {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(l);
        if (!m) continue;

        const us = +m[1];
        if (us > maxUs) {
          maxUs = us;
          ultimoAvanco = Date.now();
        }

        if (onp && dur) {
          onp(Math.max(0, Math.min(0.99, (us / 1e6) / dur)));
        }
      }
    });

    const acabar = (f, v) => {
      if (fim) return;
      fim = true;
      clearInterval(vig);
      f(v);
    };

    const matar = msg => {
      p.kill('SIGKILL');
      acabar(no, new Error(msg));
    };

    const vig = setInterval(() => {
      const a = Date.now();

      if (a - ultimoAvanco > PARADO_MAX) {
        matar('O ffmpeg ficou parado há ' +
          Math.round((a - ultimoAvanco) / 1000) + ' s');
      } else if (a - inicio > TEMPO_MAX) {
        matar('O ffmpeg demorou mais de ' +
          Math.round(TEMPO_MAX / 60000) + ' minutos');
      }
    }, Math.max(200, Math.min(5000, Math.floor(PARADO_MAX / 4))));

    p.on('error', e => {
      acabar(no, new Error('Não consegui correr o ffmpeg: ' + e.message));
    });

    p.on('close', c => {
      if (c === 0) acabar(ok);
      else acabar(no, new Error(
        'ffmpeg falhou: ' + err.trim().split('\n').slice(-3).join(' | ')
      ));
    });
  });
}

// Processa um ficheiro já existente no disco.
// O ficheiro de saída será sempre MP4.
async function marcarFicheiro(entrada, ext, saida, onp) {
  ext = String(ext || 'mp4').toLowerCase();

  if (!EXTS.has(ext)) {
    throw new Error('Formato de vídeo não suportado: ' + ext);
  }

  if (await ficheiroJaTemMarca(entrada)) {
    return { ficheiro: entrada, jaTinha: true };
  }

  const dur = onp ? await duracao(entrada) : null;

  await correr([
    '-y',
    '-loglevel', 'error',
    '-nostats',
    '-progress', 'pipe:1',
    '-i', entrada,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-vf', filtro(),
    '-c:v', 'libx264',
    '-crf', '26',
    '-preset', PRESET,
    '-c:a', 'aac',
    '-b:a', '128k',
    '-metadata', 'comment=' + ETIQUETA,
    '-movflags', '+faststart',
    '-f', 'mp4',
    saida
  ], onp, dur);

  if (onp) onp(1);

  return { ficheiro: saida, jaTinha: false };
}

// Compatibilidade com a fila antiga, que recebe Buffer.
async function marcar(buf, ext, onp) {
  ext = String(ext || 'mp4').toLowerCase();

  if (!EXTS.has(ext)) {
    throw new Error('Formato de vídeo não suportado: ' + ext);
  }

  if (jaTemMarca(buf)) {
    return { buf, jaTinha: true };
  }

  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'wm-' + crypto.randomBytes(4).toString('hex') + '-')
  );

  const ent = path.join(dir, 'in.' + ext);
  const sai = path.join(dir, 'out.mp4');

  try {
    await fs.writeFile(ent, buf);
    await marcarFicheiro(ent, ext, sai, onp);

    return {
      buf: await fs.readFile(sai),
      jaTinha: false
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  marcar,
  marcarFicheiro,
  ETIQUETA,
  EXTS
};
