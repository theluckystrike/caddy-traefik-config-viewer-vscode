'use strict';
// Offline parser and static auditor for Caddyfile, traefik.yml/yaml and traefik.toml.
// Plain JavaScript, zero network or cloud calls, zero proxy binary execution.

function cleanScalar(v) {
  let s = String(v == null ? '' : v).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1);
  }
  return s;
}

function stripInlineComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function detectFormat(text, fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.toml')) return 'Traefik TOML';
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'Traefik YAML';
  if (lower.includes('caddy')) return 'Caddyfile';
  if (/^\s*\[(entryPoints|http|tcp|tls|api|certificatesResolvers)/m.test(text)) return 'Traefik TOML';
  if (/^\s*(entryPoints|http|tcp|certificatesResolvers|providers|api)\s*:/m.test(text)) return 'Traefik YAML';
  return 'Caddyfile';
}

function makeFinding(severity, category, rule, line, target, message) {
  return { severity, category, rule, line, target, message };
}

function parseCaddyfile(text) {
  const lines = text.split(/\r?\n/);
  const rows = [];
  const middlewares = [];
  const tlsEntries = [];
  const upstreams = [];
  const findings = [];
  const snippets = new Map();
  const seenHosts = new Map();

  let i = 0;
  let globalEmail = '';
  let autoHttps = 'on';

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = stripInlineComment(rawLine).trim();
    if (!trimmed) { i += 1; continue; }

    // Collect block if line ends with '{'
    if (trimmed.endsWith('{')) {
      const header = trimmed.slice(0, -1).trim();
      const startLine = i + 1;
      let depth = 1;
      const bodyLines = [];
      i += 1;
      while (i < lines.length && depth > 0) {
        const cur = stripInlineComment(lines[i]).trim();
        for (const ch of cur) {
          if (ch === '{') depth += 1;
          else if (ch === '}') depth -= 1;
        }
        if (depth > 0) bodyLines.push({ line: i + 1, text: cur, raw: lines[i] });
        i += 1;
      }
      const rawBlock = lines.slice(startLine - 1, i).join('\n');

      // Global options block: `{ ... }`
      if (!header) {
        let adminVal = 'localhost:2019';
        for (const b of bodyLines) {
          const parts = b.text.split(/\s+/);
          if (parts[0] === 'email' && parts[1]) globalEmail = parts[1];
          if (parts[0] === 'auto_https' && parts[1]) autoHttps = parts[1];
          if (parts[0] === 'admin' && parts[1]) adminVal = parts.slice(1).join(' ');
        }
        const entryFindings = [];
        if (autoHttps === 'off') {
          const f = makeFinding('warning', 'tls', 'caddy-auto-https-off', startLine, 'global', 'Global auto_https is disabled; automatic TLS certificates will not be provisioned.');
          findings.push(f); entryFindings.push(f);
        }
        if (/^0\.0\.0\.0|^:/.test(adminVal)) {
          const f = makeFinding('error', 'security', 'caddy-admin-exposed', startLine, 'global', `Admin API listens on ${adminVal} instead of loopback.`);
          findings.push(f); entryFindings.push(f);
        }
        tlsEntries.push({
          line: startLine,
          name: 'global-acme',
          mode: autoHttps === 'off' ? 'disabled' : 'auto_https',
          email: globalEmail || '(not set)',
          detail: `auto_https=${autoHttps}, admin=${adminVal}`,
          risk: entryFindings.length ? 'review' : 'ok',
        });
        rows.push({
          index: rows.length + 1,
          line: startLine,
          name: '(global options)',
          rule: 'global',
          kind: 'global',
          target: adminVal,
          tls: autoHttps === 'off' ? 'disabled' : 'auto_https',
          middlewares: globalEmail ? `email:${globalEmail}` : '-',
          badge: 'GLOBAL',
          risk: entryFindings.length ? entryFindings[0].rule : 'ok',
          errorCount: entryFindings.filter((x) => x.severity === 'error').length,
          warningCount: entryFindings.filter((x) => x.severity === 'warning').length,
          findings: entryFindings,
          raw: rawBlock,
          attrs: [
            { key: 'Block', value: 'Global Options' },
            { key: 'ACME Email', value: globalEmail || '(not set)' },
            { key: 'auto_https', value: autoHttps },
            { key: 'Admin API', value: adminVal },
          ],
        });
        continue;
      }

      // Reusable snippet: `(name) { ... }`
      if (header.startsWith('(') && header.endsWith(')')) {
        const sName = header.slice(1, -1).trim();
        const directives = bodyLines.map((b) => b.text.split(/\s+/)[0]).filter(Boolean);
        snippets.set(sName, { line: startLine, directives, usedBy: [] });
        middlewares.push({
          line: startLine,
          name: sName,
          type: 'caddy-snippet',
          detail: directives.slice(0, 6).join(', ') || '(empty)',
          usedBy: [],
        });
        continue;
      }

      // Site block
      const hosts = header.split(/[\s,]+/).filter(Boolean);
      const primaryHost = hosts.join(', ');
      const routeTargets = [];
      const routeMiddlewares = [];
      const routePaths = [];
      let tlsMode = primaryHost.startsWith('http://') || /^:\d+$/.test(primaryHost) ? 'none (HTTP)' : (autoHttps === 'off' ? 'disabled' : 'auto ACME');
      let lbPolicy = 'random';
      let healthUri = '';
      let healthInterval = '';
      let tlsInsecure = false;

      for (let bi = 0; bi < bodyLines.length; bi += 1) {
        const b = bodyLines[bi];
        if (!b.text || b.text === '}' || b.text === '{') continue;
        const tok = b.text.split(/\s+/);
        const dir = tok[0];
        if (dir === 'reverse_proxy') {
          const args = tok.slice(1).filter((t) => t !== '{');
          let matcher = '';
          const addrs = [];
          for (const a of args) {
            if (!matcher && (a.startsWith('/') || a.startsWith('@'))) matcher = a;
            else addrs.push(a);
          }
          if (matcher) routePaths.push(matcher);
          for (const a of addrs) routeTargets.push(a);
        } else if (dir === 'lb_policy' && tok[1]) {
          lbPolicy = tok.slice(1).join(' ');
        } else if (dir === 'health_uri' && tok[1]) {
          healthUri = tok[1];
        } else if (dir === 'health_interval' && tok[1]) {
          healthInterval = tok[1];
        } else if (dir === 'tls_insecure_skip_verify') {
          tlsInsecure = true;
        } else if (dir === 'tls') {
          tlsMode = tok.slice(1).join(' ') || 'auto';
        } else if (dir === 'import' && tok[1]) {
          routeMiddlewares.push(`import:${tok[1]}`);
          const sn = snippets.get(tok[1]);
          if (sn) sn.usedBy.push(primaryHost);
          const mw = middlewares.find((m) => m.name === tok[1]);
          if (mw) mw.usedBy.push(primaryHost);
        } else if (/^(encode|header|basicauth|basic_auth|rate_limit|cors|request_body|rewrite|redir)$/.test(dir)) {
          routeMiddlewares.push(dir);
        } else if ((dir === 'handle' || dir === 'handle_path' || dir === 'route') && tok[1] && tok[1] !== '{') {
          routePaths.push(tok[1]);
        } else if (dir === 'file_server') {
          routeTargets.push('static:file_server');
        }
      }

      const rowFindings = [];
      for (const h of hosts) {
        if (seenHosts.has(h)) {
          const f = makeFinding('error', 'route', 'duplicate-host', startLine, h, `Host "${h}" already declared at line ${seenHosts.get(h)}.`);
          findings.push(f); rowFindings.push(f);
        } else {
          seenHosts.set(h, startLine);
        }
      }
      if (tlsMode === 'none (HTTP)' || tlsMode === 'disabled') {
        const f = makeFinding('warning', 'tls', 'http-no-tls', startLine, primaryHost, 'Site block serves plain HTTP without automatic TLS.');
        findings.push(f); rowFindings.push(f);
      }
      if (tlsMode.includes('internal')) {
        const f = makeFinding('warning', 'tls', 'tls-internal', startLine, primaryHost, 'Uses self-signed internal TLS certificate (not trusted by public browsers).');
        findings.push(f); rowFindings.push(f);
      }
      if (tlsInsecure) {
        const f = makeFinding('error', 'tls', 'tls-insecure-skip-verify', startLine, primaryHost, 'Upstream TLS verification disabled with tls_insecure_skip_verify.');
        findings.push(f); rowFindings.push(f);
      }
      if (routeTargets.length > 1 && !healthUri) {
        const f = makeFinding('warning', 'upstream', 'missing-health-check', startLine, primaryHost, `Load-balanced pool (${routeTargets.length} upstreams) has no health_uri configured.`);
        findings.push(f); rowFindings.push(f);
      }
      if (routeTargets.some((t) => /^http:\/\//.test(t) && !/localhost|127\.0\.0\.1/.test(t))) {
        const f = makeFinding('warning', 'upstream', 'plaintext-remote-upstream', startLine, primaryHost, 'Proxies over plaintext http:// to a non-loopback upstream.');
        findings.push(f); rowFindings.push(f);
      }

      tlsEntries.push({
        line: startLine,
        name: primaryHost,
        mode: tlsMode,
        email: globalEmail || '(default)',
        detail: tlsInsecure ? 'tls_insecure_skip_verify enabled' : (tlsMode === 'auto ACME' ? 'Automatic HTTPS via ACME' : tlsMode),
        risk: (tlsInsecure || tlsMode === 'none (HTTP)' || tlsMode.includes('internal')) ? 'review' : 'ok',
      });

      if (routeTargets.length) {
        upstreams.push({
          line: startLine,
          service: primaryHost,
          servers: routeTargets,
          lbPolicy,
          healthCheck: healthUri ? `${healthUri}${healthInterval ? ` (${healthInterval})` : ''}` : '(none)',
          risk: (!healthUri && routeTargets.length > 1) || tlsInsecure ? 'review' : 'ok',
        });
      }

      rows.push({
        index: rows.length + 1,
        line: startLine,
        name: primaryHost,
        rule: routePaths.length ? routePaths.join(', ') : '/',
        kind: 'route',
        target: routeTargets.join(', ') || '(inline handler)',
        tls: tlsMode,
        middlewares: [...new Set(routeMiddlewares)].join(', ') || '(none)',
        badge: 'SITE',
        risk: rowFindings.length ? rowFindings[0].rule : 'ok',
        errorCount: rowFindings.filter((x) => x.severity === 'error').length,
        warningCount: rowFindings.filter((x) => x.severity === 'warning').length,
        findings: rowFindings,
        raw: rawBlock,
        attrs: [
          { key: 'Site / Hosts', value: primaryHost },
          { key: 'Path Matchers', value: routePaths.join(', ') || '/' },
          { key: 'Upstreams', value: routeTargets.join(', ') || '(none)' },
          { key: 'TLS Mode', value: tlsMode },
          { key: 'LB Policy', value: lbPolicy },
          { key: 'Health Check', value: healthUri ? `${healthUri} ${healthInterval}`.trim() : '(none)' },
          { key: 'Middlewares / Directives', value: [...new Set(routeMiddlewares)].join(', ') || '(none)' },
        ],
      });
      continue;
    }
    i += 1;
  }

  for (const mw of middlewares) {
    if (!mw.usedBy.length) {
      findings.push(makeFinding('warning', 'middleware', 'unused-snippet', mw.line, mw.name, `Snippet "(${mw.name})" is declared but never imported.`));
    }
  }

  return buildResult('Caddyfile', lines.length, rows, middlewares, tlsEntries, upstreams, findings);
}

// Minimal indentation-based YAML parser tailored for Traefik static & dynamic configs.
function parseSimpleYaml(text) {
  const lines = text.split(/\r?\n/);
  const root = {};
  const lineMap = new Map();
  const stack = [{ indent: -1, obj: root, parentObj: null, parentKey: null, path: [] }];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const cleaned = stripInlineComment(lines[idx]);
    if (!cleaned.trim()) continue;
    const indent = cleaned.match(/^(\s*)/)[1].length;
    const content = cleaned.trim();

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];

    if (content.startsWith('- ')) {
      const rest = content.slice(2).trim();
      let arr = null;
      if (Array.isArray(parent.obj)) {
        arr = parent.obj;
      } else if (parent.parentObj && parent.parentKey) {
        if (!Array.isArray(parent.parentObj[parent.parentKey])) {
          parent.parentObj[parent.parentKey] = [];
        }
        arr = parent.parentObj[parent.parentKey];
        parent.obj = arr;
      }
      if (arr) {
        const kv = rest.match(/^([^:]+):\s*(.*)$/);
        if (kv) {
          const item = {};
          item[cleanScalar(kv[1])] = cleanScalar(kv[2]);
          arr.push(item);
          stack.push({ indent, obj: item, parentObj: null, parentKey: null, path: [...parent.path, String(arr.length - 1)] });
        } else {
          arr.push(cleanScalar(rest));
        }
      }
      continue;
    }

    const m = content.match(/^([^:]+):\s*(.*)$/);
    if (!m) continue;
    const key = cleanScalar(m[1]);
    const valStr = m[2].trim();
    const fullPath = [...parent.path, key].join('.');
    if (!lineMap.has(fullPath)) lineMap.set(fullPath, idx + 1);

    if (!valStr) {
      const child = {};
      parent.obj[key] = child;
      stack.push({ indent, obj: child, parentObj: parent.obj, parentKey: key, path: [...parent.path, key] });
    } else if (valStr.startsWith('[') && valStr.endsWith(']')) {
      const items = valStr.slice(1, -1).split(',').map((x) => cleanScalar(x)).filter(Boolean);
      parent.obj[key] = items;
    } else {
      let val = cleanScalar(valStr);
      if (val === 'true') val = true;
      else if (val === 'false') val = false;
      parent.obj[key] = val;
    }
  }
  return { root, lineMap, totalLines: lines.length };
}

