'use strict';
// Pro tools for Caddy & Traefik Config Viewer:
//   1. auditProxyConfig: Offline Markdown route map, middleware chain, TLS/ACME and upstream audit.
//   2. diffProxyConfigs: Compare two Caddyfile or Traefik configs in Markdown.
//   3. exportRouteInventory: Non-destructive Markdown and CSV route and upstream inventory export.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const {
  parseProxyConfig,
  buildAuditMarkdown,
  buildDiffMarkdown,
  buildInventoryCsv,
  buildInventoryMarkdown,
} = require('./proxyview');

const MATCH_RE = /^(Caddyfile|.+\.Caddyfile|.+\.caddy|traefik\.(ya?ml|toml)|.+\.traefik\.(ya?ml|toml))$/i;

function uniquePath(targetPath) {
  if (!fs.existsSync(targetPath)) return targetPath;
  const dir = path.dirname(targetPath);
  const ext = path.extname(targetPath);
  const base = path.basename(targetPath, ext);
  for (let i = 1; i < 10000; i += 1) {
    const cand = path.join(dir, `${base}-${i}${ext}`);
    if (!fs.existsSync(cand)) return cand;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

async function resolveTargetUri(uri, provider, openLabel = 'Select Caddyfile, traefik.yml or traefik.toml file') {
  if (uri && uri.scheme) return uri;
  if (provider && provider.active && provider.active.uri) return provider.active.uri;
  const ed = vscode.window.activeTextEditor;
  if (ed && ed.document && MATCH_RE.test(path.basename(ed.document.uri.fsPath || ed.document.uri.path))) {
    return ed.document.uri;
  }
  const picked = await vscode.window.showOpenDialog({
    canSelectMany: false,
    filters: { 'Proxy Configs': ['yml', 'yaml', 'toml', 'caddy', 'Caddyfile'] },
    openLabel,
  });
  return picked && picked[0] ? picked[0] : null;
}

function listProxyConfigsInDir(dirPath, maxDepth = 4) {
  const out = [];
  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist' || e.name === 'build') continue;
      const full = path.join(dir, e.name);
      if (e.isFile() && MATCH_RE.test(e.name)) out.push(full);
      else if (e.isDirectory() && depth < maxDepth) walk(full, depth + 1);
    }
  }
  walk(dirPath, 0);
  return out.sort();
}

function createTools({ provider, pro, reach }) {
  async function auditProxyConfig(uri, opts = {}) {
    if (!(await pro.allowed('auditProxyConfig', opts))) return undefined;
    const target = await resolveTargetUri(uri, provider);
    if (!target) return undefined;

    const targetPath = target.fsPath;
    const isDir = target.scheme === 'file' && fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory();
    const files = isDir ? listProxyConfigsInDir(targetPath) : [targetPath];
    if (!files.length) {
      vscode.window.showInformationMessage('No Caddyfile, traefik.yml or traefik.toml files were found in this folder.');
      return undefined;
    }

    const entries = [];
    for (const f of files) {
      const buf = f === targetPath && target.scheme !== 'file'
        ? Buffer.from(await vscode.workspace.fs.readFile(target))
        : fs.readFileSync(f);
      const label = isDir ? path.relative(targetPath, f) : path.basename(f);
      entries.push({ fileName: label, parsed: parseProxyConfig(buf, path.basename(f)) });
    }
    const md = buildAuditMarkdown(entries);
    const doc = await vscode.workspace.openTextDocument({ content: md, language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: false });
    await pro.produced('auditProxyConfig');
    if (reach) reach.refresh();
    return { files: files.length, markdown: md };
  }

  async function diffProxyConfigs(uri, opts = {}) {
    if (!(await pro.allowed('diffProxyConfigs', opts))) return undefined;
    const left = await resolveTargetUri(uri, provider, 'Select baseline proxy config');
    if (!left) return undefined;

    let right = opts.compareUri || null;
    if (!right) {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        filters: { 'Proxy Configs': ['yml', 'yaml', 'toml', 'caddy', 'Caddyfile'] },
        openLabel: 'Select second proxy config to compare',
      });
      right = picked && picked[0] ? picked[0] : null;
    }
    if (!right) return undefined;

    const leftBuf = Buffer.from(await vscode.workspace.fs.readFile(left));
    const rightBuf = Buffer.from(await vscode.workspace.fs.readFile(right));
    const leftName = path.basename(left.fsPath || left.path);
    const rightName = path.basename(right.fsPath || right.path);
    const md = buildDiffMarkdown(
      leftName,
      parseProxyConfig(leftBuf, leftName),
      rightName,
      parseProxyConfig(rightBuf, rightName),
    );
    const doc = await vscode.workspace.openTextDocument({ content: md, language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: false });
    await pro.produced('diffProxyConfigs');
    if (reach) reach.refresh();
    return { markdown: md };
  }

  async function exportRouteInventory(uri, opts = {}) {
    if (!(await pro.allowed('exportRouteInventory', opts))) return undefined;
    const target = await resolveTargetUri(uri, provider);
    if (!target) return undefined;

    const targetPath = target.fsPath;
    const bytes = await vscode.workspace.fs.readFile(target);
    const baseName = path.basename(targetPath);
    const parsed = parseProxyConfig(Buffer.from(bytes), baseName);
    const stemRaw = baseName.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'proxy-config';
    const defaultOut = uniquePath(path.join(path.dirname(targetPath), `${stemRaw}.routes.csv`));
    const saveUri = opts.outPath
      ? vscode.Uri.file(uniquePath(opts.outPath))
      : await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(defaultOut),
        filters: { 'CSV Route Inventory': ['csv'] },
        saveLabel: 'Save Markdown and CSV route inventory',
      });
    if (!saveUri) return undefined;

    const csvPath = uniquePath(saveUri.fsPath);
    const dir = path.dirname(csvPath);
    const stem = path.basename(csvPath, '.csv').replace(/\.routes$/i, '');
    const mdPath = uniquePath(path.join(dir, `${stem}.routes.md`));

    fs.writeFileSync(csvPath, buildInventoryCsv(parsed), 'utf8');
    fs.writeFileSync(mdPath, buildInventoryMarkdown(parsed, baseName), 'utf8');

    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(mdPath));
    await vscode.window.showTextDocument(doc, { preview: false });
    await pro.produced('exportRouteInventory');
    if (reach) reach.refresh();
    return { files: [csvPath, mdPath], items: parsed.rows.length };
  }

  return { auditProxyConfig, diffProxyConfigs, exportRouteInventory };
}

module.exports = { createTools, uniquePath, listProxyConfigsInDir };
