"""Tests de l'application TaskFlow sur le cluster (bibliothèque standard Python uniquement).

usage :
  python scripts/test_api.py smoke       parcours fonctionnel complet de l'API (20 vérifications)
  python scripts/test_api.py probe 90    sonde de disponibilité pendant 90 s : lecture du Kanban
                                         + création/suppression d'une tâche toutes les 0,5 s,
                                         via l'application (chemin réel d'un utilisateur).
                                         À lancer pendant un test de panne (voir README § 4.3).
Variable d'environnement TASKFLOW_URL (défaut : http://localhost:3000).
"""
import json, os, sys, time, urllib.request, urllib.error
sys.stdout.reconfigure(encoding="utf-8")
from datetime import datetime

BASE = os.environ.get("TASKFLOW_URL", "http://localhost:3000").rstrip("/") + "/api"
PW = "TaskFlow2026!"


def call(method, path, body=None, token=None, timeout=30):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw.decode(errors="replace")


def login(email):
    s, b = call("POST", "/auth/login", {"email": email, "password": PW})
    assert s == 200, (s, b)
    return b["token"]


def check(label, cond, detail=""):
    print(("  OK   " if cond else "  FAIL ") + label + (f"  ({detail})" if detail and not cond else ""))
    if not cond:
        check.failed += 1
check.failed = 0


def smoke():
    s, b = call("GET", "/health")
    check("santé /api/health", s == 200 and b["status"] == "ok", b)
    alice = login("alice@acme.test")
    dave = login("dave@globex.test")
    check("connexion alice et dave", True)

    s, projects = call("GET", "/projects", token=alice)
    check("liste des projets Acme", s == 200 and len(projects) == 2, projects)
    pid = projects[0]["_id"]
    s, tasks = call("GET", f"/projects/{pid}/tasks", token=alice)
    check("Kanban (tâches du projet)", s == 200 and len(tasks) > 0, s)

    s, t = call("POST", f"/projects/{pid}/tasks", {"title": "Tâche de test cluster", "status": "todo", "priority": "high"}, token=alice)
    check("création de tâche", s == 201, (s, t))
    tid = t["_id"]
    s, t = call("PUT", f"/tasks/{tid}", {"description": "modifiée", "tags": ["cluster"]}, token=alice)
    check("modification de tâche (save ciblé shard)", s == 200 and t["description"] == "modifiée", (s, t))
    s, t = call("PATCH", f"/tasks/{tid}/move", {"status": "in_progress", "index": 0}, token=alice)
    check("déplacement Kanban (bulkWrite)", s == 200 and t["status"] == "in_progress" and t["position"] == 0, (s, t))
    s, t = call("POST", f"/tasks/{tid}/comments", {"text": "commentaire"}, token=alice)
    check("ajout de commentaire", s == 201 and len(t["comments"]) == 1, s)
    cid = t["comments"][0]["_id"]
    s, t = call("DELETE", f"/tasks/{tid}/comments/{cid}", token=alice)
    check("suppression de commentaire", s == 200 and len(t["comments"]) == 0, (s, t))

    s, _ = call("GET", f"/tasks/{tid}", token=dave)
    check("isolation : Dave (Globex) ne voit pas la tâche d'Acme -> 404", s == 404, s)
    s, gp = call("GET", "/projects", token=dave)
    check("isolation : Dave ne voit que les projets Globex", s == 200 and all(p["companyId"] != projects[0]["companyId"] for p in gp), gp)

    s, st = call("GET", f"/projects/{pid}/stats", token=alice)
    check("statistiques projet (agrégations)", s == 200, (s, st))
    s, act = call("GET", f"/projects/{pid}/activity", token=alice)
    check("journal d'activité (collection shardée)", s == 200 and len(act) > 0, s)
    s, mine = call("GET", "/tasks/mine", token=alice)
    check("Mes tâches", s == 200, s)
    s, co = call("GET", "/company", token=alice)
    check("tableau de bord entreprise (countDocuments)", s == 200, (s, co))

    s, _ = call("DELETE", f"/tasks/{tid}", token=alice)
    check("suppression de tâche", s == 204, s)

    email = f"owner{int(time.time())}@nouvelle.test"
    s, reg = call("POST", "/auth/register", {"companyName": "Nouvelle Boîte", "name": "Zoé", "email": email, "password": PW})
    check("inscription d'une nouvelle entreprise", s == 201, (s, reg))
    tok = reg["token"]
    s, p = call("POST", "/projects", {"name": "Premier projet"}, token=tok)
    check("création de projet (nouvelle entreprise)", s == 201, (s, p))
    s, t = call("POST", f"/projects/{p['_id']}/tasks", {"title": "Première tâche", "status": "todo"}, token=tok)
    check("création de tâche (nouvelle entreprise)", s == 201, (s, t))
    s, _ = call("DELETE", "/company", {"confirm": "SUPPRIMER"}, token=tok)
    check("suppression complète de l'entreprise (deleteMany multi-shards)", s in (200, 204), s)

    print(f"\n{'TOUS LES TESTS PASSENT' if not check.failed else str(check.failed) + ' ÉCHEC(S)'}")
    sys.exit(1 if check.failed else 0)


def probe(seconds):
    tok = login("alice@acme.test")
    _, projects = call("GET", "/projects", token=tok)
    pid = projects[0]["_id"]
    end = time.time() + seconds
    down_since = None
    outages, max_lat, n_ok, n_err = [], 0, 0, 0
    ts = lambda: datetime.now().strftime("%H:%M:%S.%f")[:-3]
    print(f"[{ts()}] sonde HTTP via l'application (lecture Kanban + création/suppression de tâche) pendant {seconds}s")
    i = 0
    while time.time() < end:
        i += 1
        t0 = time.time()
        try:
            s1, _ = call("GET", f"/projects/{pid}/tasks", token=tok, timeout=40)
            s2, t = call("POST", f"/projects/{pid}/tasks", {"title": f"probe {i}", "status": "todo"}, token=tok, timeout=40)
            ok = s1 == 200 and s2 == 201
            if ok:
                call("DELETE", f"/tasks/{t['_id']}", token=tok, timeout=40)
            err = None if ok else f"HTTP {s1}/{s2} {t if s2 != 201 else ''}"
        except Exception as e:
            ok, err = False, repr(e)
        lat = time.time() - t0
        if ok:
            n_ok += 1
            max_lat = max(max_lat, lat)
            if lat > 1:
                print(f"[{ts()}] ⚠ requêtes réussies mais lentes : {lat:.1f}s")
            if down_since:
                outages.append(time.time() - down_since)
                print(f"[{ts()}] ✔ RÉTABLI après {outages[-1]:.1f}s d'erreurs")
                down_since = None
            elif i % 20 == 0:
                print(f"[{ts()}] ok ({lat*1000:.0f} ms)")
        else:
            n_err += 1
            if not down_since:
                down_since = t0
                print(f"[{ts()}] ✖ ÉCHEC : {err}")
        time.sleep(0.5)
    print(f"\nbilan : {n_ok} cycles OK, {n_err} en erreur, coupures = {[round(o,1) for o in outages]}, latence max = {max_lat:.1f}s, panne en cours = {bool(down_since)}")


if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] not in ("smoke", "probe"):
        print(__doc__)
        sys.exit(2)
    if sys.argv[1] == "smoke":
        smoke()
    else:
        probe(int(sys.argv[2]) if len(sys.argv) > 2 else 90)