function parseSimpleToml(text) {
  const lines = text.split(/\r?\n/);
  const root = {};
  const lineMap = new Map();
  let curObj = root;
  let curPath = [];

  const ensurePath = (parts, isArray) => {
    let o = root;
    for (let i = 0; i < parts.length; i += 1) {
      const p = parts[i];
      if (i === parts.length - 1 && isArray) {
        if (!Array.isArray(o[p])) o[p] = [];
        const item = {};
        o[p].push(item);
        return item;
      }
      if (Array.isArray(o[p])) {
        o = o[p][o[p].length - 1];
      } else {
        if (!o[p] || typeof o[p] !== 'object') o[p] = {};
        o = o[p];
      }
    }
    return o;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const cleaned = stripInlineComment(lines[idx]).trim();
    if (!cleaned) continue;
    const arrSec = cleaned.match(/^\[\[(.+)\]\]$/);
    if (arrSec) {
      const parts = arrSec[1].split('.').map((s) => cleanScalar(s));
      curPath = parts;
      if (!lineMap.has(parts.join('.'))) lineMap.set(parts.join('.'), idx + 1);
      curObj = ensurePath(parts, true);
      continue;
    }
    const sec = cleaned.match(/^\[(.+)\]$/);
    if (sec) {
      const parts = sec[1].split('.').map((s) => cleanScalar(s));
      curPath = parts;
      if (!lineMap.has(parts.join('.'))) lineMap.set(parts.join('.'), idx + 1);
      curObj = ensurePath(parts, false);
      continue;
    }
    const kv = cleaned.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = cleanScalar(kv[1]);
    let rawV = kv[2].trim();
    let val;
    if (rawV.startsWith('[') && rawV.endsWith(']')) {
      val = rawV.slice(1, -1).split(',').map((x) => cleanScalar(x)).filter(Boolean);
    } else {
      val = cleanScalar(rawV);
      if (val === 'true') val = true;
      else if (val === 'false') val = false;
    }
    curObj[key] = val;
    const fp = [...curPath, key].join('.');
    if (!lineMap.has(fp)) lineMap.set(fp, idx + 1);
  }
  return { root, lineMap, totalLines: lines.length };
}

