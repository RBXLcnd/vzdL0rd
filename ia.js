// Assistente dos tickets. Perguntas comuns: regras (grátis, sem chave). Resto: Gemini, se existir GEMINI_API_KEY.
const MODELO = process.env.IA_MODELO || 'gemini-3.5-flash-lite';
const norm = s => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

const DESBLOQUEIO = 'Para desbloquear: toque na pasta, veja o vídeo do tutorial e toque em "Entendi, desbloquear a pasta". Desative o adblock e a VPN. Cada pasta só precisa de ser desbloqueada uma vez neste aparelho. Com o VIP (R$ 25, 1 ano) não há anúncios.';
const NAO_SEI = 'Não sei responder a isso. Toque em "Quero falar com um humano" para falar com o suporte.';

// duas palavras iguais, tolerando uma letra errada, a mais ou a menos (só em palavras com 4+ letras)
function parecida(a, b) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (a[i] === b[i]) i++;
  return [[1, 1], [1, 0], [0, 1]].some(([x, y]) => a.slice(i + x) === b.slice(i + y));
}

function porRegras(texto, pastas) {
  const t = ' ' + norm(texto) + ' ';
  if (/ (n|nao) (me )?(desblo|abr|libera)|(segui|fiz|passo a passo).* (n|nao) /.test(t)) return 'Veja o vídeo do tutorial na pasta e siga até ao fim, com o adblock e a VPN desligados. Se mesmo assim não desbloquear, toque em "Quero falar com um humano" e diga em que parte parou.';
  if (/sem pagar|de graca|gratis/.test(t)) return 'Temos tutorial: toque na pasta e veja o vídeo. Para desbloquear sem pagar é só ver os anúncios.';
  if (/^ (eu )?quero( (os )?videos?| (o )?acesso| ver)? $/.test(t)) return 'É só ver os anúncios: toque na pasta que quer e siga o vídeo do tutorial.';
  if (/desblo|dsbloq|destrav|liber[ao]|(como|cm|consigo|da pra|nao) .*\b(abr|abro|aces|acess|entr|ver|vejo)|(pasta|conteudo)s? .*(bloquead|trancad|fechad|nao abre)/.test(t)) return DESBLOQUEIO;
  const ditas = t.trim().split(' ');
  const achadas = pastas.filter(p => {
    const n = norm(p).split(' ');
    return n[0] && ditas.some((_, i) => n.every((w, j) => parecida(w, ditas[i + j] || '')));
  });
  if (achadas.length) return 'Sim, temos: ' + achadas.join(', ') + '. Procure a pasta na página inicial.';
  const m = t.match(/ (?:tem|tens|voces tem|existe|possui) (.+) $/);
  if (m && !/^(como|que|algum problema)\b/.test(m[1])) return 'Não encontrei nenhuma pasta com esse nome. Confirme a escrita ou toque em "Quero falar com um humano".';
  return null;
}

// "mete o XYZ" -> devolve "xyz" (ou null)
function pedidoDe(texto) {
  const m = norm(texto).match(/\b(?:mete|metem|metam|meter|poe|ponham|adiciona|adicionem|adicionar|coloca|coloquem|colocar|bota|botem|botar|posta|postem|postar)\b (?:ai |tambem )?(?:(?:o|a|os|as|um|uma) )?(.+)$/);
  return m ? m[1].replace(/ (por favor|pf|pfv)$/, '').slice(0, 60) : null;
}

async function responder(mensagens, pastas) {
  const ultima = mensagens[mensagens.length - 1].texto;
  const fixa = porRegras(ultima, pastas);
  if (fixa) return fixa;
  const chave = process.env.GEMINI_API_KEY;
  if (!chave) return NAO_SEI;
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODELO}:generateContent`, {
      method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', 'x-goog-api-key': chave },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: `És o assistente automático de suporte de uma galeria. Responde curto, em português, só com estes factos: ${DESBLOQUEIO} Não inventes preços, prazos nem conteúdos. Se não souberes, responde exatamente: ${NAO_SEI}` }] },
        contents: mensagens.slice(-6).map(m => ({ role: m.de === 'user' ? 'user' : 'model', parts: [{ text: m.texto }] })),
      }),
    });
    if (!r.ok) throw new Error('Gemini ' + r.status);
    const j = await r.json();
    return j.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim().slice(0, 2000) || NAO_SEI;
  } catch (e) { console.error('IA:', e.message); return NAO_SEI; }
}
module.exports = { responder, porRegras, pedidoDe };
