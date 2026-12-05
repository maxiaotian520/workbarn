/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  resolveLocalFileLinkPath,
  resolveLocalFileLinkReference,
  resolveLocalFileLinkReferenceIn,
  resolveLocalImageSrc,
  toLocalFileHref,
} from '@/renderer/components/Markdown/markdownUtils';

describe('resolveLocalFileLinkPath', () => {
  it('recognizes Windows absolute paths emitted as root-relative markdown links', () => {
    expect(resolveLocalFileLinkPath('/C:/Users/Administrator/AppData/Roaming/Workbarn/report.xlsx')).toBe(
      'C:/Users/Administrator/AppData/Roaming/Workbarn/report.xlsx'
    );
  });

  it('recognizes encoded file URLs', () => {
    expect(resolveLocalFileLinkPath('file:///C:/Users/Administrator/%E7%9C%8B%E6%9D%BF.xlsx')).toBe(
      'C:/Users/Administrator/看板.xlsx'
    );
  });

  it('recognizes common POSIX absolute paths', () => {
    expect(resolveLocalFileLinkPath('/Users/demo/outputs/report.xlsx')).toBe('/Users/demo/outputs/report.xlsx');
  });

  it('recognizes file-like POSIX absolute paths outside common home and temp roots', () => {
    expect(resolveLocalFileLinkPath('/opt/workbarn/outputs/report.xlsx')).toBe('/opt/workbarn/outputs/report.xlsx');
  });

  it('recognizes line suffixes without confusing Windows drive letters', () => {
    const reference = resolveLocalFileLinkReference(
      'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log:1421'
    );

    expect(reference).toEqual({
      filePath: 'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log',
      rawReference: 'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log:1421',
      line: 1421,
    });
    expect(resolveLocalFileLinkPath('C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log:1421')).toBe(
      'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log'
    );
  });

  it('recognizes line and column suffixes without including the line in the file path', () => {
    const reference = resolveLocalFileLinkReference(
      'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log:1421:7'
    );

    expect(reference).toEqual({
      filePath: 'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log',
      rawReference: 'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log:1421:7',
      line: 1421,
      column: 7,
    });
    expect(resolveLocalFileLinkPath('C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log:1421:7')).toBe(
      'C:/Users/Administrator/AppData/Roaming/Workbarn/logs/app.log'
    );
  });

  it('recognizes POSIX hash line references', () => {
    expect(resolveLocalFileLinkReference('/Users/demo/file.ts#L10')).toEqual({
      filePath: '/Users/demo/file.ts',
      rawReference: '/Users/demo/file.ts#L10',
      line: 10,
    });

    expect(resolveLocalFileLinkReference('/Users/demo/file.ts#L10-L20')).toEqual({
      filePath: '/Users/demo/file.ts',
      rawReference: '/Users/demo/file.ts#L10-L20',
      line: 10,
      endLine: 20,
    });
  });

  it('recognizes file URL hash line references and normalizes raw references', () => {
    expect(resolveLocalFileLinkReference('file:///Users/demo/file.ts#L10')).toEqual({
      filePath: '/Users/demo/file.ts',
      rawReference: '/Users/demo/file.ts#L10',
      line: 10,
    });

    expect(resolveLocalFileLinkReference('file:///Users/demo/file.ts#L10-L20')).toEqual({
      filePath: '/Users/demo/file.ts',
      rawReference: '/Users/demo/file.ts#L10-L20',
      line: 10,
      endLine: 20,
    });

    expect(resolveLocalFileLinkReference('file:///Users/demo/My%20File.ts#L10')).toEqual({
      filePath: '/Users/demo/My File.ts',
      rawReference: '/Users/demo/My File.ts#L10',
      line: 10,
    });

    expect(resolveLocalFileLinkReference('file:///Users/demo/%E6%96%87%E4%BB%B6.ts#L10')).toEqual({
      filePath: '/Users/demo/文件.ts',
      rawReference: '/Users/demo/文件.ts#L10',
      line: 10,
    });
  });

  it('recognizes Windows file URL hash lines and ranges', () => {
    expect(resolveLocalFileLinkReference('file:///C:/Users/demo/file.ts#L10')).toEqual({
      filePath: 'C:/Users/demo/file.ts',
      rawReference: 'C:/Users/demo/file.ts#L10',
      line: 10,
    });

    expect(resolveLocalFileLinkReference('file:///C:/Users/demo/file.ts#L10-L20')).toEqual({
      filePath: 'C:/Users/demo/file.ts',
      rawReference: 'C:/Users/demo/file.ts#L10-L20',
      line: 10,
      endLine: 20,
    });
  });

  it('prioritizes hash line references over colon suffixes', () => {
    expect(resolveLocalFileLinkReference('/Users/demo/file.ts:10#L20')).toEqual({
      filePath: '/Users/demo/file.ts',
      rawReference: '/Users/demo/file.ts#L20',
      line: 20,
    });
  });

  it('rejects unsupported hash line formats and remote hash links', () => {
    expect(resolveLocalFileLinkReference('user.ts')).toBeNull();
    expect(resolveLocalFileLinkReference('./user.ts')).toBeNull();
    expect(resolveLocalFileLinkReference('../user.ts')).toBeNull();
    expect(resolveLocalFileLinkReference('/settings')).toBeNull();
    expect(resolveLocalFileLinkReference('https://example.com/docs#L10')).toBeNull();
    expect(resolveLocalFileLinkReference('https://github.com/org/repo/blob/main/file.ts#L10')).toBeNull();
    expect(resolveLocalFileLinkReference('/Users/demo/file.ts#l10')).toBeNull();
    expect(resolveLocalFileLinkReference('/Users/demo/file.ts#L10-l20')).toBeNull();
  });

  it('does not treat normal web links or app routes as local files', () => {
    expect(resolveLocalFileLinkPath('https://example.com/docs')).toBeNull();
    expect(resolveLocalFileLinkPath('/settings')).toBeNull();
  });

  it('formats local file paths as file URLs for browser link copying', () => {
    expect(toLocalFileHref('C:/Users/Administrator/AppData/Roaming/Workbarn/report.xlsx')).toBe(
      'file:///C:/Users/Administrator/AppData/Roaming/Workbarn/report.xlsx'
    );
    expect(toLocalFileHref('/var/folders/demo/report.xlsx')).toBe('file:///var/folders/demo/report.xlsx');
  });
});

