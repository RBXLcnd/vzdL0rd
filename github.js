// Fala com o GitHub (API "Git Data") para ler ficheiros e fazer UM commit com vários ficheiros.
// Usa sempre o commit lido no início como "pai": se alguém mexeu entretanto, o GitHub recusa (422) e o trabalho repete-se.
const API = process.env.GITHUB_API || 'https://api.github.com';

function criarGithub({ repo, token, branch = 'main' }) {
  async function req(met, url, corpo, aceita) {
    const r = await fetch(API + '/repos/' + repo + url, {
      method: met,
      headers: { Authorization: 'Bearer ' + token, Accept: aceita || 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'galeria-fila', 'X-GitHub-Api-Version': '2022-11-28' },
      body: corpo ? JSON.stringify(corpo) : undefined,
    });
    if (aceita && aceita.includes('raw')) {
      if (r.status === 404) return null;
      if (!r.ok) throw Object.assign(new Error('GitHub ' + r.status + ' ao ler ' + url), { status: r.status });
      return Buffer.from(await r.arrayBuffer());
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error('GitHub ' + r.status + ': ' + (j.message || url)), { status: r.status });
    return j;
  }
  const enc = p => p.split('/').map(encodeURIComponent).join('/');

  return {
    // commit atual do ramo e a sua árvore
    async head() {
      const ref = await req('GET', '/git/ref/heads/' + encodeURIComponent(branch));
      const c = await req('GET', '/git/commits/' + ref.object.sha);
      return { commit: ref.object.sha, tree: c.tree.sha };
    },
    // conteúdo de um ficheiro nesse commit (Buffer) ou null se não existir
    raw(path, commit) { return req('GET', '/contents/' + enc(path) + '?ref=' + commit, null, 'application/vnd.github.raw'); },
    // upserts: [{path, buf}], apagar: [path]
    async commit({ parent, upserts = [], apagar = [], mensagem }) {
      const tree = [];
      for (const u of upserts) {
        const b = await req('POST', '/git/blobs', { content: u.buf.toString('base64'), encoding: 'base64' });
        tree.push({ path: u.path, mode: '100644', type: 'blob', sha: b.sha });
      }
      for (const p of apagar) tree.push({ path: p, mode: '100644', type: 'blob', sha: null });
      const t = await req('POST', '/git/trees', { base_tree: parent.tree, tree });
      const c = await req('POST', '/git/commits', { message: mensagem, tree: t.sha, parents: [parent.commit] });
      await req('PATCH', '/git/refs/heads/' + encodeURIComponent(branch), { sha: c.sha, force: false });
      return c.sha;
    },
  };
}
module.exports = { criarGithub };
