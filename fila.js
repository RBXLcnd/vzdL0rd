// Fila de vídeos: vai buscar o original ao GitHub, põe a marca, e publica (tudo num só commit).
// "store" guarda a fila (MongoDB); "gh" fala com o GitHub; "marcar" é o ffmpeg.
const perm = m => Object.assign(new Error(m), { permanente: true });
const MAX_TENT = 5;
const MAX_BYTES = 90 * 1048576;

function criarFila({ store, gh, marcar, base = 'site/', log = console.log, intervalo = 20000 }) {
  let ocupado = false, atual = null, timer = null, parado = false;

  const lerGaleria = async (h) => {
    const b = await gh.raw(base + 'gallery.json', h.commit);
    if (!b) throw perm('gallery.json não encontrado no GitHub');
    return JSON.parse(b.toString('utf8'));
  };
  const jsonGaleria = g => Buffer.from(JSON.stringify(g, null, 2), 'utf8');

  async function novo(job, h) {
    const g = await lerGaleria(h);
    const pasta = (g.pastas || []).find(p => p.nome === job.pasta);
    const orig = await gh.raw(job.orig, h.commit);
    if (!pasta) {  // a pasta foi apagada entretanto: limpa o que sobrou
      const lixo = [];
      if (orig) lixo.push(job.orig);
      if (job.capa && await gh.raw(base + job.capa, h.commit)) lixo.push(base + job.capa);
      if (lixo.length) await gh.commit({ parent: h, apagar: lixo, mensagem: 'Limpar vídeo de pasta apagada' });
      return 'A pasta já não existe; ficheiros removidos';
    }
    const jaCa = pasta.itens.some(i => i.src === job.src);
    if (!orig) { if (jaCa) return 'Já estava publicado'; throw perm('O original já não está no GitHub (' + job.orig + ')'); }
    const r = await marcar(orig, job.ext);
    if (r.buf.length > MAX_BYTES) throw perm('O vídeo marcado fica com ' + (r.buf.length / 1048576).toFixed(0) + ' MB (máximo 90 MB)');
    if (!jaCa) (pasta.itens = pasta.itens || []).push({ tipo: 'video', src: job.src, capa: job.capa, mime: 'video/mp4' });
    await gh.commit({
      parent: h,
      upserts: [{ path: base + job.src, buf: r.buf }, { path: base + 'gallery.json', buf: jsonGaleria(g) }],
      apagar: [job.orig],
      mensagem: 'Vídeo publicado com marca: ' + job.src,
    });
    return r.jaTinha ? 'Já tinha marca; publicado' : 'Marcado e publicado';
  }

  async function atualizar(job, h) {
    const f = await gh.raw(base + job.src, h.commit);
    if (!f) return 'O ficheiro já não existe';
    const r = await marcar(f, 'mp4');   // o ffmpeg reconhece o formato pelo conteúdo
    if (r.jaTinha) return 'Já tinha marca';
    if (r.buf.length > MAX_BYTES) throw perm('O vídeo marcado fica com ' + (r.buf.length / 1048576).toFixed(0) + ' MB (máximo 90 MB)');
    const upserts = [{ path: base + job.src, buf: r.buf }];
    const g = await lerGaleria(h);
    let mudou = false;
    for (const p of g.pastas || []) for (const i of p.itens || []) if (i.src === job.src && i.mime !== 'video/mp4') { i.mime = 'video/mp4'; mudou = true; }
    if (mudou) upserts.push({ path: base + 'gallery.json', buf: jsonGaleria(g) });
    await gh.commit({ parent: h, upserts, mensagem: 'Pôr marca de água em ' + job.src });
    return 'Marcado';
  }

  async function processarUm() {
    if (ocupado || parado) return false;
    ocupado = true;
    try {
      const job = await store.reivindicar();
      if (!job) return false;
      atual = job;
      try {
        const nota = await (job.tipo === 'novo' ? novo : atualizar)(job, await gh.head());
        await store.concluir(job._id, nota || '');
        log('[fila] ' + job.tipo + ' ' + job.src + ' -> ' + nota);
      } catch (e) {
        const definitivo = !!e.permanente || job.tentativas >= MAX_TENT;
        log('[fila] falhou ' + job.src + ': ' + e.message + (definitivo ? ' (definitivo)' : ' (repete)'));
        await store.falhou(job._id, String(e.message || e).slice(0, 300), { definitivo, espera: 120000 * job.tentativas });
      }
      return true;
    } finally { atual = null; ocupado = false; }
  }

  const ronda = async () => { try { while (!parado && await processarUm()); } catch (e) { console.error('[fila]', e); } };
  return {
    processarUm,
    iniciar() { if (!timer) { timer = setInterval(ronda, intervalo); timer.unref(); setTimeout(ronda, 3000).unref(); } },
    cutucar() { setTimeout(ronda, 500).unref(); },
    // ao desligar (o Render reinicia a cada alteração): devolve o trabalho em curso à fila, sem gastar uma tentativa
    async parar() { parado = true; if (timer) clearInterval(timer); if (atual) await store.devolver(atual._id).catch(() => {}); },
  };
}
module.exports = { criarFila };
