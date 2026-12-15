// Fastest nested JSON flattener to dotted CSV.
//
// Strategy, chosen by benchmarking variants on the practice case and on
// synthetic wide/deep/array/text shapes:
//  - One JSON.parse, then one recursive walk per row (depth <= 32).
//  - Column identity is a trie of key segments, so a repeated path costs
//    one short-key hash per level instead of building and hashing the
//    whole dotted name for every row. A key that itself contains '.'
//    falls back to the full-name map, which is also where a trie leaf
//    registers its name -- so {"a.b":1} and {"a":{"b":2}} share a column.
//  - Maps are null-prototype objects, so __proto__/constructor/toString
//    are ordinary keys.
//  - Each row keeps a flat [columnIndex, escapedCell, ...] list; cells
//    are rendered and CSV-escaped once, during the walk.
//  - Names are sorted with JavaScript's default string order (UTF-16
//    code units), then rows are emitted either dense (one reused array,
//    join) or sparse (cells sorted by final position, comma gaps from a
//    cache), whichever suits the table's density.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const files = readdirSync(inDir);
let name = files[0];
for (let i = 0; i < files.length; i++) {
  if (files[i].endsWith('.in')) { name = files[i]; break; }
}
const rows = JSON.parse(readFileSync(inDir + '/' + name, 'utf8'));

// Quote exactly when the field holds a comma, a double quote, LF or CR,
// doubling inner quotes. indexOf scans beat a regex here in benchmarks.
function esc(s) {
  if (s.indexOf(',') === -1 && s.indexOf('"') === -1 &&
      s.indexOf('\n') === -1 && s.indexOf('\r') === -1) return s;
  return '"' + (s.indexOf('"') === -1 ? s : s.replaceAll('"', '""')) + '"';
}

const colIndex = Object.create(null); // full column name -> provisional index
const colNames = [];
const rowCells = new Array(rows.length);
let totalCells = 0;

function register(colName) {
  let idx = colIndex[colName];
  if (idx === undefined) {
    idx = colNames.length;
    colIndex[colName] = idx;
    colNames.push(colName);
  }
  return idx;
}

function cellOf(v) {
  if (v === null) return '';
  const t = typeof v;
  if (t === 'string') return esc(v);
  if (t === 'object') return esc(JSON.stringify(v)); // array, kept whole
  return '' + v; // number in JSON.stringify form, or true/false
}

// Trie node: kids maps a key segment to a child node; idx is the column
// index once this path has been seen as a leaf (-1 before); name is the
// full dotted name of the path.
const root = { kids: Object.create(null), idx: -1, name: '' };

function walk(obj, node, cells) {
  for (const k in obj) {
    const v = obj[k];
    const isObj = v !== null && typeof v === 'object' && !Array.isArray(v);
    if (k.indexOf('.') !== -1) {
      // Dotted key: the full name alone decides the column.
      const full = node.name === '' ? k : node.name + '.' + k;
      if (isObj) {
        walk(v, { kids: Object.create(null), idx: -1, name: full }, cells);
      } else {
        cells.push(register(full), cellOf(v));
        totalCells++;
      }
      continue;
    }
    let child = node.kids[k];
    if (child === undefined) {
      child = {
        kids: Object.create(null),
        idx: -1,
        name: node.name === '' ? k : node.name + '.' + k,
      };
      node.kids[k] = child;
    }
    if (isObj) {
      walk(v, child, cells); // plain object flattens; {} adds no column
    } else {
      if (child.idx === -1) child.idx = register(child.name);
      cells.push(child.idx, cellOf(v));
      totalCells++;
    }
  }
}

for (let r = 0; r < rows.length; r++) {
  const cells = [];
  walk(rows[r], root, cells);
  rowCells[r] = cells;
}

const sorted = colNames.slice().sort(); // default order: UTF-16 code units
const n = sorted.length;
const remap = new Array(n); // provisional index -> sorted position
for (let i = 0; i < n; i++) remap[colIndex[sorted[i]]] = i;

const lines = new Array(rows.length + 1);
const header = new Array(n);
for (let i = 0; i < n; i++) header[i] = esc(sorted[i]);
lines[0] = header.join(',');

if (rows.length > 0 && totalCells * 3 < n * rows.length) {
  // Sparse table: sort each row's few cells into final position and fill
  // the gaps with cached comma runs. The sort key packs position and
  // cell number into one number (a row holds far under 2^20 cells in a
  // 4 MiB input), so the sort needs no pair objects or comparator calls
  // beyond numeric subtraction.
  const commas = new Array(n + 1);
  for (let i = 0; i <= n; i++) commas[i] = ','.repeat(i);
  for (let r = 0; r < rows.length; r++) {
    const cells = rowCells[r];
    const k = cells.length / 2;
    if (k === 0) { lines[r + 1] = commas[n - 1]; continue; }
    const keys = new Array(k);
    for (let j = 0; j < k; j++) keys[j] = remap[cells[j * 2]] * 1048576 + j;
    keys.sort((a, b) => a - b);
    let s = '';
    let pos = 0; // fields already emitted
    for (let j = 0; j < k; j++) {
      const idx = (keys[j] / 1048576) | 0;
      s += commas[idx - pos + (pos ? 1 : 0)] + cells[(keys[j] % 1048576) * 2 + 1];
      pos = idx + 1;
    }
    lines[r + 1] = s + commas[n - pos];
  }
} else {
  // Dense table: fill one reused array and join it per row.
  const dense = new Array(n).fill('');
  for (let r = 0; r < rows.length; r++) {
    const cells = rowCells[r];
    for (let i = 0; i < cells.length; i += 2) dense[remap[cells[i]]] = cells[i + 1];
    lines[r + 1] = dense.join(',');
    for (let i = 0; i < cells.length; i += 2) dense[remap[cells[i]]] = '';
  }
}

writeFileSync(outDir + '/' + name.slice(0, -3) + '.out', lines.join('\n') + '\n');
