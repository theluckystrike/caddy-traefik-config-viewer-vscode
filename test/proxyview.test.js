'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  parseProxyConfig,
  detectFormat,
  buildAuditMarkdown,
  buildDiffMarkdown,
  buildInventoryCsv,
  buildInventoryMarkdown,
} = require('../src/proxyview');
const { ProxyViewModel } = require('../src/view');
const { editorHtml, csp } = require('../src/html');

const SAMPLES = path.join(__dirname, '..', 'samples');

describe('Caddy & Traefik Config Viewer parser', () => {
  it('detects Caddyfile, Traefik YAML and Traefik TOML formats', () => {
    assert.equal(detectFormat('api.example.com {\n  reverse_proxy :8080\n}', 'Caddyfile'), 'Caddyfile');
    assert.equal(detectFormat('entryPoints:\n  web:\n    address: ":80"', 'traefik.yml'), 'Traefik YAML');
    assert.equal(detectFormat('[entryPoints.web]\naddress = ":80"', 'traefik.toml'), 'Traefik TOML');
  });

  it('parses sample Caddyfile routes, snippets, TLS and static findings', () => {
    const buf = fs.readFileSync(path.join(SAMPLES, 'Caddyfile'));
    const parsed = parseProxyConfig(buf, 'Caddyfile');
    assert.equal(parsed.meta.format, 'Caddyfile');
    assert.ok(parsed.stats.routeCount >= 3);
    assert.ok(parsed.middlewares.some((m) => m.name === 'security_headers' && m.usedBy.length >= 2));
    assert.ok(parsed.findings.some((f) => f.rule === 'tls-insecure-skip-verify'));
    assert.ok(parsed.findings.some((f) => f.rule === 'missing-health-check'));
    assert.ok(parsed.findings.some((f) => f.rule === 'unused-snippet'));
  });

  it('parses sample traefik.yml routers, middlewares, ACME and findings', () => {
    const buf = fs.readFileSync(path.join(SAMPLES, 'traefik.yml'));
    const parsed = parseProxyConfig(buf, 'traefik.yml');
    assert.equal(parsed.meta.format, 'Traefik YAML');
    assert.equal(parsed.stats.routeCount, 2);
    assert.ok(parsed.findings.some((f) => f.rule === 'traefik-api-insecure'));
    assert.ok(parsed.findings.some((f) => f.rule === 'router-no-tls'));
    assert.ok(parsed.findings.some((f) => f.rule === 'unused-middleware'));
    assert.ok(parsed.tlsEntries.some((t) => t.name === 'letsencrypt'));
  });

  it('parses sample traefik.toml routers, services and health checks', () => {
    const buf = fs.readFileSync(path.join(SAMPLES, 'traefik.toml'));
    const parsed = parseProxyConfig(buf, 'traefik.toml');
    assert.equal(parsed.meta.format, 'Traefik TOML');
    assert.equal(parsed.stats.routeCount, 1);
    assert.equal(parsed.upstreams[0].service, 'web-svc');
    assert.ok(parsed.upstreams[0].healthCheck.includes('/ready'));
  });

  it('supports view model filtering, pagination and detail', () => {
    const parsed = parseProxyConfig(fs.readFileSync(path.join(SAMPLES, 'traefik.yml')), 'traefik.yml');
    const vm = new ProxyViewModel(parsed, 'traefik.yml', 1024);
    assert.equal(vm.summary().routeCount, 2);
    const filtered = vm.setFilter({ text: 'api-router', kind: 'route' });
    assert.equal(filtered, 1);
    const rows = vm.rows(0, 10);
    assert.equal(rows[0].name, 'api-router');
    const detail = vm.detail(rows[0].index);
    assert.equal(detail.name, 'api-router');
  });

  it('generates audit markdown, config diff, and CSV/MD inventories', () => {
    const c = parseProxyConfig(fs.readFileSync(path.join(SAMPLES, 'Caddyfile')), 'Caddyfile');
    const t = parseProxyConfig(fs.readFileSync(path.join(SAMPLES, 'traefik.yml')), 'traefik.yml');
    const audit = buildAuditMarkdown([{ fileName: 'Caddyfile', parsed: c }]);
    assert.ok(audit.includes('# Caddy & Traefik Proxy Config Audit'));
    const diff = buildDiffMarkdown('Caddyfile', c, 'traefik.yml', t);
    assert.ok(diff.includes('# Proxy Config Diff: Caddyfile vs traefik.yml'));
    const csv = buildInventoryCsv(t);
    assert.ok(csv.startsWith('line,kind,name,rule,target,tls,middlewares,risk'));
    const md = buildInventoryMarkdown(t, 'traefik.yml');
    assert.ok(md.includes('# Route & Upstream Inventory: traefik.yml'));
  });

  it('builds strict CSP webview HTML', () => {
    const html = editorHtml({ cspSource: 'vscode-webview://test', script: 'v.js', styleUri: 'v.css', title: 'Caddyfile', nonce: 'abc123' });
    assert.ok(html.includes("default-src 'none'"));
    assert.ok(csp('vscode-webview://test', 'abc123').includes("script-src 'nonce-abc123'"));
  });
});
