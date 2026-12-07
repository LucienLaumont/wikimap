"""names.py — donne leur nom aux familles et aux groupes de la map à partir de pipeline/names.json.

    python pipeline/names.py [graph.json] [names.json]   (depuis la racine : réapplique les noms de
                                  pipeline/<names.json> à site/data/<graph.json>,
                                  après une correction de names.json, sans tout recalculer)

graph.py appelle apply_names() à chaque recalcul. Un nom est rattaché à des cartes, pas à un
numéro de groupe (les numéros changent d'un calcul à l'autre) : il va au groupe (ou à la famille)
qui contient au moins la moitié de ses cartes encore présentes sur la map. En cas de concurrence,
la meilleure correspondance passe d'abord ; un groupe ne reçoit qu'un nom. Les groupes de 5 cartes
ou plus restés sans nom sont listés pour être nommés à la main.

Familles : les grands ensembles de groupes (groupe Louvain d'origine, avant redécoupage), dont le
nom s'affiche vue de loin. Seules celles de plusieurs groupes ont besoin d'un nom : une famille
d'un seul groupe prend celui du groupe (map.js).
"""
import json, pathlib, sys

HERE = pathlib.Path(__file__).parent
DATA = pathlib.Path(__file__).resolve().parent.parent / 'site' / 'data'
MIN_SHARE = 0.5


def _assign(entries, owner_of):
    """owner_of : carte -> groupe (ou famille). Renvoie {groupe: nom} et la liste des noms non replacés."""
    candidates = []
    for k, e in enumerate(entries):
        present = [owner_of[c] for c in e['cards'] if c in owner_of]
        if not present: continue
        for gid in set(present):
            share = present.count(gid) / len(present)
            if share >= MIN_SHARE: candidates.append((share, len(present), k, gid))
    used, named = set(), {}
    for share, _, k, gid in sorted(candidates, reverse=True):
        if k in used or gid in named: continue
        used.add(k); named[gid] = entries[k]['name']
    return named, [e['name'] for k, e in enumerate(entries) if k not in used]


def apply_names(graph, names='names.json'):  # names : fichier de noms dans pipeline/ (un par carte)
    path = HERE / names
    data = json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}
    group_of = {n['id']: n['group'] for n in graph['nodes']}
    named, lost = _assign(data.get('groups', []), group_of)
    for g in graph['groups']:
        g['name'] = named.get(g['id'])
    unnamed = [g for g in graph['groups'] if g['size'] >= 5 and not g['name']]
    print(f'noms : {len(named)} groupes nommés, {len(unnamed)} groupes de 5+ cartes sans nom, {len(lost)} noms non replacés')
    # familles (seulement si le calcul a redécoupé les groupes : sinon, pas de champ family)
    if all('family' in g for g in graph['groups']):
        family_of = {n['id']: graph['groups'][n['group']]['family'] for n in graph['nodes']}
        f_named, f_lost = _assign(data.get('families', []), family_of)
        graph['families'] = [{'id': f, 'name': f_named.get(f)} for f in sorted({g['family'] for g in graph['groups']})]
        multi = {}
        for g in graph['groups']: multi[g['family']] = multi.get(g['family'], 0) + 1
        f_unnamed = [f for f in graph['families'] if not f['name'] and multi[f['id']] > 1]
        print(f'familles : {len(f_named)} nommées, {len(f_unnamed)} de plusieurs groupes sans nom, {len(f_lost)} noms non replacés')
        lost += f_lost
    for g in unnamed: print(f"  sans nom : groupe {g['id']} ({g['size']} cartes) : {', '.join(g['top'][:4])}")
    for name in lost: print(f'  nom non replacé : {name}')
    return graph


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    GRAPH = DATA / (sys.argv[1] if len(sys.argv) > 1 else 'graph.json')
    g = apply_names(json.loads(GRAPH.read_text(encoding='utf-8')), *sys.argv[2:3])
    GRAPH.write_text(json.dumps(g, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
