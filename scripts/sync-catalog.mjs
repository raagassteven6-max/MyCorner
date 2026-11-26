/* MyCorner weekly sync, run by GitHub Actions (see .github/workflows/weekly-sync.yml).

   It does NOT contain its own copy of the sync logic. It loads the real sync code out of index.html and runs it
   headlessly, so the weekly job and the Sync button in the app always behave the same and write the same format.

   Steps: read catalog.json -> sync every enabled provider (only new videos and changed playlists are fetched)
          -> write catalog.json again, but only if something actually changed. */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/* The app is a web page, so its code expects a browser. These stand-ins let it run in plain Node without a page. */
function installBrowserStandIns() {
  const dummy = () => new Proxy(function () {}, {
    get: (t, k) => k === "classList" ? { add() {}, remove() {} } : k === "dataset" ? {} : dummy(),
    apply: () => dummy(), set: () => true
  });
  const mem = {};
  const set = (k, v) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  set("document", { querySelector: () => dummy(), querySelectorAll: () => [], addEventListener() {}, createElement: () => dummy(), head: dummy(), title: "" });
  set("localStorage", { getItem: k => k in mem ? mem[k] : null, setItem: (k, v) => { mem[k] = String(v); }, removeItem: k => { delete mem[k]; } });
  set("location", { hash: "#/", protocol: "file:", origin: "null" }); // "file:" stops the app from trying to download catalog.json itself
  set("addEventListener", () => {});
  set("scrollTo", () => {});
  set("scrollY", 0);
}

/* A short fingerprint of the parts of the catalog visitors can see, so an unchanged week does not create an empty commit. */
function fingerprint(snap) {
  return JSON.stringify(Object.keys(snap.catalog).sort().map(id => {
    const c = snap.catalog[id];
    return [id, Object.keys(c.videos).sort(), Object.keys(c.playlists).sort().map(k => [k, c.playlists[k].count, c.playlists[k].items]), c.olderToken, c.complete];
  }));
}

export async function run({ htmlPath = "index.html", catalogPath = "catalog.json", apiKey = "", log = console.log } = {}) {
  if (!apiKey) throw new Error("No YouTube API key was given.\nAdd it to the repository as a secret named YT_API_KEY (Settings > Secrets and variables > Actions).");
  if (!existsSync(catalogPath)) throw new Error(`${catalogPath} was not found.\nExport it once from the app (Export catalog.json) and upload it to the repository first. The weekly job adds to it.`);
  if (!existsSync(htmlPath)) throw new Error(`${htmlPath} was not found.\nThe weekly job reads the app's sync code from that file.`);

  const html = readFileSync(htmlPath, "utf8");
  const code = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
  if (!code) throw new Error(`Could not find the app's script inside ${htmlPath}.`);
  installBrowserStandIns();
  const app = new Function(code + "\nreturn { S, initStorage, syncProvider, cleanSnapshot, buildSnapshot, applySnapshot };")();

  await app.initStorage(); await new Promise(r => setTimeout(r, 20)); // let the app finish its own start-up before loading data into it
  const before = readFileSync(catalogPath, "utf8");
  let clean = null;
  try { clean = app.cleanSnapshot(JSON.parse(before)); } catch { /* reported below */ }
  if (!clean) throw new Error(`${catalogPath} is not a valid MyCorner catalog.\nRe-export it from the app with Export catalog.json.`);
  app.applySnapshot(clean, true);
  app.S.settings.apiKey = apiKey;
  const fpBefore = fingerprint(app.buildSnapshot());

  const failed = [], providers = app.S.providers.filter(p => p.enabled);
  log(`Syncing ${providers.length} provider(s)...`);
  for (const p of providers) {
    log(`\n== ${p.name} ==`);
    await app.syncProvider(p);
    const lines = app.S.syncLog.slice(); lines.forEach(l => log("  " + String(l).replace(/\n/g, "\n  ")));
    if (lines.some(l => /Stopped: /.test(String(l)))) failed.push(p.name); // log lines start with a clock time, so look inside the line
  }

  const snap = app.buildSnapshot(), changed = fingerprint(snap) !== fpBefore;
  if (changed) { writeFileSync(catalogPath, JSON.stringify(snap)); log(`\nWrote ${catalogPath} with the new videos and playlists.`); }
  else log(`\nNothing new was saved, so ${catalogPath} was left as it is.`);
  if (failed.length) log(`\nThese providers did not finish: ${failed.join(", ")}.\nWhatever was fetched before the problem was kept. Their messages are above.`);
  return { changed, failed };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run({ apiKey: process.env.YT_API_KEY || "" })
    .then(r => { process.exitCode = r.failed.length ? 1 : 0; })
    .catch(e => { console.error("\nWeekly sync could not start:\n" + e.message); process.exitCode = 1; });
}
