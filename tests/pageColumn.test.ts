import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

const walk = (dir: string): string[] =>
  readdirSync(join(process.cwd(), dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    return statSync(join(process.cwd(), rel)).isDirectory() ? walk(rel) : [rel];
  });

/** Body of the first top-level `.name { ... }` rule (declarations only, nested blocks dropped). */
const topLevelRuleBody = (source: string, name: string): string => {
  const match = new RegExp(`^\\.${name}\\s*\\{`, 'm').exec(source);
  if (!match) return '';
  let depth = 1;
  let body = '';
  for (let i = match.index + match[0].length; i < source.length && depth > 0; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    else if (depth === 1) body += ch;
  }
  return body;
};

describe('shared page column', () => {
  test('layout defines one column and pads every route with it', () => {
    const layout = read('src/styles/layout.scss');
    expect(layout).toContain('--page-max: 1272px');
    expect(layout).toContain('--page-gutter');
    expect(layout).toMatch(/--page-pad-inline:\s*max\(var\(--page-gutter\)/);
    const mainContent = topLevelRuleBody(layout, 'main-content');
    expect(mainContent).toContain('var(--page-pad-inline)');
  });

  test('the top bar row uses the same tokens as the content column', () => {
    const nav = read('src/components/layout/TopNav.module.scss');
    const inner = topLevelRuleBody(nav, 'inner');
    expect(inner).toContain('var(--page-gutter)');
    expect(inner).toContain('var(--page-max)');
    expect(nav).not.toMatch(/\.inner\s*\{[^}]*width:\s*calc\(100% - \d+px\)/);
  });

  test('no route root sets its own max-width or side spacing', () => {
    const roots = ['page', 'container'];
    const offenders: string[] = [];
    const files = [...walk('src/features'), ...walk('src/pages')].filter((f) =>
      f.endsWith('.module.scss')
    );
    for (const file of files) {
      const source = read(file);
      const isPageFile = /Page\.module\.scss$|Usage\.module\.scss$|ModelRules\.module\.scss$/.test(
        file
      );
      if (!isPageFile) continue;
      for (const name of roots) {
        const body = topLevelRuleBody(source, name);
        if (/(^|\s)(max-width|margin|margin-inline|margin-left|margin-right)\s*:/.test(body)) {
          offenders.push(`${file} .${name} margin/max-width`);
        }
        if (/(^|\s)padding(-inline|-left|-right)?\s*:/.test(body)) {
          offenders.push(`${file} .${name} side padding`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