function analyzeTraefik(format, root, lineMap, totalLines) {
  const rows = [];
  const middlewares = [];
  const tlsEntries = [];
  const upstreams = [];
  const findings = [];
  const lineOf = (p) => lineMap.get(p) || 1;

  // 1. API / Dashboard check
  if (root.api && typeof root.api === 'object') {
    const apiLine = lineOf('api');
    const insecure = root.api.insecure === true || root.api.insecure === 'true';
    const dashboard = root.api.dashboard === true || root.api.dashboard === 'true';
    const rFindings = [];
    if (insecure) {
      const f = makeFinding('error', 'security', 'traefik-api-insecure', apiLine, 'api', 'Traefik api.insecure is true: dashboard and API are exposed without authentication on port 8080.');
      findings.push(f); rFindings.push(f);
    }
    rows.push({
      index: rows.length + 1,
      line: apiLine,
      name: 'api',
      rule: dashboard ? 'dashboard enabled' : 'api',
      kind: 'global',
      target: insecure ? 'insecure :8080' : 'api@internal',
      tls: insecure ? 'none (HTTP)' : 'router-defined',
      middlewares: '(none)',
      badge: 'API',
      risk: rFindings.length ? rFindings[0].rule : 'ok',
      errorCount: rFindings.filter((x) => x.severity === 'error').length,
      warningCount: rFindings.filter((x) => x.severity === 'warning').length,
      findings: rFindings,
      raw: JSON.stringify(root.api, null, 2),
      attrs: [
        { key: 'Section', value: 'Traefik API' },
        { key: 'dashboard', value: String(dashboard) },
        { key: 'insecure', value: String(insecure) },
      ],
    });
  }

  // 2. EntryPoints
  const eps = root.entryPoints || {};
  for (const [epName, epVal] of Object.entries(eps)) {
    if (!epVal || typeof epVal !== 'object') continue;
    const epLine = lineOf(`entryPoints.${epName}`);
    const addr = epVal.address || '(unset)';
    const hasRedir = Boolean(epVal.http && epVal.http.redirections && epVal.http.redirections.entryPoint);
    const rFindings = [];
    if (String(addr).includes(':80') && !hasRedir) {
      const f = makeFinding('warning', 'tls', 'entrypoint-no-https-redirect', epLine, epName, `HTTP entryPoint "${epName}" (${addr}) has no redirections to HTTPS.`);
      findings.push(f); rFindings.push(f);
    }
    rows.push({
      index: rows.length + 1,
      line: epLine,
      name: epName,
      rule: String(addr),
      kind: 'entrypoint',
      target: hasRedir ? `redirect -> ${epVal.http.redirections.entryPoint.to || 'websecure'}` : String(addr),
      tls: String(addr).includes(':443') ? 'HTTPS' : (hasRedir ? 'redirect' : 'HTTP'),
      middlewares: '(none)',
      badge: 'ENTRYPOINT',
      risk: rFindings.length ? rFindings[0].rule : 'ok',
      errorCount: rFindings.filter((x) => x.severity === 'error').length,
      warningCount: rFindings.filter((x) => x.severity === 'warning').length,
      findings: rFindings,
      raw: JSON.stringify(epVal, null, 2),
      attrs: [
        { key: 'EntryPoint', value: epName },
        { key: 'Address', value: String(addr) },
        { key: 'HTTPS Redirect', value: hasRedir ? 'yes' : 'no' },
      ],
    });
  }

  // 3. Certificate Resolvers (ACME)
  const resolvers = root.certificatesResolvers || {};
  for (const [resName, resVal] of Object.entries(resolvers)) {
    if (!resVal || typeof resVal !== 'object') continue;
    const resLine = lineOf(`certificatesResolvers.${resName}`);
    const acme = resVal.acme || {};
    const email = acme.email || '(not set)';
    const storage = acme.storage || '(not set)';
    const challenge = acme.httpChallenge ? 'httpChallenge' : (acme.tlsChallenge ? 'tlsChallenge' : (acme.dnsChallenge ? 'dnsChallenge' : 'unspecified'));
    if (!acme.email) {
      findings.push(makeFinding('warning', 'tls', 'acme-missing-email', resLine, resName, `Certificate resolver "${resName}" has no ACME email configured.`));
    }
    tlsEntries.push({
      line: resLine,
      name: resName,
      mode: `ACME (${challenge})`,
      email,
      detail: `storage=${storage}`,
      risk: acme.email ? 'ok' : 'review',
    });
  }

  // 4. HTTP Middlewares
  const httpMw = (root.http && root.http.middlewares) || {};
  const mwMap = new Map();
  for (const [mwName, mwVal] of Object.entries(httpMw)) {
    const mwLine = lineOf(`http.middlewares.${mwName}`);
    const mwType = mwVal && typeof mwVal === 'object' ? Object.keys(mwVal)[0] || 'custom' : 'custom';
    const rec = {
      line: mwLine,
      name: mwName,
      type: mwType,
      detail: mwVal && typeof mwVal === 'object' ? JSON.stringify(mwVal[mwType] || {}).slice(0, 80) : '',
      usedBy: [],
    };
    middlewares.push(rec);
    mwMap.set(mwName, rec);
  }

  // 5. HTTP Services / Upstreams
  const httpSvc = (root.http && root.http.services) || {};
  const svcNames = new Set(Object.keys(httpSvc));
  for (const [svcName, svcVal] of Object.entries(httpSvc)) {
    if (!svcVal || typeof svcVal !== 'object') continue;
    const svcLine = lineOf(`http.services.${svcName}`);
    const lb = svcVal.loadBalancer || {};
    const servers = Array.isArray(lb.servers) ? lb.servers.map((s) => (typeof s === 'string' ? s : (s.url || s.address || ''))).filter(Boolean) : [];
    const hc = lb.healthCheck || null;
    const hcText = hc && typeof hc === 'object' ? `${hc.path || '/'} (${hc.interval || 'default'})` : '(none)';
    if (servers.length > 1 && !hc) {
      findings.push(makeFinding('warning', 'upstream', 'missing-health-check', svcLine, svcName, `Service "${svcName}" load-balances ${servers.length} servers without loadBalancer.healthCheck.`));
    }
    upstreams.push({
      line: svcLine,
      service: svcName,
      servers: servers.length ? servers : ['(no servers declared)'],
      lbPolicy: lb.sticky ? 'sticky' : 'round-robin',
      healthCheck: hcText,
      risk: servers.length > 1 && !hc ? 'review' : 'ok',
    });
  }

  // 6. HTTP Routers
  const httpRouters = (root.http && root.http.routers) || {};
  const seenRules = new Map();
  for (const [rName, rVal] of Object.entries(httpRouters)) {
    if (!rVal || typeof rVal !== 'object') continue;
    const rLine = lineOf(`http.routers.${rName}`);
    const rule = String(rVal.rule || '(no rule)');
    const service = String(rVal.service || '(unset)');
    const epList = Array.isArray(rVal.entryPoints) ? rVal.entryPoints : (rVal.entryPoints ? [rVal.entryPoints] : []);
    const mwList = Array.isArray(rVal.middlewares) ? rVal.middlewares : (rVal.middlewares ? [rVal.middlewares] : []);
    const hasTls = Boolean(rVal.tls);
    const certRes = (rVal.tls && typeof rVal.tls === 'object' && rVal.tls.certResolver) ? rVal.tls.certResolver : '';
    const tlsLabel = hasTls ? (certRes ? `TLS (${certRes})` : 'TLS') : 'none (HTTP)';

    const rFindings = [];
    if (seenRules.has(rule)) {
      const f = makeFinding('error', 'route', 'duplicate-rule', rLine, rName, `Router rule "${rule}" duplicates router "${seenRules.get(rule)}".`);
      findings.push(f); rFindings.push(f);
    } else {
      seenRules.set(rule, rName);
    }
    if (!hasTls) {
      const f = makeFinding('warning', 'tls', 'router-no-tls', rLine, rName, `Router "${rName}" has no tls section configured.`);
      findings.push(f); rFindings.push(f);
    }
    if (certRes && !resolvers[certRes] && Object.keys(resolvers).length > 0) {
      const f = makeFinding('error', 'tls', 'unknown-cert-resolver', rLine, rName, `Router "${rName}" references unknown certResolver "${certRes}".`);
      findings.push(f); rFindings.push(f);
    }
    if (service && !service.includes('@') && svcNames.size > 0 && !svcNames.has(service)) {
      const f = makeFinding('error', 'upstream', 'unknown-service', rLine, rName, `Router "${rName}" references undefined service "${service}".`);
      findings.push(f); rFindings.push(f);
    }
    for (const mw of mwList) {
      const base = String(mw).split('@')[0];
      if (mwMap.has(base)) mwMap.get(base).usedBy.push(rName);
      else if (!String(mw).includes('@') && mwMap.size > 0) {
        const f = makeFinding('error', 'middleware', 'unknown-middleware', rLine, rName, `Router "${rName}" references undefined middleware "${mw}".`);
        findings.push(f); rFindings.push(f);
      }
    }

    tlsEntries.push({
      line: rLine,
      name: `router:${rName}`,
      mode: tlsLabel,
      email: certRes && resolvers[certRes] && resolvers[certRes].acme ? (resolvers[certRes].acme.email || '(default)') : '-',
      detail: epList.length ? `entryPoints: ${epList.join(', ')}` : 'all entryPoints',
      risk: hasTls ? 'ok' : 'review',
    });

    rows.push({
      index: rows.length + 1,
      line: rLine,
      name: rName,
      rule,
      kind: 'route',
      target: service,
      tls: tlsLabel,
      middlewares: mwList.join(', ') || '(none)',
      badge: 'ROUTER',
      risk: rFindings.length ? rFindings[0].rule : 'ok',
      errorCount: rFindings.filter((x) => x.severity === 'error').length,
      warningCount: rFindings.filter((x) => x.severity === 'warning').length,
      findings: rFindings,
      raw: JSON.stringify(rVal, null, 2),
      attrs: [
        { key: 'Router', value: rName },
        { key: 'Rule', value: rule },
        { key: 'EntryPoints', value: epList.join(', ') || '(all)' },
        { key: 'Service', value: service },
        { key: 'TLS', value: tlsLabel },
        { key: 'Middlewares', value: mwList.join(', ') || '(none)' },
      ],
    });
  }

  // 7. serversTransport insecureSkipVerify check
  if (root.serversTransport && (root.serversTransport.insecureSkipVerify === true || root.serversTransport.insecureSkipVerify === 'true')) {
    findings.push(makeFinding('error', 'tls', 'tls-insecure-skip-verify', lineOf('serversTransport'), 'serversTransport', 'Global serversTransport.insecureSkipVerify is true; backend TLS certificates are not verified.'));
  }

  for (const mw of middlewares) {
    if (!mw.usedBy.length && Object.keys(httpRouters).length > 0) {
      findings.push(makeFinding('warning', 'middleware', 'unused-middleware', mw.line, mw.name, `Middleware "${mw.name}" is defined but not attached to any router.`));
    }
  }

  return buildResult(format, totalLines, rows, middlewares, tlsEntries, upstreams, findings);
}

