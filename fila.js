
// Fila de vídeos: GitHub + Cloudflare R2.
// A fila fica guardada no MongoDB e sobrevive aos reinícios do Render.

const perm = m => Object.assign(new Error(m), { permanente: true });
const MAX_TENT = 5;
const MAX_BYTES = 90 * 1048576;

// Vídeos no Cloudflare R2: o Render não cobra a largura de banda do R2 (nem o R2 cobra a saída),
// enquanto cada vídeo servido pelo Render gasta os 100 GB/mês do plano grátis.
const CHAVE_R2 = /^videos\/[a-z0-9-]{1,60}\/[a-z0-9]{6,40}\.[a-z0-9]{2,5}$/;
const chaveParaR2 = (src, ext) => {
  const m = /^media\/([a-z0-9-]+)\/([a-z0-9]+)\.dat$/.exec(src || '');
  if (!m) return null;
  const k = 'videos/' + m[1] + '/' + m[2] + '.' + ext;
  return CHAVE_R2.test(k) ? k : null;
};
const mimeDe = ext => (ext === 'webm' ? 'video/webm' : 'video/mp4');

function criarFila({
  store,
  gh,
  marcar,
  r2Processar = null,
  r2 = null, // { disponivel(): boolean, enviar(chave, buffer, mime): Promise }
  base = 'site/',
  log = console.log,
  intervalo = 20000
}) {
  let ocupado = false;
  let atual = null;
  let timer = null;
  let parado = false;
  let prog = null;

  const etapa = (texto, frac) => {
    if (prog) {
      prog.etapa = texto;
      prog.frac = frac;
    }
  };

  const aoMarcar = p => {
    if (prog && prog.etapa === 'A marcar') {
      prog.frac = 0.06 + p * 0.84;
    }
  };

  const lerGaleria = async h => {
    const b = await gh.raw(base + 'gallery.json', h.commit);
    if (!b) throw perm('gallery.json não encontrado no GitHub');
    return JSON.parse(b.toString('utf8'));
  };

  const jsonGaleria = g =>
    Buffer.from(JSON.stringify(g, null, 2), 'utf8');

  async function novo(job, h) {
    const g = await lerGaleria(h);
    const pasta = (g.pastas || []).find(p => p.nome === job.pasta);

    etapa('A buscar o original', 0.02);
    const orig = await gh.raw(job.orig, h.commit);

    if (!pasta) {
      const lixo = [];

      if (orig) lixo.push(job.orig);

      if (job.capa && await gh.raw(base + job.capa, h.commit)) {
        lixo.push(base + job.capa);
      }

      if (lixo.length) {
        await gh.commit({
          parent: h,
          apagar: lixo,
          mensagem: 'Limpar vídeo de pasta apagada'
        });
      }

      return 'A pasta já não existe; ficheiros removidos';
    }

    const k1 = chaveParaR2(job.src, 'mp4'), k2 = chaveParaR2(job.src, 'webm');
    const jaCa = (pasta.itens || []).some(i => i.src === job.src || (i.r2 && (i.r2 === k1 || i.r2 === k2)));

    if (!orig) {
      if (jaCa) return 'Já estava publicado';
      throw perm('O original já não está no GitHub (' + job.orig + ')');
    }

    etapa('A marcar', 0.06);
    const r = await marcar(orig, job.ext, aoMarcar);

    etapa('A publicar', 0.92);

    // com R2: o vídeo marcado vai para o R2 (sem limite de 90 MB e sem gastar a largura de banda do Render)
    const extR2 = r.jaTinha && job.ext === 'webm' ? 'webm' : 'mp4';
    const chaveR2 = r2 && r2.disponivel() ? chaveParaR2(job.src, extR2) : null;
    if (chaveR2) {
      etapa('A enviar para o R2', 0.93);
      await r2.enviar(chaveR2, r.buf, mimeDe(extR2));
      if (!jaCa) {
        pasta.itens = pasta.itens || [];
        pasta.itens.push({ tipo: 'video', r2: chaveR2, capa: job.capa, mime: mimeDe(extR2), tamanho: r.buf.length });
      }
      await gh.commit({
        parent: h,
        upserts: [{ path: base + 'gallery.json', buf: jsonGaleria(g) }],
        apagar: [job.orig],
        mensagem: 'Vídeo publicado com marca (R2): ' + chaveR2
      });
      return r.jaTinha ? 'Já tinha marca; publicado no R2' : 'Marcado e publicado no R2';
    }

    if (r.buf.length > MAX_BYTES) {
      throw perm(
        'O vídeo marcado fica com ' +
        (r.buf.length / 1048576).toFixed(0) +
        ' MB (máximo 90 MB)'
      );
    }

    if (!jaCa) {
      pasta.itens = pasta.itens || [];
      pasta.itens.push({
        tipo: 'video',
        src: job.src,
        capa: job.capa,
        mime: 'video/mp4'
      });
    }

    await gh.commit({
      parent: h,
      upserts: [
        { path: base + job.src, buf: r.buf },
        { path: base + 'gallery.json', buf: jsonGaleria(g) }
      ],
      apagar: [job.orig],
      mensagem: 'Vídeo publicado com marca: ' + job.src
    });

    return r.jaTinha ? 'Já tinha marca; publicado' : 'Marcado e publicado';
  }

  async function atualizar(job, h) {
    etapa('A buscar o original', 0.02);

    const f = await gh.raw(base + job.src, h.commit);
    if (!f) return 'O ficheiro já não existe';

    let r;
    if (job.semMarca) r = { buf: f, jaTinha: true }; // o vídeo já traz marca própria: só se move
    else {
      etapa('A marcar', 0.06);
      r = await marcar(f, 'mp4', aoMarcar);
    }

    etapa('A publicar', 0.92);

    // com R2: move o vídeo (marcado, se ainda não estava) para o R2 e tira-o do repositório
    const chaveR2 = r2 && r2.disponivel() ? chaveParaR2(job.src, 'mp4') : null;
    if (chaveR2) {
      etapa('A enviar para o R2', 0.93);
      await r2.enviar(chaveR2, r.buf, 'video/mp4');
      const g2 = await lerGaleria(h);
      let moveu = false;
      for (const p of g2.pastas || []) {
        for (const i of p.itens || []) {
          if (i.src === job.src) {
            delete i.src;
            i.r2 = chaveR2;
            i.mime = 'video/mp4';
            i.tamanho = r.buf.length;
            moveu = true;
          }
        }
      }
      if (!moveu) return 'Já não está na galeria (talvez já movido para o R2)';
      await gh.commit({
        parent: h,
        upserts: [{ path: base + 'gallery.json', buf: jsonGaleria(g2) }],
        apagar: [base + job.src],
        mensagem: 'Vídeo movido para o R2: ' + chaveR2
      });
      return r.jaTinha ? 'Movido para o R2 (já tinha marca)' : 'Marcado e movido para o R2';
    }

    if (r.jaTinha) return 'Já tinha marca';

    if (r.buf.length > MAX_BYTES) {
      throw perm(
        'O vídeo marcado fica com ' +
        (r.buf.length / 1048576).toFixed(0) +
        ' MB (máximo 90 MB)'
      );
    }

    const upserts = [{ path: base + job.src, buf: r.buf }];
    const g = await lerGaleria(h);
    let mudou = false;

    for (const p of g.pastas || []) {
      for (const i of p.itens || []) {
        if (i.src === job.src && i.mime !== 'video/mp4') {
          i.mime = 'video/mp4';
          mudou = true;
        }
      }
    }

    if (mudou) {
      upserts.push({
        path: base + 'gallery.json',
        buf: jsonGaleria(g)
      });
    }

    await gh.commit({
      parent: h,
      upserts,
      mensagem: 'Pôr marca de água em ' + job.src
    });

    return 'Marcado';
  }

  async function processarUm() {
    if (ocupado || parado) return false;

    ocupado = true;

    try {
      const job = await store.reivindicar();
      if (!job) return false;

      atual = job;

      prog = {
        id: String(job._id),
        tipo: job.tipo,
        pasta: job.pasta || '',
        src: job.src,
        etapa: 'A preparar',
        frac: 0,
        desde: Date.now(),
        tentativa: job.tentativas,
        max: MAX_TENT,
        anterior: String(job.erro || '').slice(0, 200)
      };

      try {
        let nota;

        if (job.tipo === 'r2') {
          if (!r2Processar) {
            throw perm('O processamento de vídeos R2 não está configurado');
          }

          nota = await r2Processar(job, {
            etapa,
            aoMarcar
          });
        } else {
          const h = await gh.head();

          if (job.tipo === 'novo') {
            nota = await novo(job, h);
          } else if (job.tipo === 'atualizar') {
            nota = await atualizar(job, h);
          } else {
            throw perm('Tipo de trabalho desconhecido: ' + job.tipo);
          }
        }

        await store.concluir(job._id, nota || '');

        log('[fila] ' + job.tipo + ' ' + job.src + ' -> ' + nota);

      } catch (e) {
        const definitivo = !!e.permanente || job.tentativas >= MAX_TENT;

        log(
          '[fila] falhou ' + job.src + ': ' + e.message +
          (definitivo ? ' (definitivo)' : ' (repete)')
        );

        await store.falhou(
          job._id,
          String(e.message || e).slice(0, 300),
          {
            definitivo,
            espera: 120000 * job.tentativas
          }
        );
      }

      return true;

    } finally {
      atual = null;
      prog = null;
      ocupado = false;
    }
  }

  const ronda = async () => {
    try {
      while (!parado && await processarUm()) {}
    } catch (e) {
      console.error('[fila]', e);
    }
  };

  return {
    processarUm,

    estado() {
      return prog
        ? { ...prog, seg: Math.round((Date.now() - prog.desde) / 1000) }
        : null;
    },

    iniciar() {
      if (!timer) {
        timer = setInterval(ronda, intervalo);
        timer.unref();
        setTimeout(ronda, 3000).unref();
      }
    },

    cutucar() {
      setTimeout(ronda, 500).unref();
    },

    async parar() {
      parado = true;

      if (timer) clearInterval(timer);

      if (atual) {
        await store.devolver(atual._id).catch(() => {});
      }
    }
  };
}

module.exports = { criarFila };
