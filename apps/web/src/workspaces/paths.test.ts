import { describe, expect, it } from 'vitest';

import { basename, directory, languageFromPath, normalisePath } from './paths.js';

describe('normalisePath', () => {
  it('drops empty and root-only inputs', () => {
    expect(normalisePath('')).toBeNull();
    expect(normalisePath('   ')).toBeNull();
    expect(normalisePath('/')).toBeNull();
  });

  it('forces a leading slash and collapses runs', () => {
    expect(normalisePath('src/a.ts')).toBe('/src/a.ts');
    expect(normalisePath('///src////index.ts')).toBe('/src/index.ts');
    expect(normalisePath('  /README.md  ')).toBe('/README.md');
  });

  it('keeps a valid path intact', () => {
    expect(normalisePath('/src/index.ts')).toBe('/src/index.ts');
  });
});

describe('basename / directory', () => {
  it('splits a nested path', () => {
    expect(basename('/src/a.ts')).toBe('a.ts');
    expect(directory('/src/a.ts')).toBe('/src');
  });

  it('handles top-level paths (no visible directory)', () => {
    expect(basename('/README.md')).toBe('README.md');
    expect(directory('/README.md')).toBe('');
  });

  it('handles paths with no leading slash defensively', () => {
    expect(basename('a')).toBe('a');
    expect(directory('a')).toBe('');
  });
});

describe('languageFromPath', () => {
  it('recognises markdown and code file extensions', () => {
    expect(languageFromPath('/README.md')).toBe('markdown');
    expect(languageFromPath('/notes.markdown')).toBe('markdown');
    expect(languageFromPath('/src/index.ts')).toBe('typescript');
    expect(languageFromPath('/src/App.tsx')).toBe('typescript');
    expect(languageFromPath('/index.js')).toBe('javascript');
    expect(languageFromPath('/style.css')).toBe('css');
    expect(languageFromPath('/page.html')).toBe('html');
  });

  it('returns null for unknown or missing extensions', () => {
    expect(languageFromPath('/LICENSE')).toBeNull();
    expect(languageFromPath('/data.parquet')).toBeNull();
    expect(languageFromPath('')).toBeNull();
  });

  it('ignores the case of the extension', () => {
    expect(languageFromPath('/foo.MD')).toBe('markdown');
    expect(languageFromPath('/foo.TS')).toBe('typescript');
  });
});