function buildResult(format, totalLines, rows, middlewares, tlsEntries, upstreams, findings) {
  const findingErrors = findings.filter((f) => f.severity === 'error').length;
  const findingWarnings = findings.filter((f) => f.severity === 'warning').length;
  return {
    meta: { format },
    totalLines,
    rows,
    middlewares,
    tlsEntries,
    upstreams,
    findings,
    stats: {
      rowCount: rows.length,
      routeCount: rows.filter((r) => r.kind === 'route').length,
      middlewareCount: middlewares.length,
      tlsCount: tlsEntries.length,
      upstreamCount: upstreams.length,
      findingErrors,
      findingWarnings,
    },
  };
}

function parseProxyConfig(bufOrStr, fileName = 'Caddyfile') {
  const text = Buffer.isBuffer(bufOrStr) ? bufOrStr.toString('utf8') : String(bufOrStr || '');
  const format = detectFormat(text, fileName);
  if (format === 'Caddyfile') return parseCaddyfile(text);
  if (format === 'Traefik TOML') {
    const { root, lineMap, totalLines } = parseSimpleToml(text);
    return analyzeTraefik(format, root, lineMap, totalLines);
  }
  const { root, lineMap, totalLines } = parseSimpleYaml(text);
  return analyzeTraefik(format, root, lineMap, totalLines);
}

