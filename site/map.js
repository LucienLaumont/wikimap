// WikiMap — visionneuse de la carte des co-achats (données : data/graph.json, produit par
// pipeline/graph.py puis pipeline/layout.mjs). Carte dessinée en WebGL 2 (render-gl.js), étiquettes et
// mise en avant en Canvas 2D ; sans WebGL 2, tout est dessiné en Canvas 2D (drawScene).
// Interface commune aux cartes PanoraMap, reprise de DeezerMap : zoom par niveaux (familles, groupes, cartes),
// plaques de nom en pilule, et sur téléphone, feuilles du bas qu'on fait glisser.
(() => {
  const RARITIES = ['L', 'UR', 'SR', 'R', 'PC', 'C'];
  const SMALL = 5; // groupes plus petits : gris, sans nom ni zone sur la carte
  const NARROW = 640;
  const CURVE = 0.18; // courbure des liens : décalage du milieu, en part de leur longueur
  const ZONE_RES = 0.5; // résolution du calque des zones de groupe, en pixels par point d'écran (taches floues)
  // Trois calques superposés : fond et grille (Canvas 2D) ; la carte (liens, zones, cartes), en WebGL ;
  // l'écran (#map), qui reçoit les gestes et porte étiquettes, survol et sélection. Survoler une carte ne
  // redessine que l'écran. Sans WebGL 2, la carte est dessinée en Canvas 2D sur sceneLayer puis recopiée.
  const canvas = document.getElementById('map'), screen = canvas.getContext('2d');
  const gridCanvas = document.createElement('canvas'), gridCtx = gridCanvas.getContext('2d'), glCanvas = document.createElement('canvas');
  // placés ici plutôt que dans map.css : un ancien map.css gardé en cache les laisserait hors de la vue
  for (const c of [gridCanvas, glCanvas]) Object.assign(c.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', pointerEvents: 'none' });
  canvas.before(gridCanvas, glCanvas);
  const glr = window.WikiGL ? WikiGL.create(glCanvas) : null;
  let useGL = !!glr;
  if (!useGL) glCanvas.remove();
  // toute erreur de la carte graphique (pilote exotique, contexte perdu) : on passe en Canvas 2D plutôt que
  // d'afficher une carte vide
  function glFail(e) { console.warn('WebGL, passage en Canvas 2D :', e && e.message || e); useGL = false; glCanvas.remove(); dirty = true; }
  let sceneLayer = document.createElement('canvas'), backLayer = document.createElement('canvas');
  const $ = (id) => document.getElementById(id);
  // séparateur de milliers : espace insécable ordinaire, Sora n'a pas l'espace fine du format français
  const nf = new Intl.NumberFormat('fr-FR'), fmt = { format: (n) => nf.format(n).replace(/ /g, ' ') };
  const fmtDay = new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: '2-digit' });
  const fmtDate = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
  const norm = (s) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const compact = (n) => n >= 1e6 ? (n / 1e6).toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' M' : fmt.format(n);

  let N, E, interE, GR, adj, order, grid, gridSize = 400, sMax = 1, kMin = 0, layouts = {};
  let buyLo = 0, buyHi = 1, buyMed = 0; // acheteurs : seuil de la carte, plus achetée, médiane (jauge de la fiche)
  let W = 0, H = 0, dpr = 1, cam = { x: 0, y: 0, k: 1 }, kFit = 1;
  // dirty : la scène est à refaire (données, filtres, sélection, thème) ; repaint : l'écran seul (survol)
  let hidden = new Set(), selected = -1, selGroup = -1, hover = -1, dirty = true, repaint = false;
  let pillHits = []; // plaques de groupe et de famille dessinées à l'écran : { box: [x0, y0, x1, y1], g | f }
  let shownCam = { x: NaN, y: NaN, k: NaN }, hl = null; // hl : mise en avant courante (highlight())
  let colorMode = 'group', colors = {}, groupCol = [], famCol = [], fonts = {}, detailGroup = -1;
  // Zoom par niveaux, comme une carte géographique (zoom en multiples de la vue d'ensemble) ; on n'affiche
  // que ce qui est lisible à ce niveau :
  //   < FAMILY_ZOOM               : les familles (grands ensembles d'avant redécoupage), une couleur unie chacune,
  //                                 et leurs noms ;
  //   FAMILY_ZOOM à NAME_ZOOM     : les groupes, leurs nuances, leurs noms et leurs liens ;
  //   >= NAME_ZOOM                : en plus, les noms des cartes, les plus centrales d'abord ;
  //   >= GROUP_LABEL_MAX          : plus de plaques de groupe, elles masqueraient les cartes.
  // FAM : les familles, indexées comme groups[].family.
  const FAMILY_ZOOM = 1.7, NAME_ZOOM = 3, GROUP_LABEL_MAX = 8, FAMILY_MIN = 20;
  const TAG_FONT = '"Figtree", "Sora", system-ui, sans-serif'; // police des plaques de nom
  let FAM = [], famOrder = [], famView = true; // famOrder : les familles, de la plus grande à la plus petite
  // liens : absents de la vue d'ensemble (ils la voilent), ils apparaissent en zoomant
  const linkFade = (k) => Math.min(1, Math.max(0, (k / kFit - 1.15) / 1.35));
  const zoneLayer = document.createElement('canvas'), zctx = zoneLayer.getContext('2d');

  // ---- couleurs (lues sur les jetons CSS : suivent le thème)
  function readColors() {
    const cs = getComputedStyle(document.documentElement), v = (n) => cs.getPropertyValue(n).trim();
    colors = { edge: v('--edge'), edgeAlpha: parseFloat(v('--edge-alpha')), ink: v('--ink'), bg: v('--bg'), accent: v('--accent'), muted: v('--muted'), small: v('--group-small') };
    for (const r of RARITIES) colors[r] = v('--r-' + r);
    colors.zoneAlpha = parseFloat(v('--zone-alpha')); colors.linkAlpha = parseFloat(v('--link-alpha'));
    colors.grat = v('--grat'); colors.gratAlpha = parseFloat(v('--grat-alpha')); colors.glow = parseFloat(v('--glow')) || 0;
    // noms des cartes : police, graisse et épaisseur du contour (couleur du fond) qui les détache de la carte
    fonts = { display: v('--font-display'), body: v('--font-body'), labelWeight: v('--label-weight') || '600', labelHalo: parseFloat(v('--label-halo')) || 3.5 };
    // une teinte par famille : vue de loin, ses groupes forment une seule région ; chaque groupe s'en écarte un
    // peu (teinte ± 9°, clarté ± 5 %, selon son rang dans la famille) pour rester distinct de près
    const famHue = (f) => (f * 137.508) % 360;
    // vue de loin (famView) : la teinte de la famille, unie ; les nuances par groupe arrivent en zoomant
    const shade = (g, l) => { const k = famView ? 0 : (g.rank % 5) - 2; return `hsl(${(famHue(g.family) + k * 9 + 360) % 360}, ${v('--group-s')}, ${parseFloat(v(l)) + k * 2.5}%)`; };
    if (GR) {
      groupCol = GR.map((g) => g.size < SMALL ? colors.small : shade(g, '--group-l'));
      famCol = FAM.map((f) => `hsl(${famHue(f.id)}, 85%, 62%)`); // symbole des plaques de famille
      if (detailGroup >= 0) $('detail').style.setProperty('--gcol', groupCol[detailGroup]);
      if (useGL) try {
        const rgba = new Uint8Array(GR.length * 4);
        groupCol.forEach((c, k) => rgba.set([...rgb(c).map((v) => Math.round(v * 255)), 255], k * 4));
        glr.setGroupColors(rgba, GR.length);
      } catch (e) { glFail(e); }
    }
    glColors = { edge: rgb(`rgb(${colors.edge})`), accent: rgb(colors.accent), rar: new Float32Array(24) };
    [...RARITIES, 'muted'].forEach((r, k) => glColors.rar.set(rgb(colors[r]), k * 3));
    syncThemeBtn();
    dirty = true;
  }
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', readColors);
  new MutationObserver(readColors).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  // couleur CSS -> [r, g, b] entre 0 et 1 (le canvas normalise la couleur en #rrggbb ou rgba(...))
  const cvt = document.createElement('canvas').getContext('2d');
  function rgb(s) {
    cvt.fillStyle = '#000'; cvt.fillStyle = s || '#000';
    const v = cvt.fillStyle;
    return v[0] === '#' ? [1, 3, 5].map((k) => parseInt(v.slice(k, k + 2), 16) / 255) : v.match(/[\d.]+/g).slice(0, 3).map((x) => +x / 255);
  }
  let glColors = null;
  const rarIdx = (r) => { const k = RARITIES.indexOf(r); return k < 0 ? RARITIES.length : k; };
  const fillOf = (n) => colorMode === 'group' ? groupCol[n.group] : (colors[n.rarity] || colors.muted);
  const groupName = (g) => g.name || g.top.slice(0, 2).join(' · '); // nom (names.json) ou, à défaut, ses cartes phares

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = canvas.clientWidth; H = canvas.clientHeight;
    canvas.width = gridCanvas.width = sceneLayer.width = backLayer.width = W * dpr; canvas.height = gridCanvas.height = sceneLayer.height = backLayer.height = H * dpr;
    if (useGL) try { glr.resize(W, H, dpr, ZONE_RES); } catch (e) { glFail(e); }
    zoneLayer.width = Math.ceil(W * ZONE_RES); zoneLayer.height = Math.ceil(H * ZONE_RES);
    dirty = true;
  }
  new ResizeObserver(resize).observe($('stage'));

  const sx = (x) => (x - cam.x) * cam.k + W / 2, sy = (y) => (y - cam.y) * cam.k + H / 2;
  // n.size : rayon dans l'unité des positions (layout.mjs, cercles sans chevauchement), grandit avec
  // la force des liens. Il suit le zoom comme sur une carte ; vue de loin, kMin garde les points visibles.
  const radius = (n) => n.size * Math.max(cam.k, kMin);
  const visible = (i) => !hidden.has(N[i].rarity);
  // Plaques et filtre de rareté : un groupe ou une famille sans élément visible n'a plus de plaque, qui cacherait la
  // carte sans rien montrer ; s'il n'en reste qu'une partie, la plaque passe juste sous les éléments restants (centre,
  // rayon r en unités, plus gros rond s) pour dire où ils sont. Recalculé quand le filtre change. (Comme BirthMap.)
  let litKey = null, lit = null;
  function litPlates() {
    const k = [...hidden].sort().join();
    if (k !== litKey) {
      litKey = k; lit = { g: new Map(), f: new Map() };
      const place = (members) => {
        const v = members.filter(visible);
        if (!v.length) return null;
        if (v.length === members.length) return { all: true };
        const cx = v.reduce((t, i) => t + N[i].x, 0) / v.length, cy = v.reduce((t, i) => t + N[i].y, 0) / v.length;
        let r = 0, s = 0;
        for (const i of v) { r = Math.max(r, Math.hypot(N[i].x - cx, N[i].y - cy)); s = Math.max(s, N[i].size); }
        return { cx, cy, r, s };
      };
      for (const g of GR) { const p = place(g.members); if (p) lit.g.set(g.id, p); }
      for (const f of FAM) { if (!f) continue; const p = place(f.members); if (p) lit.f.set(f.id, p); }
    }
    return lit;
  }
  // position d'une plaque : au cœur de la zone (x, y), ou sous les éléments restants ; décalages essayés si la place est prise
  const plateAt = (p, x, y, step) => {
    if (p.all) return [x, y, [0, -step, step]];
    return [sx(p.cx), sy(p.cy) + p.r * cam.k + p.s * Math.max(cam.k, kMin) + 14, [0, step, 2 * step]];
  };
  const local = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };

  // ---- disposition
  function setLayout(name) {
    const xy = layouts[name].xy;
    N.forEach((n, i) => { n.x = xy[2 * i]; n.y = xy[2 * i + 1]; });
    if (useGL) try { glr.setPositions(posArray()); } catch (e) { glFail(e); }
    grid = new Map();
    N.forEach((n, i) => { const k = Math.floor(n.x / gridSize) + ',' + Math.floor(n.y / gridSize); (grid.get(k) || grid.set(k, []).get(k)).push(i); });
    GR.forEach((g) => { g.members = []; });
    N.forEach((n, i) => GR[n.group].members.push(i));
    GR.forEach(core);
    FAM.forEach((f) => { f.members = f.groups.flatMap((gid) => GR[gid].members); core(f); });
    for (const b of $('layout-mode').children) b.setAttribute('aria-pressed', String(b.dataset.v === name));
    fit();
    if (selGroup >= 0) flyToGroup(GR[selGroup]); else if (selected >= 0) flyTo(N[selected]);
  }
  // Cœur d'un groupe (ou d'une famille), là où poser son nom : certains groupes sont coupés en morceaux
  // éloignés, et leur centre de gravité tombe dans le vide. On part de la carte la plus centrale (plus
  // forte somme de liens) et on se recentre sur ses voisines (moyenne des 40 % les plus proches, 6 fois).
  function core(g) {
    const pts = g.members.map((i) => N[i]), top = pts.reduce((a, b) => (b.strength > a.strength ? b : a));
    let cx = top.x, cy = top.y;
    for (let it = 0; it < 6; it++) {
      const near = pts.map((p) => [Math.hypot(p.x - cx, p.y - cy), p]).sort((a, b) => a[0] - b[0]).slice(0, Math.max(3, Math.ceil(pts.length * 0.4)));
      cx = near.reduce((t, [, p]) => t + p.x, 0) / near.length; cy = near.reduce((t, [, p]) => t + p.y, 0) / near.length;
    }
    g.cx = cx; g.cy = cy;
  }
  function fitView() {
    const xs = N.map((n) => n.x).sort((a, b) => a - b), ys = N.map((n) => n.y).sort((a, b) => a - b);
    const q = (a, p) => a[Math.floor(a.length * p)];
    const x0 = q(xs, 0.01), x1 = q(xs, 0.99), y0 = q(ys, 0.01), y1 = q(ys, 0.99), narrow = W < NARROW;
    const k = Math.min((W - (narrow ? 32 : 340)) / (x1 - x0), (H - (narrow ? 120 : 40)) / (y1 - y0));
    return { x: (x0 + x1) / 2 - (narrow ? 0 : 150 / k), y: (y0 + y1) / 2, k };
  }
  function fit() { const v = fitView(); cam.x = v.x; cam.y = v.y; cam.k = kFit = v.k; dirty = true; }

  // plaque sous le pointeur (dessinées par-dessus les cartes : elles passent avant elles)
  function pickPill(px, py) {
    for (let k = pillHits.length - 1; k >= 0; k--) {
      const b = pillHits[k].box;
      if (px >= b[0] && px <= b[2] && py >= b[1] && py <= b[3]) return pillHits[k];
    }
    return null;
  }
  function pick(px, py) {
    const wx = (px - W / 2) / cam.k + cam.x, wy = (py - H / 2) / cam.k + cam.y;
    const reach = 14 / cam.k, g0x = Math.floor((wx - reach) / gridSize), g1x = Math.floor((wx + reach) / gridSize);
    const g0y = Math.floor((wy - reach) / gridSize), g1y = Math.floor((wy + reach) / gridSize);
    let best = -1, bd = Infinity;
    for (let gx = g0x; gx <= g1x; gx++) for (let gy = g0y; gy <= g1y; gy++) {
      for (const i of grid.get(gx + ',' + gy) || []) {
        if (!visible(i)) continue;
        const d = Math.hypot(sx(N[i].x) - px, sy(N[i].y) - py);
        if (d < Math.max(6, radius(N[i]) + 3) && d < bd) { bd = d; best = i; }
      }
    }
    return best;
  }

  // ---- dessin
  // Tracés groupés : un seul trait ou remplissage par couleur (et opacité, épaisseur), au lieu d'un
  // par lien ou par carte. Le navigateur passe l'essentiel du temps à lancer les tracés, pas à les calculer.
  const batch = (m, key, props) => { let b = m.get(key); if (!b) m.set(key, b = { path: new Path2D(), ...props }); return b.path; };
  const textWidth = new Map(); // largeur des étiquettes, par police et texte : measureText est lent
  // Étiquettes toutes faites : chaque texte (avec son contour couleur du fond) est dessiné une fois dans
  // une petite image, puis recopié à chaque image ; dessiner du texte est lent, surtout sur écran haute
  // résolution. Vidé au-delà de 4 000 (on a beaucoup zoomé et parcouru).
  const labelCache = new Map(), LABEL_H = 24;
  function labelSprite(text, font, color, halo, w) {
    const key = dpr + '|' + font + '|' + color + '|' + halo + '|' + colors.bg + '|' + text;
    let s = labelCache.get(key);
    if (!s) {
      if (labelCache.size > 4000) labelCache.clear();
      const pad = Math.ceil(halo) + 2;
      s = document.createElement('canvas');
      s.width = Math.ceil((w + 2 * pad) * dpr); s.height = Math.ceil(LABEL_H * dpr);
      const c = s.getContext('2d');
      c.scale(dpr, dpr); c.font = font; c.textBaseline = 'middle'; c.lineJoin = 'round';
      c.lineWidth = halo; c.strokeStyle = colors.bg; c.strokeText(text, pad, LABEL_H / 2);
      c.fillStyle = color; c.fillText(text, pad, LABEL_H / 2);
      s.pad = pad;
      labelCache.set(key, s);
    }
    return s;
  }

  // mise en avant : une carte (elle et ses voisines) ou un groupe (lui, puis ses groupes liés)
  function highlight() {
    const nbSet = selected >= 0 ? new Set(adj[selected].map((a) => a[0])) : null;
    const linked = selGroup >= 0 ? new Set(Object.keys(GR[selGroup].links).map(Number)) : null;
    const alphaOf = (i) => {
      const n = N[i], base = 0.5 + 0.5 * Math.min(1, n.strength / sMax);
      if (nbSet) return i === selected || nbSet.has(i) ? base : 0.12;
      if (linked) return n.group === selGroup ? base : linked.has(n.group) ? 0.4 : 0.07;
      return base;
    };
    return { nbSet, linked, alphaOf };
  }
  // fonctions de position pour une caméra jc
  const viewOf = (jc) => ({
    sx: (x) => (x - jc.x) * jc.k + W / 2, sy: (y) => (y - jc.y) * jc.k + H / 2,
    radius: (n) => n.size * Math.max(jc.k, kMin), on: (x, y) => x > -50 && x < W + 50 && y > -50 && y < H + 50,
  });

  // Sans WebGL : dessine la carte pour la caméra jc sur ctx, en Canvas 2D, étiquettes comprises
  function drawScene(jc, ctx, { nbSet, linked, alphaOf }) {
    const { sx, sy, radius, on } = viewOf(jc);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    // Liens en arc léger (courbe quadratique), toujours bombés du même côté pour qu'un faisceau de
    // liens parallèles reste rangé. Ordre de dessin : liens, puis zones de groupe par-dessus (les
    // groupes dominent), puis ce qui est sélectionné, puis les cartes.
    const arc = (p, x1, y1, x2, y2) => {
      const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
      p.moveTo(x1, y1); p.quadraticCurveTo(mx - (y2 - y1) * CURVE, my + (x2 - x1) * CURVE, x2, y2);
    };
    const offscreen = (x1, y1, x2, y2) => Math.max(x1, x2) < -40 || Math.min(x1, x2) > W + 40 || Math.max(y1, y2) < -40 || Math.min(y1, y2) > H + 40;
    // liens entre groupes : coupés en leur milieu, chaque moitié à la couleur du groupe de son bout (le
    // dégradé d'un groupe à l'autre, sans un dégradé par lien) ; épaisseur arrondie au demi-pixel
    const interLinks = (only, alpha, width) => {
      const paths = new Map();
      for (const [a, b, w] of interE) {
        const ga = N[a].group, gb = N[b].group;
        if (only >= 0 && ga !== only && gb !== only) continue;
        if (!visible(a) || !visible(b)) continue;
        const x1 = sx(N[a].x), y1 = sy(N[a].y), x2 = sx(N[b].x), y2 = sy(N[b].y);
        if (offscreen(x1, y1, x2, y2)) continue;
        const qx = (x1 + x2) / 2 - (y2 - y1) * CURVE, qy = (y1 + y2) / 2 + (x2 - x1) * CURVE;
        const hx = (x1 + 2 * qx + x2) / 4, hy = (y1 + 2 * qy + y2) / 4; // milieu de la courbe
        const lw = Math.max(1, Math.round(width(w) * 2));
        const straight = Math.abs(x2 - x1) + Math.abs(y2 - y1) < 24;
        let p = batch(paths, ga * 16 + lw, { g: ga, lw });
        p.moveTo(x1, y1); straight ? p.lineTo(hx, hy) : p.quadraticCurveTo((x1 + qx) / 2, (y1 + qy) / 2, hx, hy);
        p = batch(paths, gb * 16 + lw, { g: gb, lw });
        p.moveTo(hx, hy); straight ? p.lineTo(x2, y2) : p.quadraticCurveTo((qx + x2) / 2, (qy + y2) / 2, x2, y2);
      }
      ctx.globalAlpha = alpha;
      for (const { path, g, lw } of paths.values()) { ctx.strokeStyle = groupCol[g]; ctx.lineWidth = lw / 2; ctx.stroke(path); }
      ctx.globalAlpha = 1;
    };

    // liens internes aux groupes : gris, discrets, tous affichés ; ceux de moins de 3 px à l'écran (vue
    // d'ensemble) se perdent sous les zones, les courts sont tracés droits (la courbure ne se voit pas)
    ctx.lineWidth = 0.5;
    const lf = linkFade(jc.k);
    ctx.strokeStyle = `rgba(${colors.edge},${nbSet || linked ? colors.edgeAlpha * 0.4 : colors.edgeAlpha * (0.4 + 0.6 * lf)})`;
    const intra = new Path2D();
    for (const [a, b] of E) {
      if (N[a].group !== N[b].group || !visible(a) || !visible(b)) continue;
      const x1 = sx(N[a].x), y1 = sy(N[a].y), x2 = sx(N[b].x), y2 = sy(N[b].y);
      if (offscreen(x1, y1, x2, y2)) continue;
      const len = Math.abs(x2 - x1) + Math.abs(y2 - y1);
      if (len < 3) continue;
      if (len < 12) { intra.moveTo(x1, y1); intra.lineTo(x2, y2); } else arc(intra, x1, y1, x2, y2);
    }
    ctx.stroke(intra);
    if (!nbSet && !linked && lf > 0) interLinks(-1, colors.linkAlpha * lf, (w) => 0.7 + w * 3);

    // zones de groupe (« flaques ») : un disque large sous chaque carte, dessiné opaque sur un calque
    // à part (à demi-résolution : ses bords sont doux) puis posé en transparence ; les disques voisins
    // se fondent en une seule zone
    zctx.setTransform(ZONE_RES, 0, 0, ZONE_RES, 0, 0);
    zctx.clearRect(0, 0, W, H);
    for (const g of GR) {
      if (g.size < SMALL || (linked && g.id !== selGroup && !linked.has(g.id))) continue;
      zctx.fillStyle = groupCol[g.id];
      zctx.beginPath();
      for (const i of g.members) {
        if (!visible(i)) continue;
        const n = N[i], x = sx(n.x), y = sy(n.y), zr = Math.max(Math.min(radius(n) * 2.6, radius(n) + 16), 7);
        if (x < -zr || x > W + zr || y < -zr || y > H + zr) continue;
        zctx.moveTo(x + zr, y); zctx.arc(x, y, zr, 0, Math.PI * 2);
      }
      zctx.fill();
    }
    ctx.globalAlpha = nbSet ? colors.zoneAlpha * 0.5 : colors.zoneAlpha;
    ctx.drawImage(zoneLayer, 0, 0, W, H);
    ctx.globalAlpha = 1;

    // sélection : les liens du groupe choisi, ou ceux de la carte choisie, bien visibles
    if (linked) interLinks(selGroup, 0.85, (w) => 0.8 + w * 4);
    if (nbSet) {
      ctx.strokeStyle = colors.accent; ctx.globalAlpha = 0.75;
      const x0 = sx(N[selected].x), y0 = sy(N[selected].y);
      for (const [j, w] of adj[selected]) {
        if (!visible(j)) continue;
        ctx.lineWidth = 0.8 + w * 5;
        ctx.beginPath(); arc(ctx, x0, y0, sx(N[j].x), sy(N[j].y)); ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // cartes, par lots de même couleur et même opacité (arrondie au 1/20) : halos (thème sombre, si --glow),
    // disques, puis anneaux de rareté en mode groupe, dès que le point est assez grand
    const glows = new Map(), fills = new Map(), rings = new Map(), TAU = Math.PI * 2;
    for (const i of order) {
      if (!visible(i)) continue;
      const n = N[i], x = sx(n.x), y = sy(n.y);
      if (!on(x, y)) continue;
      const r = radius(n), a = Math.round(alphaOf(i) * 20) / 20, col = fillOf(n);
      if (colors.glow && r >= 2.5 && n.strength >= sMax * 0.5) {
        let p = batch(glows, col + '|' + a * colors.glow * 0.5, { col, a: a * colors.glow * 0.5 });
        p.moveTo(x + r * 2.4, y); p.arc(x, y, r * 2.4, 0, TAU);
        p = batch(glows, col + '|' + a * colors.glow, { col, a: a * colors.glow });
        p.moveTo(x + r * 1.6, y); p.arc(x, y, r * 1.6, 0, TAU);
      }
      const p = batch(fills, col + '|' + a, { col, a });
      if (r < 1.5) p.rect(x - r * 0.9, y - r * 0.9, r * 1.8, r * 1.8); // tout petit : un carré de même surface visible
      else { p.moveTo(x + r, y); p.arc(x, y, r, 0, TAU); }
      if (colorMode === 'group' && r >= 3.5) {
        const lw = Math.max(1, Math.round(r * 0.6) / 2), rc = colors[n.rarity] || colors.muted;
        const q = batch(rings, rc + '|' + a + '|' + lw, { col: rc, a, lw });
        q.moveTo(x + r - lw / 2, y); q.arc(x, y, r - lw / 2, 0, TAU);
      }
    }
    for (const { path, col, a } of glows.values()) { ctx.globalAlpha = a; ctx.fillStyle = col; ctx.fill(path); }
    for (const { path, col, a } of fills.values()) { ctx.globalAlpha = a; ctx.fillStyle = col; ctx.fill(path); }
    for (const { path, col, a, lw } of rings.values()) { ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = lw; ctx.stroke(path); }
    ctx.globalAlpha = 1;
    drawLabels(ctx, jc, { nbSet, linked, alphaOf });
  }

  // Plaque de nom des familles et des groupes : pilule sombre au bord fin, ombre douce, le symbole de WikiMap
  // (deux cartes en éventail, celui du logo) à la couleur de la région, puis le nom en blanc (Figtree grasse).
  // Même plaque sur toutes les cartes PanoraMap, seul le symbole change (DeezerMap : une onde sonore).
  // Dessinée une fois puis recopiée (cache).
  // Symbole, dans le repère du logo (brand/logos.mjs du dépôt panoramap) : [x, y, largeur, hauteur, angle, centre]
  const FAN = [[-4.9, -4.9, 7, 9.8, -16, -1.4, 0], [-1.3, -4.5, 7, 9.8, 10, 2.2, 0.4]];
  const roundRect = (c, x, y, w, h, r) => { r = Math.min(r, h / 2, w / 2); c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); };
  function pillSprite(text, px, col) {
    const key = 'pill|' + dpr + '|' + px + '|' + col + '|' + text;
    let s = labelCache.get(key);
    if (s) return s;
    if (labelCache.size > 4000) labelCache.clear();
    const font = `700 ${px}px ${TAG_FONT}`;
    cvt.font = font;
    const u = px / 11.5, symX = 0.8 * px + 6.6 * u; // unité du symbole (12 unités ≈ la taille du texte) et son centre
    const textX = symX + 6.6 * u + 0.62 * px; // écart entre le symbole et le nom
    const tw = cvt.measureText(text).width, h = Math.round(2.05 * px), bw = Math.ceil(textX + tw + 0.95 * px), pad = 6;
    s = document.createElement('canvas');
    s.width = Math.ceil((bw + 2 * pad) * dpr); s.height = Math.ceil((h + 2 * pad) * dpr);
    const c = s.getContext('2d');
    c.scale(dpr, dpr); c.translate(pad, pad);
    c.shadowColor = 'rgba(0,0,0,0.55)'; c.shadowBlur = 8; c.shadowOffsetY = 2;
    c.fillStyle = '#17171e'; roundRect(c, 0, 0, bw, h, h / 2); c.fill();
    c.shadowColor = 'transparent'; c.shadowBlur = 0; c.shadowOffsetY = 0;
    c.strokeStyle = 'rgba(255,255,255,0.09)'; c.lineWidth = 1; roundRect(c, 0.5, 0.5, bw - 1, h - 1, h / 2); c.stroke();
    // deux cartes : celle de devant est cernée de la couleur de la plaque, qui la détache de celle de derrière
    c.save(); c.translate(symX, h / 2); c.scale(u, u);
    FAN.forEach(([x, y, w, hh, deg, ox, oy], k) => {
      c.save(); c.translate(ox, oy); c.rotate(deg * Math.PI / 180); c.translate(-ox, -oy);
      roundRect(c, x, y, w, hh, 1.2); c.fillStyle = col; c.fill();
      if (k) { c.lineWidth = 1.1; c.strokeStyle = '#17171e'; c.stroke(); }
      c.restore();
    });
    c.restore();
    c.font = font; c.textBaseline = 'middle'; c.fillStyle = '#ffffff'; c.fillText(text, textX, h / 2 + 0.5);
    s.bw = bw; s.bh = h; s.pad = pad;
    labelCache.set(key, s);
    return s;
  }

  // étiquettes, sans chevauchement : noms des familles vue de loin, des groupes en zoomant, puis des cartes (les
  // plus centrales d'abord) ; les boîtes déjà posées sont rangées dans une grille de 64 px pour ne comparer qu'aux voisines
  function drawLabels(ctx, jc, { nbSet, linked, alphaOf }) {
    const { sx, sy, radius, on } = viewOf(jc);
    const CELL = 64, cells = new Map(), zoom = jc.k / kFit;
    pillHits = [];
    const eachCell = (b, fn) => {
      for (let gx = Math.floor(b[0] / CELL); gx <= Math.floor(b[2] / CELL); gx++)
        for (let gy = Math.floor(b[1] / CELL); gy <= Math.floor(b[3] / CELL); gy++) if (fn(gx + ',' + gy)) return true;
      return false;
    };
    const free = (box) => !eachCell(box, (k) => (cells.get(k) || []).some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]));
    const take = (box) => eachCell(box, (k) => { (cells.get(k) || cells.set(k, []).get(k)).push(box); });
    const put = (text, x, y, font, color, anchor, halo = 3.5) => {
      const tk = font + '\n' + text;
      let w = textWidth.get(tk);
      if (w === undefined) { ctx.font = font; w = ctx.measureText(text).width; textWidth.set(tk, w); }
      const x0 = anchor === 'center' ? x - w / 2 : x;
      const box = [x0 - 3, y - 9, x0 + w + 3, y + 9];
      if (box[2] < 0 || box[0] > W || box[3] < 0 || box[1] > H || !free(box)) return false;
      take(box);
      // recopiée pixel pour pixel (taille exacte, position calée sur la grille des pixels réels) :
      // la moindre mise à l'échelle ou position entre deux pixels rendrait le texte flou
      const s = labelSprite(text, font, color, halo, w);
      ctx.drawImage(s, Math.round((x0 - s.pad) * dpr) / dpr, Math.round((y - LABEL_H / 2) * dpr) / dpr, s.width / dpr, s.height / dpr);
      return true;
    };
    const putPill = (text, x, y, px, col, target) => {
      const s = pillSprite(text, px, col), x0 = x - s.bw / 2, y0 = y - s.bh / 2;
      const box = [x0 - 3, y0 - 3, x0 + s.bw + 3, y0 + s.bh + 3];
      if (box[2] < 0 || box[0] > W || box[3] < 0 || box[1] > H || !free(box)) return false;
      take(box);
      pillHits.push({ box: [x0, y0, x0 + s.bw, y0 + s.bh], ...target }); // plaque cliquable (pickPill)
      ctx.drawImage(s, Math.round((x0 - s.pad) * dpr) / dpr, Math.round((y0 - s.pad) * dpr) / dpr, s.width / dpr, s.height / dpr);
      return true;
    };
    ctx.letterSpacing = '0px';
    const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
    const cardFont = `500 11.5px ${fonts.body}`;
    if (nbSet) {
      for (const i of [selected, ...adj[selected].map((a) => a[0])])
        if (visible(i)) put(cut(N[i].label, 34), sx(N[i].x) + radius(N[i]) + 4, sy(N[i].y), cardFont, colors.ink);
      return;
    }
    // vue de loin : les noms des familles seulement, plus grands, les plus grandes d'abord ; si la place est prise
    // au cœur de la famille, on essaie juste au-dessus puis juste en dessous
    const lp = litPlates();
    if (zoom < FAMILY_ZOOM && !linked) {
      for (const f of famOrder) {
        if (f.size < FAMILY_MIN || !lp.f.has(f.id)) continue;
        const [x, y, dys] = plateAt(lp.f.get(f.id), sx(f.cx), sy(f.cy), 28);
        if (x < -300 || x > W + 300 || y < -40 || y > H + 40) continue;
        const px = Math.round(2 * (12 + Math.min(3, Math.log2(f.size / FAMILY_MIN)))) / 2;
        for (const dy of dys) if (putPill(cut(f.name, 40), x, y + dy, px, famCol[f.id], { f: f.id })) break;
      }
    }
    // en zoomant : noms des groupes, plaque à la couleur du groupe, les plus grands d'abord
    const gs = (zoom < FAMILY_ZOOM && !linked) || zoom >= GROUP_LABEL_MAX ? [] : GR.filter((g) => g.size >= SMALL && lp.g.has(g.id) && (!linked || g.id === selGroup || linked.has(g.id)));
    for (const g of gs) {
      const [x, y, dys] = plateAt(lp.g.get(g.id), sx(g.cx), sy(g.cy), 24);
      if (x < -300 || x > W + 300 || y < -40 || y > H + 40) continue;
      const px = Math.round(2 * (11 + Math.min(2, 0.7 * Math.log2(g.size / SMALL)))) / 2;
      for (const dy of dys) if (putPill(cut(groupName(g), 40), x, y + dy, px, groupCol[g.id], { g: g.id })) break;
    }
    // de près : les noms des cartes, les plus centrales d'abord
    if (zoom >= NAME_ZOOM) {
      const maxLabels = Math.min(500, Math.round(10 * zoom * zoom));
      let n = 0;
      for (let k = order.length - 1; k >= 0 && n < maxLabels; k--) {
        const i = order[k];
        if (!visible(i) || (linked && alphaOf(i) < 0.3)) continue;
        const x = sx(N[i].x), y = sy(N[i].y);
        if (!on(x, y)) continue;
        if (put(cut(N[i].label, 34), x + radius(N[i]) + 4, y, cardFont, colors.ink)) n++;
      }
    }
  }

  // L'écran : fond et grille (calque du dessous), puis, sur #map, les étiquettes (WebGL) ou la carte
  // dessinée en Canvas 2D, et enfin la sélection et le survol.
  function paint() {
    repaint = false; shownCam = { ...cam };
    gridCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    gridCtx.fillStyle = colors.bg; gridCtx.fillRect(0, 0, W, H);
    graticule();
    screen.setTransform(dpr, 0, 0, dpr, 0, 0);
    screen.clearRect(0, 0, W, H);
    if (useGL) drawLabels(screen, cam, hl);
    else screen.drawImage(sceneLayer, 0, 0, W, H);
    if (selected >= 0) brackets(selected);
    if (hover >= 0 && hover !== selected) ring(hover, colors.ink, 1.5);
  }

  // WebGL : état (opacité, groupe, rareté, drapeaux de chaque carte ; liens mis en avant) et réglages
  const flat = (es) => { const f = new Float32Array(es.length * 3); es.forEach(([a, b, w], k) => { f[3 * k] = a; f[3 * k + 1] = b; f[3 * k + 2] = w; }); return f; };
  const posArray = () => { const f = new Float32Array(N.length * 4); N.forEach((n, i) => f.set([n.x || 0, n.y || 0, n.size, n.strength], i * 4)); return f; };
  function pushState() {
    const { linked, alphaOf } = hl, attr = new Float32Array(N.length * 4);
    N.forEach((n, i) => {
      const g = GR[n.group], zone = g.size >= SMALL && (!linked || g.id === selGroup || linked.has(g.id));
      attr[4 * i] = alphaOf(i); attr[4 * i + 1] = n.group; attr[4 * i + 2] = rarIdx(n.rarity);
      attr[4 * i + 3] = (visible(i) ? 1 : 0) | (zone ? 2 : 0);
    });
    const hiGroup = selGroup >= 0 ? interE.filter(([a, b]) => N[a].group === selGroup || N[b].group === selGroup) : [];
    const hiCard = selected >= 0 ? adj[selected].map(([j, w]) => [selected, j, w]) : [];
    glr.setState(attr, flat(hiGroup), flat(hiCard));
  }
  function glOptions() {
    const { nbSet, linked } = hl, fine = cam.k / kFit >= 2, lf = linkFade(cam.k); // en zoomant, des courbes plus fines
    return {
      kMin, curve: CURVE, edge: glColors.edge, accent: glColors.accent, rar: glColors.rar,
      intraAlpha: nbSet || linked ? colors.edgeAlpha * 0.4 : colors.edgeAlpha * (0.4 + 0.6 * lf), showInter: !nbSet && !linked && lf > 0,
      linkAlpha: colors.linkAlpha * lf, zoneAlpha: nbSet ? colors.zoneAlpha * 0.5 : colors.zoneAlpha,
      intraSeg: fine ? 8 : 3, interSeg: fine ? 10 : 6,
      colorMode: colorMode === 'group' ? 0 : 1, ring: colorMode === 'group' ? 1 : 0, glow: colors.glow, glowMin: sMax * 0.5,
    };
  }

  // Grille fixée à la carte (elle suit zoom et déplacement), pas de 1, 2 ou 5 × 10ⁿ choisi pour garder
  // ~110 px entre deux lignes : un point à chaque croisement, une ligne sur cinq tracée avec une croix
  // aux croisements de ces lignes, et des graduations sur les bords de l'écran.
  function graticule() {
    const target = 110 / cam.k, p = Math.pow(10, Math.floor(Math.log10(target))), m = target / p;
    const step = p * (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10);
    const xs = [], ys = [];
    for (let v = Math.ceil((cam.x - W / 2 / cam.k) / step); v * step <= cam.x + W / 2 / cam.k; v++) xs.push([Math.round(sx(v * step)) + 0.5, v % 5 === 0]);
    for (let v = Math.ceil((cam.y - H / 2 / cam.k) / step); v * step <= cam.y + H / 2 / cam.k; v++) ys.push([Math.round(sy(v * step)) + 0.5, v % 5 === 0]);
    gridCtx.lineWidth = 1;
    gridCtx.strokeStyle = `rgba(${colors.grat},${colors.gratAlpha})`; gridCtx.beginPath();
    for (const [x, mj] of xs) if (mj) { gridCtx.moveTo(x, 0); gridCtx.lineTo(x, H); }
    for (const [y, mj] of ys) if (mj) { gridCtx.moveTo(0, y); gridCtx.lineTo(W, y); }
    gridCtx.stroke();
    gridCtx.fillStyle = `rgba(${colors.grat},${colors.gratAlpha * 2.2})`;
    for (const [x] of xs) for (const [y] of ys) gridCtx.fillRect(x - 1, y - 1, 1.5, 1.5);
    gridCtx.strokeStyle = `rgba(${colors.grat},${colors.gratAlpha * 4})`; gridCtx.beginPath();
    for (const [x, mx] of xs) for (const [y, my] of ys) if (mx && my) { gridCtx.moveTo(x - 5, y); gridCtx.lineTo(x + 5, y); gridCtx.moveTo(x, y - 5); gridCtx.lineTo(x, y + 5); }
    gridCtx.stroke();
    gridCtx.strokeStyle = `rgba(${colors.grat},${Math.min(1, colors.gratAlpha * 4)})`;
    gridCtx.beginPath();
    for (const [x, mj] of xs) { const t = mj ? 9 : 4; gridCtx.moveTo(x, 0); gridCtx.lineTo(x, t); gridCtx.moveTo(x, H); gridCtx.lineTo(x, H - t); }
    for (const [y, mj] of ys) { const t = mj ? 9 : 4; gridCtx.moveTo(0, y); gridCtx.lineTo(t, y); gridCtx.moveTo(W, y); gridCtx.lineTo(W - t, y); }
    gridCtx.stroke();
  }
  // carte choisie : crochets de visée et cercle pointillé ; sur grand écran, un pointillé la relie à sa fiche
  function brackets(i) {
    const n = N[i], x = sx(n.x), y = sy(n.y), d = radius(n) + 7, l = 5;
    screen.strokeStyle = colors.accent; screen.lineWidth = 1.5; screen.beginPath();
    for (const [ax, ay] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { screen.moveTo(x + ax * d, y + ay * (d - l)); screen.lineTo(x + ax * d, y + ay * d); screen.lineTo(x + ax * (d - l), y + ay * d); }
    screen.stroke();
    screen.lineWidth = 1; screen.setLineDash([2, 3]); screen.globalAlpha = 0.45;
    screen.beginPath(); screen.arc(x, y, d + 6, 0, Math.PI * 2); screen.stroke();
    const det = $('detail');
    if (W >= NARROW && !det.hidden) {
      const px = det.getBoundingClientRect().left - canvas.getBoundingClientRect().left;
      if (px > x + d + 12) { screen.setLineDash([4, 4]); screen.beginPath(); screen.moveTo(x + d + 8, y); screen.lineTo(px, y); screen.stroke(); }
    }
    screen.setLineDash([]); screen.globalAlpha = 1;
  }
  function ring(i, color, width) {
    const n = N[i];
    screen.strokeStyle = color; screen.lineWidth = width;
    screen.beginPath(); screen.arc(sx(n.x), sy(n.y), radius(n) + 3, 0, Math.PI * 2); screen.stroke();
  }
  // À chaque image : la carte est redessinée entièrement, nette, dès que l'état ou la caméra a changé
  // (WebGL : quelques millisecondes) ; le survol seul ne refait que l'écran.
  function loop() {
    // passage d'un niveau de zoom à l'autre : couleurs des groupes unies par famille de loin, nuancées de près
    if (N && (cam.k / kFit < FAMILY_ZOOM) !== famView) { famView = !famView; readColors(); }
    if (useGL && glr.lost()) { glFail('contexte perdu'); dirty = true; } // carte graphique perdue : Canvas 2D
    let redraw = cam.x !== shownCam.x || cam.y !== shownCam.y || cam.k !== shownCam.k;
    if (dirty) { dirty = false; hl = highlight(); if (useGL) try { pushState(); } catch (e) { glFail(e); } redraw = true; }
    if (redraw) {
      if (useGL) try { glr.render(cam, glOptions()); } catch (e) { glFail(e); }
      if (!useGL) { drawScene({ ...cam }, backLayer.getContext('2d'), hl); [sceneLayer, backLayer] = [backLayer, sceneLayer]; }
      repaint = true;
    }
    if (repaint) paint();
    requestAnimationFrame(loop);
  }

  // ---- navigation
  let drag = null, pinch = null, moved = false;
  const pointers = new Map();
  const clampK = (k) => Math.max(kFit * 0.5, Math.min(kFit * 400, k));
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved = false;
    if (pointers.size === 1) drag = { x: e.clientX, y: e.clientY, cx: cam.x, cy: cam.y };
    if (pointers.size === 2) { const [p, q] = [...pointers.values()]; pinch = { d: Math.hypot(p.x - q.x, p.y - q.y), k: cam.k }; }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size === 2) {
      const [p, q] = [...pointers.values()];
      cam.k = clampK(pinch.k * Math.hypot(p.x - q.x, p.y - q.y) / pinch.d); moved = true; return;
    }
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) { moved = true; canvas.classList.add('dragging'); }
      cam.x = drag.cx - dx / cam.k; cam.y = drag.cy - dy / cam.k; hideTip(); return;
    }
    const [px, py] = local(e), pill = pickPill(px, py), h = pill ? -1 : pick(px, py);
    if (h !== hover) { hover = h; repaint = true; }
    canvas.classList.toggle('over', h >= 0 || !!pill);
    h >= 0 ? showTip(h, e.clientX, e.clientY) : hideTip();
  });
  const up = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (drag && !moved && pointers.size === 0) {
      const [px, py] = local(e), pill = pickPill(px, py);
      if (pill && pill.g != null) selectGroup(pill.g, true); // même fiche que depuis la fiche d'une carte
      else if (pill) flyToFamily(FAM[pill.f]); // famille : on zoome dessus, ses groupes apparaissent
      else { const i = pick(px, py); i >= 0 ? selectCard(i) : tapEmpty(); }
    }
    if (pointers.size === 0) drag = null;
    canvas.classList.remove('dragging');
  };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('pointerleave', () => { hover = -1; hideTip(); repaint = true; });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const [px, py] = local(e), k = clampK(cam.k * Math.exp(-e.deltaY * 0.0015));
    const wx = (px - W / 2) / cam.k + cam.x, wy = (py - H / 2) / cam.k + cam.y;
    cam.k = k; cam.x = wx - (px - W / 2) / k; cam.y = wy - (py - H / 2) / k;
  }, { passive: false });

  function animateTo(x1, y1, k1, offset = true) {
    const x0 = cam.x, y0 = cam.y, k0 = cam.k, t0 = performance.now();
    const dur = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 450;
    // la cible est décalée pour ne pas finir sous la fiche : à gauche sur grand écran ; sur téléphone, centrée dans
    // la bande de carte libre (mapBand)
    const off = offset && W >= NARROW ? 180 / k1 : 0, offY = offset && W < NARROW ? (H - mapBand()[0] - mapBand()[1]) / 2 / k1 : 0;
    (function step(t) {
      const p = dur ? Math.min(1, (t - t0) / dur) : 1, e = 1 - Math.pow(1 - p, 3);
      cam.x = x0 + (x1 + off - x0) * e; cam.y = y0 + (y1 + offY - y0) * e; cam.k = k0 + (k1 - k0) * e;
      if (p < 1) requestAnimationFrame(step);
    })(t0);
  }
  const flyTo = (n) => animateTo(n.x, n.y, Math.max(cam.k, kMin * 1.5));
  function flyToGroup(g) {
    let r = 0;
    for (const i of g.members) r = Math.max(r, Math.hypot(N[i].x - g.cx, N[i].y - g.cy));
    const avail = W >= NARROW ? Math.min(W - 760, H * 0.9) : Math.min(W - 32, mapBand()[1] - mapBand()[0] - 40);
    animateTo(g.cx, g.cy, clampK(Math.min(kMin * 3, Math.max(60, avail) / (2 * r + 1))));
  }
  // famille : cadrée en entier (sans fiche à côté), au moins au zoom où les noms de ses groupes apparaissent
  function flyToFamily(f) {
    let r = 0;
    for (const i of f.members) r = Math.max(r, Math.hypot(N[i].x - f.cx, N[i].y - f.cy));
    const k = Math.max(kFit * FAMILY_ZOOM * 1.05, Math.min(W - 32, H - 32) / (2 * r + 1));
    animateTo(f.cx, f.cy, clampK(k), false);
  }

  // ---- panneau de détail
  const tip = $('tip');
  function showTip(i, x, y) {
    const n = N[i];
    tip.innerHTML = '<b></b><span></span>';
    tip.querySelector('b').textContent = n.label;
    tip.querySelector('span').textContent = `${n.rarity} · ${fmt.format(n.buyers)} acheteurs · ${groupName(GR[n.group])}`;
    tip.style.setProperty('--gcol', groupCol[n.group]);
    tip.hidden = false;
    const r = tip.getBoundingClientRect();
    tip.style.left = Math.min(x + 14, innerWidth - r.width - 8) + 'px';
    tip.style.top = Math.min(y + 14, innerHeight - r.height - 8) + 'px';
  }
  function hideTip() { tip.hidden = true; }
  // étiquette de rareté (couleurs dans map.css, .rt.L … .rt.C)
  function rarTag(r, big) { const el = document.createElement('span'); setRar(el, r, big); return el; }
  function setRar(el, r, big) { el.className = 'rt ' + r + (big ? ' lg' : ''); el.textContent = r; }
  function setDetailGroup(gid) { detailGroup = gid; $('detail').style.setProperty('--gcol', groupCol[gid]); }
  // ligne de liste : pastille, texte, [force en 5 cases], valeur
  function listItem(lead, text, meta, onClick, level) {
    const li = document.createElement('li'), t = document.createElement('span'), m = document.createElement('span');
    t.className = 't'; t.textContent = text; t.title = text; m.className = 'm'; m.textContent = meta;
    const sq = document.createElement('span');
    if (level != null) { sq.className = 'sq'; sq.setAttribute('aria-hidden', 'true'); for (let k = 0; k < 5; k++) sq.append(Object.assign(document.createElement('i'), { className: k < level ? 'on' : '' })); }
    // colonnes vides omises : chaque liste a sa grille fixe (map.css, .c-*)
    li.append(lead, t); if (level != null) li.append(sq); if (meta !== '' && meta != null) li.append(m);
    li.addEventListener('click', onClick);
    return li;
  }
  function emptyItem(ul, text) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = text; ul.append(li); }
  const gdot = (gid) => { const d = document.createElement('span'); d.className = 'gdot'; d.style.background = groupCol[gid]; return d; };

  // symbole des wikibidous, la monnaie du jeu : un W dans un cercle
  const COIN = '<svg class="coin" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10.4"/>'
    + '<path transform="translate(12 12.3) scale(.74) translate(-12 -12)" d="M4.4 7.3h2.3l2.6 10.1h-0.9z M13.8 7.3h1l-5.5 10.1h-0.8z '
    + 'M9.4 7.3h2.3l3.7 10.1h-0.9z M18.8 7.3h1l-4.4 10.1h-0.8z M3.3 6.6h4.5v0.8h-4.5z M8.4 6.6h4.2v0.8h-4.2z M13 6.6h2.6v0.8h-2.6z M18 6.6h2.6v0.8h-2.6z"/></svg>';

  function clearSel() { selected = -1; selGroup = -1; $('detail').hidden = true; sheetClosed(); setHash(''); dirty = true; }

  // ---- feuilles du bas (téléphone) : la fiche et les filtres. Sur grand écran, ce sont des panneaux fixes.
  // Une feuille suit le doigt entre ses crans (translateY depuis sa position de repos) ; glisser vers le bas
  // descend d'un cran, et sous le dernier la ferme ; un geste net (> 0,3 px/ms) va au cran suivant dans son sens.
  // La fiche a trois crans : haut (plein écran), milieu (à l'ouverture), bas (une ligne : rareté, nom, ✕) qui
  // laisse toute la carte libre ; les filtres, un seul (leur hauteur). Toucher la carte vide descend la fiche au
  // cran bas ; le geste retour du téléphone ferme la feuille du dessus (une entrée d'historique par feuille).
  const phone = matchMedia(`(max-width: ${NARROW}px)`), app = document.querySelector('.app'), stage = $('stage');
  const sheets = [];
  // marge du bas de l'écran (barre d'accueil des iPhone) : lue sur un témoin, env() n'existant qu'en CSS
  const sabProbe = Object.assign(document.createElement('div'), { style: 'position:fixed;visibility:hidden;padding-bottom:env(safe-area-inset-bottom,0px)' });
  document.body.append(sabProbe);
  const sab = () => parseFloat(getComputedStyle(sabProbe).paddingBottom) || 0;
  const PEEK = () => 50 + sab(); // cran bas de la fiche : bordure, en-tête (46 px) et bandeau de couleur (3 px)
  // vitesse du doigt (px/ms, positive vers le bas) sur les 100 dernières millisecondes du geste
  const speed = (pts) => {
    const last = pts[pts.length - 1], first = pts.find((q) => last[1] - q[1] <= 100) || last;
    return last[1] > first[1] ? (last[0] - first[0]) / (last[1] - first[1]) : 0;
  };
  // boutons flottants (outils, vue d'ensemble) : posés juste au-dessus du cran bas d'une feuille ouverte (--lift) ;
  // plus haut, la feuille les recouvre
  function lift() {
    let v = 0;
    if (phone.matches) for (const sh of sheets) if (sh.open) v = Math.max(v, Math.min(sh.vis(sh.y), PEEK()));
    stage.style.setProperty('--lift', Math.round(v) + 'px');
  }
  // historique : ouvrir une feuille ajoute une entrée, que le geste retour retire en fermant la feuille. La
  // première entrée perd son #carte=… : revenir en arrière ne rouvre pas la fiche.
  const hist = []; let skipPop = 0;
  function histPush(sh) {
    try {
      const url = location.href;
      if (!hist.length) history.replaceState(history.state, '', location.pathname + location.search);
      history.pushState({ sheet: hist.length + 1 }, '', url); hist.push(sh);
    } catch (e) { /* page encadrée */ }
  }
  function histDrop(sh) {
    const k = hist.lastIndexOf(sh);
    if (k < 0) return;
    if (k === hist.length - 1) { hist.pop(); skipPop++; history.back(); } else hist.splice(k, 1);
  }
  addEventListener('popstate', () => {
    if (skipPop) { skipPop--; return; }
    const sh = hist.pop();
    if (sh && sh.open) sh.close();
  });
  // opt : snaps() (crans, du plus haut au plus bas), closed() (position fermée), onClose(), scroller() (contenu qui
  // défile, en haut seulement), toDesktop() (passage en grand écran ; par défaut onClose)
  function makeSheet(el, opt) {
    const sh = Object.assign({ el, y: 0, goal: 0, open: false, closing: false, d: null }, opt);
    sh.vis = (y) => Math.max(0, el.offsetHeight - y);
    sh.low = () => { const s = sh.snaps(); return s[s.length - 1]; };
    // animate : true (glissé jusqu'au cran), false (d'un coup), 'drag' (suit le doigt : le cran visé ne change pas)
    sh.set = (y, animate) => {
      sh.y = y; if (animate !== 'drag') sh.goal = y;
      el.style.transition = animate === true ? 'transform 0.28s cubic-bezier(.2,.8,.2,1)' : 'none';
      el.style.transform = `translateY(${y}px)`;
      // le navigateur ne fait défiler lui-même le contenu qu'au cran du haut (touch-action dans map.css) : ailleurs,
      // c'est la feuille qui suit le doigt, sans que le navigateur ne ralentisse les gestes
      const s = sh.snaps();
      el.classList.toggle('sheet-top', y <= s[0] + 0.5);
      el.classList.toggle('sheet-low', s.length > 1 && y >= s[s.length - 1] - 0.5);
      lift();
    };
    // ouvre au cran k (ou y revient si la feuille était en train de se fermer)
    sh.show = (k) => {
      const t = sh.snaps()[k];
      if (!sh.open) {
        sh.open = true; if (phone.matches) histPush(sh); sh.set(sh.closed(), false); sh.goal = t;
        requestAnimationFrame(() => requestAnimationFrame(() => { if (sh.open && !sh.closing) sh.set(t, true); }));
      } else if (sh.closing) { sh.closing = false; sh.set(t, true); }
    };
    // glisse hors de l'écran, puis se ferme (sauf si elle a été rouverte entre-temps)
    sh.close = () => {
      sh.closing = true; sh.set(sh.closed(), true);
      setTimeout(() => { if (sh.closing) { sh.closing = false; sh.onClose(); } }, 220);
    };
    // fermée par l'application (bouton ✕, autre panneau…) : plus de transformation, plus d'entrée d'historique
    sh.reset = () => {
      sh.open = sh.closing = false; sh.d = null;
      el.style.transform = ''; el.style.transition = '';
      el.classList.remove('sheet-top', 'sheet-low');
      histDrop(sh); lift();
    };
    el.addEventListener('touchstart', (e) => {
      if (!phone.matches || !sh.open || e.touches.length > 1) return;
      const y = e.touches[0].clientY;
      // geste parti de l'en-tête (poignée, titre, boutons) : il déplace toujours la feuille
      sh.d = { y0: y, s0: sh.y, mode: null, head: y - el.getBoundingClientRect().top < 52, pts: [[y, performance.now()]] };
    }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      const d = sh.d;
      if (!d) return;
      const y = e.touches[0].clientY, dy = y - d.y0, s = sh.snaps();
      if (!d.mode) {
        if (Math.abs(dy) < 5) return; // en deçà, c'est un toucher : les boutons restent cliquables
        // ailleurs que sur l'en-tête, au cran du haut, le contenu défile, sauf si l'on tire vers le bas depuis son début
        const sc = sh.scroller && sh.scroller();
        d.mode = !d.head && sc && sh.y <= s[0] + 1 && (dy < 0 || sc.scrollTop > 0) ? 'scroll' : 'sheet';
      }
      if (d.mode !== 'sheet') return;
      e.preventDefault();
      d.pts.push([y, performance.now()]); if (d.pts.length > 20) d.pts.shift();
      sh.set(Math.min(sh.closed(), Math.max(s[0], d.s0 + dy)), 'drag');
    }, { passive: false });
    const end = () => {
      const d = sh.d; sh.d = null;
      if (!d || d.mode !== 'sheet') return;
      const s = sh.snaps(), v = speed(d.pts), y = sh.y, low = s[s.length - 1];
      let t;
      if (Math.abs(v) > 0.3) t = v < 0 ? (s.filter((p) => p < y - 1).pop() ?? s[0]) : s.find((p) => p > y + 1);
      else t = y > low + 40 ? undefined : s.reduce((a, p) => (Math.abs(p - y) < Math.abs(a - y) ? p : a), s[0]);
      t == null ? sh.close() : sh.set(t, true);
    };
    el.addEventListener('touchend', end);
    el.addEventListener('touchcancel', end);
    // au cran bas, toucher l'en-tête remonte la feuille d'un cran
    el.addEventListener('click', (e) => {
      const s = sh.snaps();
      if (!phone.matches || !sh.open || s.length < 2 || sh.y < s[s.length - 1] - 0.5) return;
      if (e.target.closest('.hd') && !e.target.closest('button, a')) sh.set(s[s.length - 2], true);
    });
    sheets.push(sh);
    return sh;
  }
  // rotation, clavier, passage en grand écran : chaque feuille ouverte se recale sur le cran le plus proche
  new ResizeObserver(() => {
    for (const sh of sheets) {
      if (!sh.open || sh.closing) continue;
      if (!phone.matches) { (sh.toDesktop || sh.onClose)(); continue; }
      const s = sh.snaps();
      sh.set(s.reduce((a, p) => (Math.abs(p - sh.goal) < Math.abs(a - sh.goal) ? p : a), s[0]), false);
    }
    lift();
  }).observe(stage);

  // la fiche : crans haut (juste sous la recherche flottante, où map.css la pose), milieu (son haut à mi-écran), bas
  // (une ligne)
  const fiche = makeSheet($('detail'), {
    snaps() {
      const el = $('detail'), low = el.offsetHeight - PEEK(), top = stage.getBoundingClientRect().top + el.offsetTop;
      return [0, Math.max(0, Math.min(low - 120, Math.round(innerHeight * 0.5 - top))), low];
    },
    closed: () => $('detail').offsetHeight,
    scroller: () => $('detail').querySelector(':scope > div:not([hidden])'),
    onClose: () => clearSel(),
    toDesktop: () => sheetClosed(), // grand écran : la fiche redevient un panneau, toujours ouverte
  });
  // bande de carte libre (px depuis le haut de la zone carte), pour y centrer ce qu'on choisit : sur téléphone, sous la
  // recherche flottante et au-dessus de la fiche (au cran du haut : comme au milieu)
  const floatTop = () => Math.max(0, Math.round(document.querySelector('.search').getBoundingClientRect().bottom - stage.getBoundingClientRect().top + 10));
  function mapBand() {
    if (!phone.matches) return [0, H];
    const t = floatTop();
    if (!fiche.open || fiche.closing) return [t, H];
    return [t, $('detail').offsetTop + Math.max(fiche.goal, fiche.snaps()[1])];
  }
  function showDetail(id) {
    const sheet = $('detail');
    $('detail-card').hidden = id !== 'detail-card'; $('detail-group').hidden = id !== 'detail-group'; sheet.hidden = false;
    fiche.scroller().scrollTop = 0;
    if (!phone.matches) return;
    app.classList.add('sheet-open');
    fiche.show(1); // déjà ouverte : elle reste à son cran (au cran bas, on parcourt la carte point après point)
  }
  function sheetClosed() { app.classList.remove('sheet-open'); fiche.reset(); }
  // toucher la carte vide : ferme les filtres, sinon descend la fiche au cran bas, sinon la ferme
  function tapEmpty() {
    if (phone.matches && filt.open) return closeFilters();
    if (phone.matches && fiche.open && !fiche.closing && fiche.goal < fiche.low() - 1) return fiche.set(fiche.low(), true);
    clearSel();
  }
  // acheteurs, de 0 (seuil de la carte) à 1 (la carte la plus achetée), en échelle log : jauge et barres de la fiche
  const buyImp = (b) => (Math.log(b) - Math.log(buyLo)) / (Math.log(buyHi) - Math.log(buyLo) || 1);
  function selectCard(i, fly) {
    selected = i; selGroup = -1; dirty = true;
    const n = N[i], g = GR[n.group];
    setDetailGroup(g.id);
    setRar($('d-rar'), n.rarity, true);
    $('d-title').textContent = n.label;
    setRar($('d-pk-rar'), n.rarity); $('d-pk-name').textContent = n.label;
    $('d-cat').textContent = n.category || 'Sans description Wikidata';
    $('d-buyers').textContent = fmt.format(n.buyers);
    const more = N.filter((x) => x.buyers < n.buyers).length;
    $('d-buyers-box').title = `${fmt.format(n.buyers)} acheteurs · plus achetée que ${Math.floor(more / N.length * 100)} % des cartes de WikiMap`;
    // jauge : du seuil de la carte (à gauche) à la carte la plus achetée (à droite), échelle log, repère à la médiane
    const gauge = $('d-gauge'); gauge.textContent = '';
    const fill = document.createElement('b');
    fill.style.width = (100 * buyImp(n.buyers)).toFixed(1) + '%';
    const med = document.createElement('s'); med.style.left = (100 * buyImp(buyMed)).toFixed(1) + '%';
    gauge.title = `De ${fmt.format(buyLo)} à ${fmt.format(buyHi)} acheteurs ; repère : la médiane (${fmt.format(buyMed)})`;
    gauge.append(fill, med);
    // place dans son groupe : le rang en grand, et le groupe dessiné en dessous, une barre par carte (au plus 60 : au-delà,
    // une barre par tranche de cartes), de la plus achetée à la moins achetée ; la sienne en couleur, les autres cliquables
    const ranked = g.members.slice().sort((a, b) => N[b].buyers - N[a].buyers || N[b].strength - N[a].strength), rank = ranked.indexOf(i) + 1;
    $('d-rank').innerHTML = `${rank}<span class="ord">${rank === 1 ? 're' : 'e'}</span>`;
    $('d-rank-sub').textContent = rank === 1 ? 'la plus achetée' : 'plus achetée';
    $('d-rank-box').title = `${rank === 1 ? 'La plus achetée' : rank + 'e plus achetée'} des ${g.size} cartes de son groupe`;
    const sp = $('d-spectrum'); sp.textContent = '';
    sp.style.setProperty('--gcol', groupCol[g.id]);
    const B = Math.min(ranked.length, 60), per = ranked.length / B;
    for (let k = 0; k < B; k++) {
      const a = Math.floor(k * per), b = Math.floor((k + 1) * per), mine = rank - 1 >= a && rank - 1 < b, j = mine ? i : ranked[a];
      const bar = document.createElement('i');
      bar.style.height = Math.round(15 + 85 * buyImp(N[j].buyers)) + '%';
      bar.title = `${N[j].label} · ${fmt.format(N[j].buyers)} acheteurs`;
      if (mine) bar.className = 'me'; else bar.addEventListener('click', () => selectCard(j, true));
      sp.append(bar);
    }
    $('d-sales').textContent = fmt.format(n.sales || 0);
    if (n.price == null) { $('d-price').textContent = '–'; $('d-price').removeAttribute('aria-label'); }
    else { $('d-price').innerHTML = fmt.format(Math.round(n.price)) + COIN; $('d-price').setAttribute('aria-label', `${fmt.format(Math.round(n.price))} wikibidous`); }
    $('d-wiki').href = 'https://fr.wikipedia.org/wiki/' + encodeURIComponent(n.label.replace(/ /g, '_'));
    const gb = $('d-group');
    gb.querySelector('.gdot').style.background = groupCol[g.id];
    gb.querySelector('.t').textContent = groupName(g);
    gb.querySelector('.m').textContent = `${fmt.format(g.size)} cartes`;
    gb.setAttribute('aria-label', `Voir le groupe ${groupName(g)}, ${fmt.format(g.size)} cartes`);
    gb.onclick = () => selectGroup(g.id, true);
    // voisines, de la plus partagée à la moins partagée (acheteurs en commun, le nombre affiché ;
    // à égalité, la force du lien) ; rendu en 5 cases, relatif à la plus partagée
    const ul = $('nb'); ul.textContent = '';
    const nb = adj[i].slice().sort((a, b) => b[2] - a[2] || b[1] - a[1]);
    const coMax = Math.max(1, ...nb.map((a) => a[2]));
    for (const [j, , co] of nb) {
      const li = listItem(rarTag(N[j].rarity), N[j].label, String(co), () => selectCard(j, true), Math.max(1, Math.round(co / coMax * 5)));
      li.title = `${N[j].label} · ${co} acheteurs en commun`; ul.append(li);
    }
    if (!adj[i].length) emptyItem(ul, 'Aucun lien assez fort.');
    $('nb-title').textContent = `Achetées par les mêmes joueurs · ${adj[i].length}`;
    showDetail('detail-card');
    setHash('carte=' + slug(n.label));
    if (fly) flyTo(n);
  }
  function selectGroup(gid, fly) {
    selected = -1; selGroup = gid; dirty = true;
    // groupes liés, du plus relié au moins relié : les clés de g.links sont des numéros de groupe,
    // que JavaScript range toujours par ordre croissant, d'où le tri explicite
    const g = GR[gid], links = Object.entries(g.links).sort((a, b) => b[1] - a[1]), f = FAM[g.family];
    setDetailGroup(gid);
    $('g-dot').style.background = groupCol[gid];
    $('g-kind').textContent = g.size < SMALL ? 'Fiche petit groupe' : 'Fiche groupe';
    $('g-fam').textContent = f && f.groups.length > 1 ? f.name : 'Groupe'; // famille du groupe, si elle en réunit plusieurs
    $('g-title').textContent = groupName(g);
    $('g-pk-dot').style.background = groupCol[gid]; $('g-pk-name').textContent = groupName(g);
    $('g-sub').textContent = 'Cartes phares : ' + g.top.slice(0, 3).join(', ');
    $('g-size').textContent = fmt.format(g.size);
    $('g-out').textContent = fmt.format(links.reduce((t, [, v]) => t + v, 0));
    $('g-nlinked').textContent = fmt.format(links.length);
    const cnt = {}; g.members.forEach((i) => { cnt[N[i].rarity] = (cnt[N[i].rarity] || 0) + 1; });
    const bar = $('g-rbar'); bar.textContent = '';
    for (const r of RARITIES) if (cnt[r]) {
      const s = document.createElement('span'); s.style.flex = cnt[r]; s.style.background = colors[r]; s.title = `${r} : ${cnt[r]} carte${cnt[r] > 1 ? 's' : ''}`; bar.append(s);
    }
    const ul = $('g-linked'); ul.textContent = '';
    const vMax = Math.max(1, ...links.map(([, v]) => v));
    for (const [o, v] of links.slice(0, 12)) ul.append(listItem(gdot(+o), groupName(GR[o]), fmt.format(v), () => selectGroup(+o, true), Math.max(1, Math.round(v / vMax * 5))));
    if (!links.length) emptyItem(ul, 'Aucun : ce groupe est isolé.');
    // cartes les plus centrales : centralité (somme des forces de liens) en 5 cases, relative à la
    // première ; acheteurs à droite
    const uc = $('g-cards'); uc.textContent = '';
    const central = g.members.slice().sort((a, b) => N[b].strength - N[a].strength).slice(0, 25);
    const stMax = Math.max(1e-9, ...central.map((i) => N[i].strength));
    for (const i of central) {
      const li = listItem(rarTag(N[i].rarity), N[i].label, fmt.format(N[i].buyers), () => selectCard(i, true), Math.max(1, Math.round(N[i].strength / stMax * 5)));
      li.title = `${N[i].label} · ${fmt.format(N[i].buyers)} acheteurs`; uc.append(li);
    }
    showDetail('detail-group');
    setHash('groupe=' + (g.name ? slug(g.name) : g.id));
    if (fly) flyToGroup(g);
  }
  $('close').addEventListener('click', clearSel);

  // ---- liens partageables : #carte=Titre_de_la_carte ou #groupe=Nom_du_groupe (groupe sans nom :
  // son numéro, qui peut changer d'un calcul à l'autre)
  const slug = (s) => encodeURIComponent(s.replace(/ /g, '_'));
  function setHash(h) {
    if (location.hash.slice(1) === h) return;
    try { history.replaceState(history.state, '', location.pathname + location.search + (h ? '#' + h : '')); } catch (e) { /* page encadrée */ }
  }
  function fromHash() {
    const m = /^#(carte|groupe)=(.+)$/.exec(location.hash);
    if (!m || !N) return;
    let name; try { name = decodeURIComponent(m[2]).replace(/_/g, ' '); } catch (e) { return; }
    if (m[1] === 'carte') {
      let i = N.findIndex((n) => n.label === name);
      if (i < 0) i = N.findIndex((n) => n.norm === norm(name));
      if (i >= 0) { hidden.delete(N[i].rarity); syncLegend(); selectCard(i, true); }
    } else {
      const g = GR.find((x) => x.name === name) || GR.find((x) => x.name && norm(x.name) === norm(name)) || (/^\d+$/.test(name) ? GR[+name] : null);
      if (g) selectGroup(g.id, true);
    }
  }
  addEventListener('hashchange', fromHash);
  // bouton « Copier le lien » de la fiche
  $('share').addEventListener('click', async () => {
    const b = $('share'), label = b.querySelector('.t');
    try { await navigator.clipboard.writeText(location.href); label.textContent = 'Lien copié'; }
    catch (e) { label.textContent = 'Copiez l’adresse'; }
    setTimeout(() => { label.textContent = 'Lien'; }, 1800);
  });
  // clavier : Échap ferme la fiche
  document.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog[open]') || e.target.matches('input, textarea') || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Escape') clearSel();
  });
  $('brand').addEventListener('click', (e) => { e.preventDefault(); if (!N) return; clearSel(); const v = fitView(); animateTo(v.x, v.y, v.k, false); });

  // ---- encarts
  for (const b of document.querySelectorAll('[data-open]')) b.addEventListener('click', () => $(b.dataset.open).showModal());
  for (const d of document.querySelectorAll('dialog')) {
    d.querySelector('.dlg-close').addEventListener('click', () => d.close());
    d.addEventListener('click', (e) => { if (e.target === d) d.close(); }); // clic sur le fond
  }

  // ---- recherche
  const q = $('q'), sugg = $('sugg');
  if (phone.matches) q.placeholder = 'Chercher une carte ou un groupe';
  let matches = [], active = 0;
  // suggestions : groupes nommés d'abord (3 au plus), puis cartes, les plus centrales d'abord ; { g: id } ou { c: index }
  function renderSugg() {
    sugg.textContent = '';
    matches.forEach((m, k) => {
      const li = document.createElement('li'), t = document.createElement('span'), n = document.createElement('span');
      li.setAttribute('role', 'option'); li.setAttribute('aria-selected', String(k === active));
      t.className = 't'; n.className = 'n';
      if (m.g != null) {
        const g = GR[m.g];
        t.textContent = groupName(g); n.textContent = `groupe · ${fmt.format(g.size)} cartes`;
        li.append(gdot(g.id), t, n);
      } else {
        t.textContent = N[m.c].label; n.textContent = `${fmt.format(N[m.c].buyers)} acheteurs`;
        li.append(rarTag(N[m.c].rarity), t, n);
      }
      li.addEventListener('mousedown', (e) => { e.preventDefault(); choose(m); });
      sugg.append(li);
    });
    sugg.hidden = !matches.length; q.setAttribute('aria-expanded', String(!!matches.length));
  }
  function choose(m) {
    matches = []; renderSugg(); q.blur();
    if (m.g != null) { q.value = groupName(GR[m.g]); selectGroup(m.g, true); return; }
    q.value = N[m.c].label; hidden.delete(N[m.c].rarity); syncLegend(); selectCard(m.c, true);
  }
  q.addEventListener('input', () => {
    if (!N) return;
    const s = norm(q.value.trim());
    active = 0;
    if (s.length < 2) { matches = []; return renderSugg(); }
    const groups = GR.filter((g) => g.name && norm(g.name).includes(s)).sort((a, b) => b.size - a.size).slice(0, 3).map((g) => ({ g: g.id }));
    const starts = [], contains = [];
    for (let k = order.length - 1; k >= 0 && starts.length < 8; k--) {
      const i = order[k], l = N[i].norm;
      if (l.startsWith(s)) starts.push(i); else if (l.includes(s)) contains.push(i);
    }
    matches = groups.concat(starts.concat(contains).map((c) => ({ c }))).slice(0, 9);
    renderSugg();
  });
  q.addEventListener('keydown', (e) => {
    if (!matches.length) return;
    if (e.key === 'ArrowDown') { active = (active + 1) % matches.length; renderSugg(); e.preventDefault(); }
    if (e.key === 'ArrowUp') { active = (active - 1 + matches.length) % matches.length; renderSugg(); e.preventDefault(); }
    if (e.key === 'Enter') { choose(matches[active]); e.preventDefault(); }
    if (e.key === 'Escape') { matches = []; renderSugg(); }
  });
  q.addEventListener('blur', () => { matches = []; renderSugg(); });

  // ---- réglages
  // résumé affiché quand les filtres sont repliés, ex. « Groupe · 6/6 raretés »
  function syncSummary() {
    const total = $('legend').children.length, shown = total - [...$('legend').children].filter((b) => hidden.has(b.dataset.r)).length;
    $('rar-count').textContent = `${shown} / ${total}`;
    $('ctl-sum').textContent = `${colorMode === 'group' ? 'Groupe' : 'Rareté'} · ${shown}/${total} raretés`;
    $('dock-ctl-n').textContent = shown < total ? `${shown}/${total}` : ''; // bouton « Filtres » (téléphone)
  }
  function syncLegend() { for (const b of $('legend').children) b.setAttribute('aria-pressed', String(!hidden.has(b.dataset.r))); syncSummary(); dirty = true; }
  function setColorMode(m) {
    colorMode = m;
    for (const b of $('color-mode').children) b.setAttribute('aria-pressed', String(b.dataset.v === m));
    $('color-hint').textContent = m === 'group'
      ? 'Une couleur par groupe (gris : moins de 5 cartes) ; vue de loin, une par famille de groupes. En zoomant, l’anneau autour du point donne la rareté.'
      : 'Une couleur par rareté.';
    syncSummary();
    dirty = true;
  }
  for (const b of $('color-mode').children) b.addEventListener('click', () => setColorMode(b.dataset.v));
  function setCollapsed(c) {
    $('controls').classList.toggle('collapsed', c);
    const t = $('ctl-toggle');
    t.textContent = c ? '+' : '−'; t.setAttribute('aria-expanded', String(!c)); t.setAttribute('aria-label', c ? 'Déplier les filtres' : 'Replier les filtres');
  }
  $('ctl-toggle').addEventListener('click', () => setCollapsed(!$('controls').classList.contains('collapsed')));
  setCollapsed(false);
  // téléphone : les filtres sont une feuille du bas (un seul cran, leur hauteur), ouverte par « Filtres » en bas
  const filt = makeSheet($('controls'), {
    snaps: () => [0], closed: () => $('controls').offsetHeight, scroller: () => $('ctl-body'), onClose: () => closeFilters(),
  });
  function openFilters() {
    if (!phone.matches) return setCollapsed(false); // grand écran : panneau fixe, déplié
    $('controls').classList.add('open'); $('dock-ctl').setAttribute('aria-pressed', 'true'); filt.show(0);
  }
  function closeFilters() { $('controls').classList.remove('open'); $('dock-ctl').setAttribute('aria-pressed', 'false'); filt.reset(); }
  $('dock-ctl').addEventListener('click', () => (filt.open && !filt.closing ? filt.close() : openFilters()));
  $('ctl-close').addEventListener('click', () => filt.close());

  // ---- zoom par boutons, autour du centre de l'écran
  function zoomBy(f) { if (N) animateTo(cam.x, cam.y, clampK(cam.k * f), false); }
  $('zoom-in').addEventListener('click', () => zoomBy(1.8));
  $('zoom-out').addEventListener('click', () => zoomBy(1 / 1.8));
  $('zoom-fit').addEventListener('click', () => { if (!N) return; const v = fitView(); animateTo(v.x, v.y, v.k, false); });

  // ---- thème clair / sombre : suit le système, jusqu'à ce qu'on choisisse (retenu par le navigateur)
  const THEME_KEY = 'wikimap-theme';
  const isDark = () => { const t = document.documentElement.dataset.theme; return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches; };
  function syncThemeBtn() {
    const b = $('theme'), d = isDark();
    b.classList.toggle('is-dark', d); b.setAttribute('aria-label', d ? 'Passer en thème clair' : 'Passer en thème sombre'); b.title = b.getAttribute('aria-label');
    $('ctl-theme').classList.toggle('is-dark', d); $('ctl-theme').setAttribute('aria-label', b.getAttribute('aria-label'));
  }
  try { const t = localStorage.getItem(THEME_KEY); if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; } catch (e) { /* stockage indisponible */ }
  $('theme').addEventListener('click', () => {
    const t = isDark() ? 'light' : 'dark';
    document.documentElement.dataset.theme = t; // l'observateur relit les couleurs
    try { localStorage.setItem(THEME_KEY, t); } catch (e) { /* stockage indisponible */ }
  });
  $('ctl-theme').addEventListener('click', () => $('theme').click()); // téléphone : en bas de la feuille des filtres

  // ---- pied de page : blocs de chiffres
  function footer(g) {
    const d = g.data || {}, big = GR.filter((x) => x.size >= SMALL).length;
    const day = (s) => (s ? new Date(s + 'T12:00:00') : null);
    const d0 = day(d.first_sale), d1 = day(d.last_sale);
    const period = d0 && d1 ? `${fmtDay.format(d0).replace('/', '.')} → ${fmtDay.format(d1).replace('/', '.')}.${String(d1.getFullYear()).slice(2)}` : '?';
    const stats = [
      [fmt.format(N.length), 'Cartes'], [big, 'Groupes'], [compact(d.purchases || 0), 'Achats'],
      [fmt.format(d.collectors || 0), 'Collectionneurs'], [period, 'Période des ventes'],
    ];
    const box = $('foot-data'); box.textContent = '';
    for (const [v, l] of stats) {
      const s = document.createElement('div'), b = document.createElement('b'), c = document.createElement('span');
      s.className = 'stat'; b.textContent = v; c.className = 'cap'; c.textContent = l; s.append(b, c); box.append(s);
    }
    if (d0 && d1) box.lastChild.title = `Ventes du ${fmtDate.format(d0)} au ${fmtDate.format(d1)}`;
    // compteur de visites (worker/index.js) : masqué tant qu'il n'a pas répondu, et s'il ne répond pas
    const v = document.createElement('div'), vb = document.createElement('b'), vc = document.createElement('span');
    v.className = 'stat'; v.id = 'stat-visits'; v.hidden = true; vc.className = 'cap'; vc.textContent = 'Visites'; v.append(vb, vc); box.append(v);
    countVisit();
  }
  // une visite par session de navigateur (un rechargement ne compte pas) ; ni cookie ni identifiant
  function countVisit() {
    let counted = false;
    try { counted = sessionStorage.getItem('wikimap-visit') === '1'; } catch (e) { /* stockage indisponible */ }
    fetch('api/visit', { method: counted ? 'GET' : 'POST' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
      .then((d) => {
        try { sessionStorage.setItem('wikimap-visit', '1'); } catch (e) { /* stockage indisponible */ }
        const el = $('stat-visits'); el.querySelector('b').textContent = fmt.format(d.visits); el.hidden = false;
      })
      .catch(() => {}); // pas de compteur (aperçu, serveur local) : le bloc reste masqué
  }

  // ---- chargement
  readColors(); resize(); setColorMode('group');
  // polices du canvas : chargées explicitement, puis on redessine les étiquettes dans la bonne police
  if (document.fonts) Promise.all([`500 11.5px ${fonts.body}`, `700 12px ${TAG_FONT}`].map((f) => document.fonts.load(f)))
    .then(() => { labelCache.clear(); textWidth.clear(); dirty = true; }, () => {});
  // ?carte=75 charge data/graph-75.json (autre seuil d'acheteurs) ; sans paramètre, data/graph.json
  const carte = (new URLSearchParams(location.search).get('carte') || '').match(/^\d+$/);
  fetch(carte ? `data/graph-${carte[0]}.json` : 'data/graph.json').then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }).then((g) => {
    N = g.nodes; E = g.edges; GR = g.groups; layouts = g.layouts || {};
    const names = Object.keys(layouts);
    if (!names.length) throw new Error('aucune disposition calculée');
    // familles : leurs groupes (rang de chacun dans sa famille, du plus grand au plus petit), taille et nom. Une carte
    // calculée sans redécoupage (archive ?carte=75) n'en a pas : chaque groupe est alors sa propre famille.
    const fam0 = 1 + Math.max(-1, ...GR.map((x) => (x.family == null ? -1 : x.family)));
    FAM = [];
    for (const grp of [...GR].sort((a, b) => b.size - a.size)) {
      if (grp.family == null) grp.family = fam0 + grp.id;
      const f = FAM[grp.family] || (FAM[grp.family] = { id: grp.family, groups: [], size: 0 });
      grp.rank = f.groups.length; f.groups.push(grp.id); f.size += grp.size;
    }
    // nom de la famille : celui de names.json (graph.families), à défaut celui de son plus grand groupe
    const famNames = new Map((g.families || []).map((x) => [x.id, x.name]));
    FAM.forEach((f) => { f.name = famNames.get(f.id) || groupName(GR[f.groups[0]]); });
    famOrder = FAM.filter(Boolean).sort((a, b) => b.size - a.size);
    N.forEach((n) => { n.norm = norm(n.label); });
    interE = E.filter(([a, b]) => N[a].group !== N[b].group);
    adj = N.map(() => []);
    for (const [a, b, w, co] of E) { adj[a].push([b, w, co]); adj[b].push([a, w, co]); }
    adj.forEach((l) => l.sort((p, q) => q[1] - p[1]));
    order = N.map((_, i) => i).sort((a, b) => N[a].strength - N[b].strength); // faibles d'abord, centrales dessus
    sMax = N[order[Math.floor(order.length * 0.9)]].strength;
    kMin = 1.4 / N.map((n) => n.size).sort((a, b) => a - b)[N.length >> 1];
    const buys = N.map((n) => n.buyers).sort((a, b) => a - b);
    buyLo = Math.min(buys[0], (g.params && g.params.min_buyers) || buys[0]); buyHi = buys[buys.length - 1]; buyMed = buys[buys.length >> 1];
    if (useGL) try { glr.setGraph(N.length, posArray(), Float32Array.from(order), flat(E.filter(([a, b]) => N[a].group === N[b].group)), flat(interE)); } catch (e) { glFail(e); }
    readColors();

    const counts = {};
    N.forEach((n) => { counts[n.rarity] = (counts[n.rarity] || 0) + 1; });
    // une ligne par rareté : étiquette, part des cartes (barre, relative à la plus nombreuse), nombre, case
    const cMax = Math.max(...Object.values(counts));
    for (const r of RARITIES) {
      if (!counts[r]) continue;
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'rrow'; b.dataset.r = r; b.setAttribute('aria-pressed', 'true');
      b.setAttribute('aria-label', `${r} : ${fmt.format(counts[r])} cartes`);
      b.innerHTML = '<span class="bar"><i></i></span><span class="n"></span><span class="box"></span>';
      b.prepend(rarTag(r));
      b.querySelector('.bar i').style.width = Math.max(2, Math.round(counts[r] / cMax * 100)) + '%';
      b.querySelector('.n').textContent = fmt.format(counts[r]);
      b.addEventListener('click', () => { hidden.has(r) ? hidden.delete(r) : hidden.add(r); syncLegend(); });
      $('legend').append(b);
    }
    syncSummary();
    if (names.length > 1) {
      for (const name of names) {
        const b = document.createElement('button');
        b.type = 'button'; b.dataset.v = name; b.textContent = name.charAt(0).toUpperCase() + name.slice(1);
        b.addEventListener('click', () => setLayout(name));
        $('layout-mode').append(b);
      }
      $('layout-box').hidden = false;
    }
    footer(g);
    setLayout(names[0]);
    $('status').hidden = true; requestAnimationFrame(loop);
    fromHash(); // lien partagé : ouvre directement la carte ou le groupe
  }).catch((err) => {
    $('status').textContent = `La carte n'a pas pu être chargée (${err.message}).`;
    $('foot-data').textContent = 'Données indisponibles';
  });
})();
