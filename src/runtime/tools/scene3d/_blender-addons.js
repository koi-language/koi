/**
 * Blender add-ons the user installs into Braxil (Settings > 3D): a phone
 * camera (VirtuCamera...), a tracker, any add-on that works on the scene.
 * They live in ~/.koi/blender-addons/addons (one module each) with a
 * registry (addons.json: name, version, enabled). Braxil's Blender always
 * starts clean (--factory-startup), so the live stage enables the enabled
 * ones itself at start (KOI_BLENDER_ADDONS, read by _build-scene-py.js).
 * Both kinds load: a legacy add-on (bl_info) and a 4.2+ extension
 * (blender_manifest.toml), as a .zip or a single .py.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { ensureBlender } from './_blender.js';

export function addonsRoot() {
  return path.join(os.homedir(), '.koi', 'blender-addons');
}

export function addonsDir() {
  return path.join(addonsRoot(), 'addons');
}

const regPath = () => path.join(addonsRoot(), 'addons.json');

function readReg() {
  try {
    const r = JSON.parse(fs.readFileSync(regPath(), 'utf8'));
    return Array.isArray(r?.addons) ? r.addons : [];
  } catch {
    return [];
  }
}

function writeReg(list) {
  fs.mkdirSync(addonsRoot(), { recursive: true });
  fs.writeFileSync(regPath(), JSON.stringify({ addons: list }, null, 2), 'utf8');
}

/** Installed add-ons (those whose files are still there). */
export function listAddons() {
  return readReg().filter((a) => a?.module && fs.existsSync(path.join(addonsDir(), a.file || a.module)));
}

/** What a Blender that should carry the user's add-ons gets in its env. */
export function addonsEnv() {
  const modules = listAddons().filter((a) => a.enabled !== false).map((a) => a.module);
  return modules.length ? { KOI_BLENDER_ADDONS: JSON.stringify({ dir: addonsDir(), modules }) } : {};
}

/** A key that changes whenever the set of enabled add-ons does (a pooled
 *  Blender started with another set must not be reused). */
export function addonsSignature() {
  return listAddons().filter((a) => a.enabled !== false).map((a) => `${a.module}@${a.installedAt || ''}`).join(',');
}

function moduleName(raw) {
  let m = String(raw || 'addon').replace(/[^A-Za-z0-9_]/g, '_');
  if (/^[0-9]/.test(m)) m = `_${m}`;
  return m;
}

function extractZip(zip, dest) {
  fs.mkdirSync(dest, { recursive: true });
  // bsdtar (macOS, Windows 10+) reads zip; unzip elsewhere.
  for (const [cmd, args] of [['tar', ['-xf', zip, '-C', dest]], ['unzip', ['-q', '-o', zip, '-d', dest]]]) {
    const r = spawnSync(cmd, args, { stdio: 'ignore' });
    if (r.status === 0) return true;
  }
  return false;
}

/** The package inside an extracted zip: the shallowest folder with an
 *  __init__.py (the zip root itself for an extension). */
function findPackage(root) {
  let level = [root];
  for (let depth = 0; depth < 4 && level.length; depth++) {
    for (const d of level) if (fs.existsSync(path.join(d, '__init__.py'))) return d;
    const next = [];
    for (const d of level) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory() && e.name !== '__MACOSX' && !e.name.startsWith('.')) next.push(path.join(d, e.name));
      }
    }
    level = next;
  }
  return null;
}

