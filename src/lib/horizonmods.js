'use strict';
/* Horizon mod registry (playhorizon.dev/mods). Only used by instances whose loader is "rust".
 * The launcher and the website both read one file, index.json, built by the registry repository's CI.
 * The index schema is parsed defensively (several field names accepted) because it may change between releases. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const P = require('./paths');
const { getJSON, download } = require('./net');

const INDEX_URL = 'https://horizon-rust.github.io/horizon-mods/index.json';
const CACHE = path.join(P.cache, 'horizon-index.json');
const TTL = 10 * 60 * 1000;
let memo = null, memoAt = 0;

// instance sub-folder for each content type (same names the Horizon game folder uses)
const TYPE_DIR = { mod: 'mods', resourcepack: 'resourcepacks', shader: 'shaderpacks' };
const dirFor = (inst, type) => path.join(P.instanceDir(inst.id), TYPE_DIR[type] || 'mods');

async function loadIndex() {
  if (memo && Date.now() - memoAt < TTL) return memo;
  try {
    memo = await getJSON(INDEX_URL);
    memoAt = Date.now();
    try { fs.writeFileSync(CACHE, JSON.stringify(memo)); } catch {}
  } catch (e) {
    if (fs.existsSync(CACHE)) { memo = JSON.parse(fs.readFileSync(CACHE, 'utf8')); memoAt = Date.now(); } else throw e;
  }
  return memo;
}

function rawEntries(idx) {
  if (Array.isArray(idx)) return idx;
  if (!idx || typeof idx !== 'object') return [];
  for (const k of ['mods', 'projects', 'entries', 'items', 'packages', 'index']) {
    const v = idx[k];
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') return Object.entries(v).map(([id, e]) => ({ id, ...e }));
  }
  for (const v of Object.values(idx)) if (Array.isArray(v) && v.length && typeof v[0] === 'object') return v;
  return [];
}

const extKind = (name) => {
  const n = String(name || '').toLowerCase();
  if (/\.(hmod|hnmod)$/.test(n)) return 'mod';
  if (n.endsWith('.hpack')) return 'modpack';
  if (n.endsWith('.hshader')) return 'shader';
  if (n.endsWith('.zip')) return 'resourcepack';
  return '';
};

function pickVersion(e) {
  let vs = e.versions || e.releases || null;
  if (vs && !Array.isArray(vs) && typeof vs === 'object') vs = Object.entries(vs).map(([version, v]) => ({ version, ...v }));
  if (Array.isArray(vs) && vs.length) {
    const latest = vs.find((v) => v.latest) || vs[vs.length - 1];
    return latest;
  }
  return e;
}

function normalize(e) {
  const v = pickVersion(e) || e;
  const f = v.file || e.file || (v.url ? v : null) || {};
  const url = f.url || f.download || f.href || v.url || '';
  const name = f.name || f.filename || f.file || (url ? decodeURIComponent(url.split('/').pop().split('?')[0]) : '');
  const id = String(e.id || e.slug || e.name || '');
  if (!id || !url || !name) return null;
  const kind = extKind(name) || String(e.kind || e.type || e.category || '').toLowerCase().replace(/s$/, '').replace('resource pack', 'resourcepack');
  const author = Array.isArray(e.authors) ? e.authors[0] : (e.author || e.owner || '');
  return {
    source: 'horizon', id,
    title: e.title || e.name || id,
    description: e.description || e.summary || '',
    icon: /^https:\/\//.test(e.icon || '') ? e.icon : '',
    author: typeof author === 'object' ? (author.name || author.login || '') : String(author || ''),
    downloads: Number(e.downloads) || 0,
    kind, version: String(v.version || e.version || ''),
    file: { name, url, sha256: f.sha256 || v.sha256 || e.sha256 || '' },
    requires: [].concat(v.requires || v.dependencies || e.requires || e.dependencies || []).map((d) => (typeof d === 'string' ? d : d && (d.id || d.mod))).filter(Boolean),
  };
}

async function all() {
  const idx = await loadIndex();
  const list = rawEntries(idx).map(normalize).filter(Boolean);
  if (!list.length) throw new Error('horizon_index_unreadable');
  return list;
}

/* ---- search (same result shape as mods.search) ---- */
async function search(inst, { type = 'mod', query = '', offset = 0, sort = 'relevance' }) {
  const q = String(query || '').trim().toLowerCase();
  let rows = (await all()).filter((m) => m.kind === type);
  if (q) rows = rows.filter((m) => (m.title + ' ' + m.id + ' ' + m.description + ' ' + m.author).toLowerCase().includes(q));
  if (sort === 'downloads') rows.sort((a, b) => b.downloads - a.downloads);
  else if (!q) rows.sort((a, b) => a.title.localeCompare(b.title));
  return {
    total: rows.length,
    hits: rows.slice(offset, offset + 20).map(({ source, id, title, description, icon, downloads, author }) => ({ source, id, title, description, icon, downloads, author })),
  };
}

/* ---- install ---- */
async function installOne(inst, type, id, mods, seen, onStatus) {
  if (seen.has(id)) return [];
  seen.add(id);
  const all_ = await all();
  const m = all_.find((x) => x.id === id);
  if (!m) throw new Error('no_compatible_version');
  const dest = path.join(dirFor(inst, type), path.basename(m.file.name));
  onStatus && onStatus(m.file.name);
  if (!fs.existsSync(dest)) {
    await download(m.file.url, dest);
    if (m.file.sha256) {
      const got = crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
      if (got.toLowerCase() !== String(m.file.sha256).toLowerCase()) { fs.rmSync(dest, { force: true }); throw new Error('checksum_mismatch'); }
    }
  }
  mods.remember(inst, type, path.basename(m.file.name), { title: m.title, icon: m.icon, source: 'horizon', projectId: m.id, version: m.version });
  const done = [path.basename(m.file.name)];
  if (type === 'mod') for (const dep of m.requires) { try { done.push(...await installOne(inst, 'mod', dep, mods, seen, onStatus)); } catch {} }
  return done;
}

function install(inst, { type = 'mod', id }, onStatus) {
  return installOne(inst, type, id, require('./mods'), new Set(), onStatus);
}

module.exports = { search, install, INDEX_URL };
