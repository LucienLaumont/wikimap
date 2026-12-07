// Worker WikiMap : sert le site statique, et un compteur de visites public.
//   POST /api/visit  compte une visite et renvoie le total   → { "visits": 1234 }
//   GET  /api/visit  renvoie le total sans compter
// Le compteur est un seul nombre (table counter de la base D1, voir worker/schema.sql) : aucune
// donnée sur les visiteurs (ni adresse IP, ni cookie, ni identifiant) n'est enregistrée.
//
// Adresse : https://panoramap.dev/wikimap/ (route du Worker, voir wrangler.jsonc). Le Worker reçoit l'adresse
// complète et retire le préfixe /wikimap avant de servir les fichiers de site/ ; sans préfixe (aperçu local,
// workers.dev), le site est servi à la racine. L'ancienne adresse wikimap.dev redirige vers la nouvelle.
//
// Aperçu privé : tant que le secret SITE_PASSWORD existe, tout le site demande un mot de passe
// (authentification HTTP du navigateur, identifiant libre). Pour ouvrir le site au public :
//   npx wrangler secret delete SITE_PASSWORD

// Pages, scripts, styles et données : revalidés à chaque visite (réponse « inchangé » sans contenu
// quand rien n'a bougé). Sans ça, un navigateur peut garder un ancien fichier et le mélanger aux
// nouveaux après une mise à jour (ancien map.css avec nouveau map.js : carte vide).
const REVALIDATE = /(\/|\.html|\.js|\.css|\.json)$/;
async function asset(request, env, prefix) {
  const res = await env.ASSETS.fetch(request);
  const loc = res.headers.get('location');
  const fixLoc = prefix && loc && loc.startsWith('/'); // redirection interne des fichiers statiques : garder le préfixe
  if (!fixLoc && !REVALIDATE.test(new URL(request.url).pathname)) return res;
  const out = new Response(res.body, res);
  if (fixLoc) out.headers.set('location', prefix + loc);
  if (REVALIDATE.test(new URL(request.url).pathname)) out.headers.set('cache-control', 'no-cache');
  return out;
}

const PREFIX = '/wikimap';
const HOME = 'https://panoramap.dev/wikimap/';
const OLD_HOSTS = new Set(['wikimap.dev', 'www.wikimap.dev']);

const enc = new TextEncoder();
function authorized(request, password) {
  const m = /^Basic (.+)$/.exec(request.headers.get('authorization') || '');
  if (!m) return false;
  let given = '';
  try { given = atob(m[1]).split(':').slice(1).join(':'); } catch (e) { return false; }
  const a = enc.encode(given), b = enc.encode(password);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

export default {
  async fetch(request, env) {
    let url = new URL(request.url);
    // ancienne adresse : redirection permanente, chemin et paramètres compris
    if (OLD_HOSTS.has(url.hostname)) return Response.redirect(HOME + url.pathname.slice(1) + url.search, 301);
    // /wikimap sans barre finale : les chemins relatifs de la page en ont besoin
    if (url.pathname === PREFIX) return Response.redirect(url.origin + PREFIX + '/' + url.search, 301);
    let prefix = '';
    if (url.pathname.startsWith(PREFIX + '/')) {
      prefix = PREFIX;
      url = new URL(url);
      url.pathname = url.pathname.slice(PREFIX.length);
      request = new Request(url, request);
    }
    if (env.SITE_PASSWORD && !authorized(request, env.SITE_PASSWORD)) {
      return new Response('Aperçu privé de WikiMap : identifiant et mot de passe requis.', {
        status: 401,
        headers: { 'www-authenticate': 'Basic realm="WikiMap (aperçu privé)", charset="UTF-8"', 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    if (url.pathname !== '/api/visit') return asset(request, env, prefix);
    const json = (body, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
    try {
      if (request.method === 'POST') {
        const row = await env.DB.prepare("update counter set n = n + 1 where id = 'visits' returning n").first();
        return json({ visits: row ? row.n : 0 });
      }
      if (request.method === 'GET') {
        const row = await env.DB.prepare("select n from counter where id = 'visits'").first();
        return json({ visits: row ? row.n : 0 });
      }
      return json({ error: 'méthode non prise en charge' }, 405);
    } catch (e) {
      return json({ error: 'compteur indisponible' }, 503);
    }
  },
};