function manifestId(dir) {
  try {
    const txt = fs.readFileSync(path.join(dir, 'blender_manifest.toml'), 'utf8');
    for (const line of txt.split(/\r?\n/)) {
      const [k, ...v] = line.split('=');
      if (k?.trim() === 'id') return v.join('=').trim().replace(/^["']|["']$/g, '');
    }
  } catch { /* no manifest: a legacy add-on */ }
  return null;
}

// Reads the add-on's name / version / description and really enables it once
// in a clean Blender: what does not load is never installed.
const PROBE_PY = String.raw`
import sys, os, json, ast, addon_utils
d, mod = sys.argv[-2], sys.argv[-1]
sys.path.insert(0, d)
info = {"name": mod, "version": "", "description": ""}
p = os.path.join(d, mod)
try:
    man = os.path.join(p, "blender_manifest.toml")
    if os.path.isdir(p) and os.path.exists(man):
        import tomllib
        with open(man, "rb") as f:
            m = tomllib.load(f)
        info.update(name=m.get("name") or mod, version=str(m.get("version") or ""), description=m.get("tagline") or "")
    else:
        init = os.path.join(p, "__init__.py") if os.path.isdir(p) else p + ".py"
        with open(init, encoding="utf-8", errors="replace") as f:
            tree = ast.parse(f.read())
        for n in tree.body:
            if isinstance(n, ast.Assign) and any(getattr(t, "id", "") == "bl_info" for t in n.targets):
                b = ast.literal_eval(n.value)
                v = b.get("version") or ()
                info.update(name=b.get("name") or mod, version=".".join(str(x) for x in v) if isinstance(v, (tuple, list)) else str(v),
                            description=b.get("description") or "")
except Exception:
    pass
# Compiled parts are built for one Python: an add-on made for another
# Blender (Blender 5 = Python 3.13, Braxil's 4.5 = 3.11) cannot load here.
import glob, re
tags = set()
for f in glob.glob(os.path.join(p, "**", "*.so"), recursive=True) + glob.glob(os.path.join(p, "**", "*.pyd"), recursive=True):
    t = re.search(r"\.(?:cpython-|cp)(\d)(\d+)", os.path.basename(f))
    if t:
        tags.add(t.group(1) + "." + t.group(2))
mine = "%d.%d" % sys.version_info[:2]
if tags and mine not in tags:
    import bpy
    info.update(ok=False, code="python", needs=sorted(tags), have=mine, blender=bpy.app.version_string.split(" ")[0])
    print("ADDON_JSON " + json.dumps(info), flush=True)
    sys.exit(0)
errs = []
try:
    m = addon_utils.enable(mod, default_set=True, handle_error=lambda e: errs.append(repr(e)))
    info["ok"] = bool(m) and not errs
except Exception as e:
    errs.append(repr(e))
    info["ok"] = False
info["error"] = "; ".join(errs)[:800]
print("ADDON_JSON " + json.dumps(info), flush=True)
`;

async function probe(dir, mod) {
  const { bin } = await ensureBlender();
  const script = path.join(os.tmpdir(), `koi-addon-probe-${process.pid}.py`);
  fs.writeFileSync(script, PROBE_PY, 'utf8');
  return new Promise((resolve) => {
    const p = spawn(bin, ['-b', '--factory-startup', '-noaudio', '-P', script, '--', dir, mod], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), 60000);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', () => {
      clearTimeout(timer);
      const line = out.split('\n').find((l) => l.startsWith('ADDON_JSON '));
      try {
        resolve(line ? JSON.parse(line.slice(11)) : { ok: false, error: out.slice(-800) });
      } catch {
        resolve({ ok: false, error: out.slice(-800) });
      }
    });
  });
}

/** Installs an add-on from a .zip or .py file; replaces one with the same
 *  module. Nothing is installed when it does not load in Blender. */
export async function installAddon(src) {
  if (!src || !fs.existsSync(src)) return { success: false, error: 'file not found' };
  const ext = path.extname(src).toLowerCase();
  if (ext !== '.zip' && ext !== '.py') return { success: false, error: 'not a .zip or .py add-on' };
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'koi-addon-'));
  try {
    let mod;
    let file;
    if (ext === '.py') {
      mod = moduleName(path.basename(src, '.py'));
      file = `${mod}.py`;
      fs.copyFileSync(src, path.join(stage, file));
    } else {
      const raw = path.join(stage, '_zip');
      if (!extractZip(src, raw)) return { success: false, error: 'could not open the zip' };
      const pkg = findPackage(raw);
      if (!pkg) return { success: false, error: 'no Blender add-on in this zip (no __init__.py)' };
      mod = moduleName(manifestId(pkg) || (pkg === raw ? path.basename(src, '.zip') : path.basename(pkg)));
      file = mod;
      fs.renameSync(pkg, path.join(stage, mod));
    }
    const info = await probe(stage, mod);
    if (info.code === 'python') {
      return {
        success: false, code: 'pythonMismatch', needs: info.needs, have: info.have, blender: info.blender,
        error: `this add-on is built for Python ${info.needs.join(', ')} (another Blender version); Braxil's Blender ${info.blender} uses Python ${info.have}`,
      };
    }
    if (!info.ok) return { success: false, error: `the add-on does not load in Blender: ${info.error || 'unknown error'}` };
    fs.mkdirSync(addonsDir(), { recursive: true });
    const dest = path.join(addonsDir(), file);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(path.join(stage, file), dest, { recursive: true });
    const entry = {
      module: mod, file, name: info.name || mod, version: info.version || '', description: info.description || '',
      enabled: true, installedAt: new Date().toISOString(), source: path.basename(src),
    };
    writeReg([...readReg().filter((a) => a.module !== mod), entry]);
    return { success: true, addon: entry };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export function setAddonEnabled(mod, enabled) {
  const list = readReg();
  const a = list.find((x) => x.module === mod);
  if (!a) return { success: false, error: `no add-on "${mod}"` };
  a.enabled = !!enabled;
  writeReg(list);
  return { success: true, addon: a };
}

export function removeAddon(mod) {
  const list = readReg();
  const a = list.find((x) => x.module === mod);
  if (!a) return { success: false, error: `no add-on "${mod}"` };
  fs.rmSync(path.join(addonsDir(), a.file || a.module), { recursive: true, force: true });
  writeReg(list.filter((x) => x.module !== mod));
  return { success: true };
}