function buildAuditMarkdown(entries) {
  const out = ['# Caddy & Traefik Proxy Config Audit', ''];
  for (const { fileName, parsed } of entries) {
    const s = parsed.stats;
    out.push(`## ${fileName} (${parsed.meta.format})`, '');
    out.push(`- Lines: ${parsed.totalLines}`);
    out.push(`- Routes / Site Blocks: ${s.routeCount}`);
    out.push(`- Middlewares / Snippets: ${s.middlewareCount}`);
    out.push(`- TLS / ACME Entries: ${s.tlsCount}`);
    out.push(`- Upstream Pools: ${s.upstreamCount}`);
    out.push(`- Findings: ${s.findingErrors} errors, ${s.findingWarnings} warnings`, '');
    if (parsed.findings.length) {
      out.push('### Static Findings', '', '| Severity | Rule | Line | Target | Message |', '| --- | --- | ---: | --- | --- |');
      for (const f of parsed.findings) {
        out.push(`| ${f.severity.toUpperCase()} | \`${f.rule}\` | ${f.line} | \`${f.target}\` | ${f.message} |`);
      }
      out.push('');
    }
    if (parsed.rows.length) {
      out.push('### Routes & Blocks', '', '| Line | Name | Rule / Path | Target | TLS | Middlewares |', '| ---: | --- | --- | --- | --- | --- |');
      for (const r of parsed.rows) {
        out.push(`| ${r.line} | \`${r.name}\` | \`${r.rule}\` | \`${r.target}\` | ${r.tls} | ${r.middlewares} |`);
      }
      out.push('');
    }
  }
  return out.join('\n');
}

