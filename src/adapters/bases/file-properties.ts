import type {App,TFile} from 'obsidian';
import {isRecord} from '../../validation';
export function fileProperties(app:App,file:TFile):Record<string,unknown> {
  const value:unknown=app.metadataCache.getFileCache(file)?.frontmatter;
  return isRecord(value)?value:{};
}