describe('resolveLocalFileLinkReferenceIn', () => {
  const workspace = String.raw`D:\Projects\data\conversations\codex-temp-6a9816f0`;

  it('resolves workspace-relative file links agents write for files they created', () => {
    expect(resolveLocalFileLinkReferenceIn('Nian_Gao_Final.pptx', workspace)?.filePath).toBe(
      String.raw`${workspace}\Nian_Gao_Final.pptx`
    );
    expect(resolveLocalFileLinkReferenceIn('claude-version/BakedNianGao_Claude.pptx', workspace)?.filePath).toBe(
      String.raw`${workspace}\claude-version\BakedNianGao_Claude.pptx`
    );
  });

  it('decodes encoded names and collapses dot segments', () => {
    expect(resolveLocalFileLinkReferenceIn('./out/%E7%9C%8B%E6%9D%BF.xlsx', workspace)?.filePath).toBe(
      String.raw`${workspace}\out\看板.xlsx`
    );
    expect(resolveLocalFileLinkReferenceIn('../shared/notes.md', '/home/demo/project')?.filePath).toBe(
      '/home/demo/shared/notes.md'
    );
  });

  it('keeps line references on relative links', () => {
    const reference = resolveLocalFileLinkReferenceIn('src/app.ts:12', '/home/demo/project');
    expect(reference?.filePath).toBe('/home/demo/project/src/app.ts');
    expect(reference?.line).toBe(12);
    expect(resolveLocalFileLinkReferenceIn('app.ts#L3-L5', '/home/demo/project')?.endLine).toBe(5);
  });

  it('leaves web links, anchors and extensionless text alone', () => {
    for (const href of ['https://example.com/a.pdf', 'mailto:a@b.com', '#section', 'www.example.com', 'README']) {
      expect(resolveLocalFileLinkReferenceIn(href, workspace)).toBeNull();
    }
  });

  it('needs a base directory for relative links but not for absolute ones', () => {
    expect(resolveLocalFileLinkReferenceIn('report.pptx')).toBeNull();
    expect(resolveLocalFileLinkReferenceIn(String.raw`D:\out\report.pptx`)?.filePath).toBe(
      String.raw`D:\out\report.pptx`
    );
  });
});

describe('resolveLocalImageSrc', () => {
  it('resolves relative images against the workspace and passes others through', () => {
    expect(resolveLocalImageSrc('Nian_Gao_Final.png', String.raw`D:\ws`)).toBe(String.raw`D:\ws\Nian_Gao_Final.png`);
    expect(resolveLocalImageSrc('D:/ws/a.png', String.raw`D:\ws`)).toBe('D:/ws/a.png');
    expect(resolveLocalImageSrc('/home/a.png', '/ws')).toBe('/home/a.png');
    expect(resolveLocalImageSrc('a.png')).toBe('a.png');
  });
});