function buildDiffMarkdown(leftName, left, rightName, right) {
  const lMap = new Map(left.rows.map((r) => [r.name, r]));
  const rMap = new Map(right.rows.map((r) => [r.name, r]));
  const added = [];
  const removed = [];
  const changed = [];
  for (const [k, r] of rMap.entries()) {
    if (!lMap.has(k)) added.push(r);
    else {
      const l = lMap.get(k);
      if (l.rule !== r.rule || l.target !== r.target || l.tls !== r.tls || l.middlewares !== r.middlewares) {
        changed.push({ left: l, right: r });
      }
    }
  }
  for (const [k, l] of lMap.entries()) {
    if (!rMap.has(k)) removed.push(l);
  }
  const out = [
    `# Proxy Config Diff: ${leftName} vs ${rightName}`,
    '',
    `- Baseline: \`${leftName}\` (${left.meta.format}, ${left.stats.routeCount} routes, ${left.stats.findingErrors} errors)`,
    `- Target: \`${rightName}\` (${right.meta.format}, ${right.stats.routeCount} routes, ${right.stats.findingErrors} errors)`,
    `- Added: ${added.length} | Removed: ${removed.length} | Changed: ${changed.length}`,
    '',
  ];
  if (added.length) {
    out.push('## Added Routes / Blocks', '');
    for (const r of added) out.push(`- \`${r.name}\` (${r.rule}) -> \`${r.target}\` [${r.tls}]`);
    out.push('');
  }
  if (removed.length) {
    out.push('## Removed Routes / Blocks', '');
    for (const r of removed) out.push(`- \`${r.name}\` (${r.rule}) -> \`${r.target}\` [${r.tls}]`);
    out.push('');
  }
  if (changed.length) {
    out.push('## Changed Routes / Blocks', '');
    for (const { left: l, right: r } of changed) {
      out.push(`- \`${r.name}\`: target \`${l.target}\` -> \`${r.target}\`, TLS \`${l.tls}\` -> \`${r.tls}\`, middlewares \`${l.middlewares}\` -> \`${r.middlewares}\``);
    }
    out.push('');
  }
  return out.join('\n');
}

