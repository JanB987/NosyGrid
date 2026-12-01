import type {GridCell,GridValue} from './contracts';
import {parseYaml,stringifyYaml} from 'obsidian';

export type EditorType = 'text' | 'number' | 'checkbox' | 'date' | 'datetime' | 'list' | 'yaml';
export interface CellValue { exists: boolean; value: unknown }
export function formatValue(value: unknown, type: EditorType): string {
  if (value == null) return '';
  if (value instanceof Date) return type==='date'?value.toISOString().slice(0,10):value.toISOString().replace(/Z$/,'');
  if (type === 'yaml') return stringifyYaml(value).trimEnd();
  if (type === 'list') return Array.isArray(value) ? value.join('\n') : String(value);
  if (type === 'datetime') return String(value).replace(' ', 'T');
  return String(value);
}

function validDate(text: string): boolean {
  const date = text.slice(0,10);
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0,10)===date;
}

export function parseEditorValue(text: string, type: EditorType, checked = false): CellValue {
  if (type === 'checkbox') return {exists:true,value:checked};
  if (!text.trim()) return {exists:false,value:undefined};
  let value: unknown = text;
  if (type === 'number') {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text.trim()) || !Number.isFinite(Number(text))) {
      throw new Error('Enter a finite number.');
    }
    value = Number(text);
  } else if (type === 'date' || type === 'datetime') {
    const pattern = type === 'date' ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
    if (!pattern.test(text) || !validDate(text) || (type==='datetime' && (Number(text.slice(11,13))>23 || Number(text.slice(14,16))>59 || Number(text.slice(17,19)||0)>59))) {
      throw new Error(`Enter a valid ${type === 'date' ? 'date' : 'date and time'}.`);
    }
  } else if (type === 'list') value = text.split(/\r?\n/).map(item=>item.trim()).filter(Boolean);
  else if (type === 'yaml') value = parseYaml(text);
  return {exists:true,value};
}

// Preserve the distinction between a missing key, null, false, zero and an empty string.
export function sameValue(a: CellValue, b: CellValue): boolean {
  const canonical = (value: unknown): unknown => {
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,canonical(v)]));
    return value;
  };
  return a.exists === b.exists && JSON.stringify(canonical(a.value)) === JSON.stringify(canonical(b.value));
}

export function appendTextLink(value:unknown,link:string):string {
  if(value===null||value===undefined||value==='')return link;
  if(typeof value!=='string')throw new Error('This Text property contains a non-text value. Choose a Text or List cell.');
  return value+(/\s$/.test(value)?'':' ')+link;
}

export function typedValue(value:unknown):GridValue{
  if(value===null||typeof value==='string'||typeof value==='number'||typeof value==='boolean'||value instanceof Date)return value;
  if(Array.isArray(value))return value.map(typedValue);
  if(typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,typedValue(item)]));
  throw new Error('Unsupported property value.');
}
export function toGridCell(value:CellValue):GridCell{return value.exists&&value.value!==undefined?{exists:true,value:typedValue(value.value)}:{exists:false,value:undefined};}
