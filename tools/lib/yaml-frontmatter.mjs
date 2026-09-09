// tools/lib/yaml-frontmatter.mjs — pure-stdlib YAML frontmatter helpers.
//
// 共享给 kdocs-import / tenant-meta-suggest / 未来其他 tools。前端用 js-yaml，
// tools 不引依赖，自带最小够用解析器。
//
// 支持：
//   - flat scalars（string / number / bool / null）
//   - inline 数组 `[a, b, c]`
//   - block scalar 数组 `- foo\n- bar`
//   - 1 级嵌套对象 `key:\n  sub: val`
// 序列化额外支持 block array of plain objects（kdocs_embeds 用例）。
//
// 不实现完整 YAML —— 仅覆盖 wiki 仓库内 frontmatter 的实际形态。

export function extractFrontmatterBlock(md) {
  if (typeof md !== 'string') return null;
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  return m ? m[1] : null;
}

export function extractBody(md) {
  if (typeof md !== 'string') return '';
  const m = md.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]*)$/);
  return m ? m[1] : md;
}

export function parseFrontmatter(md) {
  const yaml = extractFrontmatterBlock(md);
  if (yaml == null) return { data: {}, body: typeof md === 'string' ? md : '' };
  return { data: parseYamlBlock(yaml), body: extractBody(md) };
}

function parseYamlBlock(yaml) {
  const lines = yaml.split(/\r?\n/);
  const data = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) { i++; continue; }
    const indent = leadingSpaces(line);
    if (indent !== 0) { i++; continue; } // 顶层只取无缩进键
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!m) { i++; continue; }
    const key = m[1];
    const rawVal = m[2].trim();

    if (rawVal !== '') {
      data[key] = parseScalar(rawVal);
      i++;
      continue;
    }

    // 空值 → 块结构（嵌套对象 / 块数组 / null）
    let j = i + 1;
    while (j < lines.length && !lines[j].trim()) j++;
    if (j >= lines.length) { data[key] = null; i = j; continue; }
    const nextIndent = leadingSpaces(lines[j]);
    if (nextIndent === 0) { data[key] = null; i = j; continue; }

    if (lines[j].slice(nextIndent).startsWith('- ')) {
      const arr = [];
      let k = j;
      while (k < lines.length) {
        const ln = lines[k];
        if (!ln.trim()) { k++; continue; }
        const ind = leadingSpaces(ln);
        if (ind < nextIndent) break;
        if (ind === nextIndent && ln.slice(ind).startsWith('- ')) {
          arr.push(parseScalar(ln.slice(ind + 2).trim()));
          k++;
        } else {
          // 跳过深缩进续行（不解析 array of objects 的 read 路径）
          k++;
        }
      }
      data[key] = arr;
      i = k;
      continue;
    }

    // 嵌套对象：仅解析 1 级
    const obj = {};
    let k = j;
    while (k < lines.length) {
      const ln = lines[k];
      if (!ln.trim()) { k++; continue; }
      const ind = leadingSpaces(ln);
      if (ind < nextIndent) break;
      if (ind > nextIndent) { k++; continue; }
      const subM = ln.slice(ind).match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (!subM) { k++; continue; }
      obj[subM[1]] = parseScalar(subM[2].trim());
      k++;
    }
    data[key] = obj;
    i = k;
  }
  return data;
}

function leadingSpaces(line) {
  const m = line.match(/^(\s*)/);
  return m ? m[1].length : 0;
}

function parseScalar(value) {
  if (value === '' || value === '~' || value === 'null') return null;
  if (value === 'true') return true;
  if (value === 'false') return false;

  const arrM = value.match(/^\[(.*)\]$/);
  if (arrM) {
    const inner = arrM[1].trim();
    if (!inner) return [];
    return splitInlineArray(inner).map((s) => parseScalar(s.trim()));
  }

  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\\n/g, '\n');
  }

  if (/^-?\d+$/.test(value)) return Number(value);
  if (/^-?\d+\.\d+$/.test(value)) return Number(value);

  return value;
}

// 处理 inline 数组里带引号包裹逗号的情形（虽然本仓库罕见，但 robust 一点）
function splitInlineArray(inner) {
  const parts = [];
  let depth = 0;
  let buf = '';
  let quote = null;
  for (const ch of inner) {
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { buf += ch; quote = ch; continue; }
    if (ch === '[') { depth++; buf += ch; continue; }
    if (ch === ']') { depth--; buf += ch; continue; }
    if (ch === ',' && depth === 0) { parts.push(buf); buf = ''; continue; }
    buf += ch;
  }
  if (buf) parts.push(buf);
  return parts;
}

export function serializeFrontmatter(obj) {
  const lines = ['---'];
  for (const [key, value] of Object.entries(obj)) {
    serializeKeyValue(lines, key, value, 0);
  }
  lines.push('---');
  return lines.join('\n') + '\n';
}

function serializeKeyValue(lines, key, value, baseIndent) {
  const pad = ' '.repeat(baseIndent);

  if (value === null || value === undefined) {
    lines.push(`${pad}${key}: null`);
    return;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`${pad}${key}: []`);
      return;
    }
    const allObjects = value.every((v) => v !== null && typeof v === 'object' && !Array.isArray(v));
    if (allObjects) {
      lines.push(`${pad}${key}:`);
      for (const item of value) {
        const entries = Object.entries(item);
        if (entries.length === 0) continue;
        const [firstK, firstV] = entries[0];
        lines.push(`${pad}  - ${firstK}: ${yamlScalar(firstV)}`);
        for (let i = 1; i < entries.length; i++) {
          const [k, v] = entries[i];
          lines.push(`${pad}    ${k}: ${yamlScalar(v)}`);
        }
      }
      return;
    }
    const inline = `[${value.map(yamlScalar).join(', ')}]`;
    lines.push(`${pad}${key}: ${inline}`);
    return;
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      lines.push(`${pad}${key}: {}`);
      return;
    }
    lines.push(`${pad}${key}:`);
    for (const [k, v] of entries) {
      serializeKeyValue(lines, k, v, baseIndent + 2);
    }
    return;
  }

  lines.push(`${pad}${key}: ${yamlScalar(value)}`);
}

export function yamlScalar(v) {
  if (v == null) return 'null';
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return String(v);
  const s = String(v);
  if (s === '') return '""';
  const safe = /^[A-Za-z0-9_./:\-+@\u4e00-\u9fff（）·,]+$/.test(s);
  const reserved = /^(true|false|null|yes|no|on|off|~)$/i.test(s);
  const numericLooking = /^-?\d+(\.\d+)?$/.test(s);
  if (safe && !reserved && !numericLooking) return s;
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"';
}