function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildInventoryCsv(parsed) {
  const header = ['line', 'kind', 'name', 'rule', 'target', 'tls', 'middlewares', 'risk'].join(',');
  const lines = parsed.rows.map((r) => [r.line, r.kind, r.name, r.rule, r.target, r.tls, r.middlewares, r.risk].map(csvCell).join(','));
  return [header, ...lines].join('\n') + '\n';
}

function buildInventoryMarkdown(parsed, fileName) {
  const out = [
    `# Route & Upstream Inventory: ${fileName}`,
    '',
    `Format: ${parsed.meta.format} | Routes: ${parsed.stats.routeCount} | Middlewares: ${parsed.stats.middlewareCount} | Upstreams: ${parsed.stats.upstreamCount}`,
    '',
    '| Line | Kind | Name | Rule / Path | Target | TLS | Middlewares | Status |',
    '| ---: | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of parsed.rows) {
    out.push(`| ${r.line} | ${r.kind} | \`${r.name}\` | \`${r.rule}\` | \`${r.target}\` | ${r.tls} | ${r.middlewares} | ${r.risk} |`);
  }
  return out.join('\n') + '\n';
}

module.exports = {
  parseProxyConfig,
  detectFormat,
  buildAuditMarkdown,
  buildDiffMarkdown,
  buildInventoryCsv,
  buildInventoryMarkdown,
};
