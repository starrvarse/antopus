// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Schema strings for the simple API: `'string unique'`, `'int = 0'`, `'admin | member = member'`,
 * `'User'`, `'Post[]'` ... are turned into the same field and relation objects the builder API
 * (t.*) makes, so both APIs share one engine. The grammar is in parseFieldString below and in
 * the README ("Schema strings").
 */
import * as crypto from 'node:crypto';
import { Field, Relation, t, type FieldConfig, type FieldValidation, type ModelDef, type SchemaDef } from './schema.js';
import { OrmError, SOFT_DELETE_COLUMN, type ModelOptions } from './client.js';

/** Names a model may not take (its client name would hide a method of the database object) */
export const RESERVED_MODEL_NAMES = new Set(['graph', 'kv', 'sql', 'exec', 'query', 'watch', 'backup', 'as', 'about', 'check', 'close', 'storage', 'search', 'ask', 'ai', 'ready']);
/** Field names that are filter words (or, and, not) */
const RESERVED_FIELD_NAMES = new Set(['or', 'and', 'not']);
const MODEL_FLAGS = new Set(['$softDelete', '$history', '$ttl']);
const MODEL_NAME = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const ENUM_VALUE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;
const BUCKET_NAME = /^[A-Za-z0-9._-]{1,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A schema string longer than this is refused (nobody writes one by hand) */
const MAX_SPEC_LENGTH = 1000;
const MAX_REGEX_LENGTH = 500;

/** Type words and the kind of field each makes */
const TYPE_WORDS: Record<string, FieldConfig['kind']> = {
  string: 'string', text: 'text', int: 'int', float: 'float', number: 'float', bool: 'boolean', boolean: 'boolean',
  date: 'date', json: 'json', bytes: 'bytes', uuid: 'uuid', password: 'password', file: 'file', id: 'id',
};
const MODIFIERS = 'unique, index, search, embed, encrypted, lookup, min(n), max(n), email, url, regex(/.../)';

/** A relation as written, before its kind (hasMany or many-to-many) is known */
interface RelationSpec {
  target: string;
  list: boolean;
  optional: boolean;
  by?: string;
}

type Parsed = { field: FieldConfig } | { relation: RelationSpec };

/** What the simple layer keeps per model besides the engine's metadata */
export interface SimpleModelInfo {
  /** The model's name in the schema (User) */
  name: string;
  /** Its property on the database object (user) */
  client: string;
}

export interface ParsedSchema {
  schema: SchemaDef;
  options: Record<string, ModelOptions>;
  models: SimpleModelInfo[];
}

function lowerFirst(name: string): string {
  return name.charAt(0).toLowerCase() + name.slice(1);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** The client name (first letter lower-cased) of every model key that could be one: used to build clients even when the schema has errors */
export function clientNames(schema: unknown): SimpleModelInfo[] {
  if (!isPlainObject(schema)) return [];
  return Object.keys(schema)
    .filter(name => MODEL_NAME.test(name) && !RESERVED_MODEL_NAMES.has(lowerFirst(name)))
    .map(name => ({ name, client: lowerFirst(name) }));
}

/**
 * Turn a simple schema (strings, t.* objects, $ options) into a builder schema plus model
 * options. Throws OrmError('SCHEMA') naming the model, the field and the part not understood.
 */
export function parseSimpleSchema(input: unknown): ParsedSchema {
  if (input === undefined || input === null) return { schema: {}, options: {}, models: [] };
  if (!isPlainObject(input)) throw new OrmError('SCHEMA', `The schema must be an object of models, e.g. { User: { email: 'string unique' } }`);
  const parsed = new Map<string, Map<string, Parsed | Field<any, any, any, any, any, any> | Relation<any, any, any>>>();
  const options: Record<string, ModelOptions> = {};
  const clients = new Map<string, string>();

  for (const [model, def] of Object.entries(input)) {
    if (model.startsWith('$')) throw new OrmError('SCHEMA', `"${model}" cannot be a model name: names starting with $ are reserved`);
    if (!MODEL_NAME.test(model)) throw new OrmError('SCHEMA', `Invalid model name "${model}" (letters, digits and _, starting with a letter)`);
    if (Object.prototype.hasOwnProperty.call(TYPE_WORDS, model)) throw new OrmError('SCHEMA', `"${model}" cannot be a model name: it is a type word`);
    const client = lowerFirst(model);
    if (RESERVED_MODEL_NAMES.has(client)) {
      throw new OrmError('SCHEMA', `"${model}" cannot be a model name: db.${client} is taken (reserved: ${[...RESERVED_MODEL_NAMES].join(', ')})`);
    }
    if (clients.has(client)) throw new OrmError('SCHEMA', `Models "${clients.get(client)}" and "${model}" would both be db.${client}`);
    clients.set(client, model);
    if (!isPlainObject(def)) throw new OrmError('SCHEMA', `Model ${model} must be an object of fields, e.g. { name: 'string' }`);

    const fields = new Map<string, Parsed | Field<any, any, any, any, any, any> | Relation<any, any, any>>();
    const opts: ModelOptions = {};
    for (const [key, value] of Object.entries(def)) {
      if (key.startsWith('$')) {
        if (!MODEL_FLAGS.has(key)) throw new OrmError('SCHEMA', `${model}: "${key}" is not a model option (use $softDelete, $history or $ttl)`);
        if (key === '$ttl') {
          if (typeof value !== 'string' || !FIELD_NAME.test(value)) throw new OrmError('SCHEMA', `${model}.$ttl must name a date field, e.g. $ttl: 'expiresAt'`);
          opts.ttl = value;
        } else {
          if (typeof value !== 'boolean') throw new OrmError('SCHEMA', `${model}.${key} must be true or false`);
          if (key === '$softDelete') opts.softDelete = value;
          else opts.history = value;
        }
        continue;
      }
      if (!FIELD_NAME.test(key)) throw new OrmError('SCHEMA', `Invalid field name "${model}.${key}" (letters, digits and _)`);
      if (RESERVED_FIELD_NAMES.has(key)) throw new OrmError('SCHEMA', `${model}.${key}: "${key}" cannot be a field name, it is a filter word (or, and, not)`);
      if (typeof value === 'string') fields.set(key, parseFieldString(model, key, value));
      else if (value instanceof Field || value instanceof Relation) fields.set(key, value);
      else throw new OrmError('SCHEMA', `${model}.${key} must be a schema string (like 'string unique') or a t.* field`);
    }
    parsed.set(model, fields);
    options[model] = opts;
  }

  // Relations back to a model, per model: what lists pair with
  const backRefs = (target: string, model: string, exclude: string) => {
    const out: { name: string; one: boolean; m2m: boolean }[] = [];
    for (const [name, value] of parsed.get(target) ?? []) {
      if (target === model && name === exclude) continue;
      if (value instanceof Relation) {
        if (value.config.target !== model) continue;
        out.push({ name, one: value.config.kind === 'belongsTo', m2m: value.config.kind === 'manyToMany' });
      } else if (!(value instanceof Field) && 'relation' in value && value.relation.target === model) {
        out.push({ name, one: !value.relation.list, m2m: value.relation.list });
      }
    }
    return out;
  };

  const schema: SchemaDef = {};
  for (const [model, fields] of parsed) {
    const def: ModelDef = {};
    const opts = options[model];
    const hasPk = [...fields.values()].some(v => (v instanceof Field && (v.config.kind === 'id' || v.config.kind === 'uuid')) || (!(v instanceof Field) && !(v instanceof Relation) && 'field' in v && (v.field.kind === 'id' || v.field.kind === 'uuid')));
    if (!hasPk) {
      if (fields.has('id')) throw new OrmError('SCHEMA', `${model}.id must be 'id' (auto-increment, the default) or 'uuid'`);
      def.id = t.id();
    }
    for (const [name, value] of fields) {
      if (value instanceof Field || value instanceof Relation) {
        def[name] = value;
        continue;
      }
      if ('field' in value) {
        def[name] = new Field(value.field);
        continue;
      }
      const rel = value.relation;
      const where = `${model}.${name}`;
      if (!parsed.has(rel.target)) throw new OrmError('SCHEMA', `${where}: "${rel.target}" is not a type or a model of this schema`);
      if (!rel.list) {
        def[name] = new Relation({ kind: 'belongsTo', target: rel.target, optional: rel.optional });
        continue;
      }
      const back = backRefs(rel.target, model, name);
      if (rel.by !== undefined) {
        const pair = back.find(b => b.name === rel.by);
        if (!pair) throw new OrmError('SCHEMA', `${where}: ${rel.target} has no relation "${rel.by}" back to ${model}`);
        if (!pair.one && !pair.m2m) throw new OrmError('SCHEMA', `${where}: ${rel.target}.${rel.by} is a list of ${model} made with t.hasMany; pair with a relation that points here`);
        def[name] = pair.one ? t.hasMany(rel.target, { by: rel.by }) : t.manyToMany(rel.target, { by: rel.by });
        continue;
      }
      const ones = back.filter(b => b.one);
      const lists = back.filter(b => b.m2m);
      if (ones.length + lists.length === 0) def[name] = t.manyToMany(rel.target);
      else if (ones.length === 1 && lists.length === 0) def[name] = t.hasMany(rel.target, { by: ones[0].name });
      else if (lists.length === 1 && ones.length === 0) def[name] = t.manyToMany(rel.target, { by: lists[0].name });
      else {
        const names = [...ones, ...lists].map(b => b.name);
        throw new OrmError('SCHEMA', `${where}: ${rel.target} has several relations back to ${model} (${names.join(', ')}); say which one with '${rel.target}[](by ${names[0]})'`);
      }
    }
    // Automatic fields, unless the model has its own
    if (!fields.has('createdAt')) def.createdAt = t.date().default('now');
    if (!fields.has('updatedAt')) def.updatedAt = t.date().updatedAt();
    if (opts.softDelete) {
      const own = fields.get(SOFT_DELETE_COLUMN);
      if (!own) def[SOFT_DELETE_COLUMN] = t.date().optional().index();
      else if (!(own instanceof Field) && !(own instanceof Relation) && 'field' in own) def[SOFT_DELETE_COLUMN] = new Field({ ...own.field, index: true });
    }
    if (opts.ttl) {
      const own = fields.get(opts.ttl);
      if (!own) def[opts.ttl] = t.date().optional().index();
      else if (!(own instanceof Field) && !(own instanceof Relation) && 'field' in own) {
        if (own.field.kind !== 'date') throw new OrmError('SCHEMA', `${model}.$ttl: ${model}.${opts.ttl} must be a date field`);
        def[opts.ttl] = new Field({ ...own.field, index: true });
      }
    }
    schema[model] = def;
  }
  return { schema, options, models: [...clients].map(([client, name]) => ({ name, client })) };
}

// ---------- One field ----------

interface Tokens {
  words: string[];
  regex?: RegExp;
  /** Text after "=", trimmed */
  defaultText?: string;
}

/**
 * Split a schema string into words. Whitespace separates words except inside parentheses;
 * "a | b | c" is one word (an enum); regex(/.../flags) is read as a whole (it ends at the first
 * "/flags)" followed by a space, "=" or the end); "=" starts the default, which runs to the end.
 */
function tokenize(where: string, text: string): Tokens {
  const fail = (message: string): never => {
    throw new OrmError('SCHEMA', `${where}: ${message} in ${JSON.stringify(text)}`);
  };
  const out: Tokens = { words: [] };
  const n = text.length;
  let i = 0;
  const space = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r';
  const readWord = (): string => {
    const start = i;
    let depth = 0;
    while (i < n) {
      const c = text[i];
      if (c === '(') depth++;
      else if (c === ')') {
        if (depth === 0) fail(`")" without "("`);
        depth--;
      } else if (depth === 0 && (space(c) || c === '=')) break;
      i++;
    }
    if (depth > 0) fail(`"(" is not closed`);
    return text.slice(start, i);
  };
  while (i < n) {
    if (space(text[i])) {
      i++;
      continue;
    }
    if (text[i] === '=') {
      out.defaultText = text.slice(i + 1).trim();
      if (!out.defaultText) fail(`"=" needs a default value after it`);
      break;
    }
    if (text.startsWith('regex(', i)) {
      if (out.regex) fail('only one regex(...) is allowed');
      let j = i + 6;
      if (text[j] !== '/') fail('write regex(/pattern/), the pattern between slashes');
      const start = ++j;
      let end = -1;
      let flags = '';
      for (; j < n; j++) {
        if (text[j] === '\\') {
          j++;
          continue;
        }
        if (text[j] !== '/') continue;
        const m = /^\/([a-z]*)\)(?=[\s=]|$)/.exec(text.slice(j, j + 12));
        if (m) {
          end = j;
          flags = m[1];
          break;
        }
      }
      if (end < 0) fail('regex(/.../) is not closed: it must end with /) or /flags)');
      const body = text.slice(start, end);
      if (body.length > MAX_REGEX_LENGTH) fail(`the regex is longer than ${MAX_REGEX_LENGTH} characters`);
      if (/[^imsu]/.test(flags) || new Set(flags).size !== flags.length) fail(`regex flags can be i, m, s and u (not "${flags}")`);
      try {
        out.regex = new RegExp(body, flags);
      } catch (err) {
        fail(`the regex does not compile (${(err as Error).message})`);
      }
      i = end + 1 + flags.length + 1;
      continue;
    }
    let word = readWord();
    // "a | b | c": an enum, whatever the spacing around the bars
    for (;;) {
      let k = i;
      while (k < n && space(text[k])) k++;
      if (word.endsWith('|') || text[k] === '|') {
        i = k;
        if (text[i] === '|') {
          if (word.endsWith('|')) fail('"||" in an enum');
          word += '|';
          i++;
        }
        while (i < n && space(text[i])) i++;
        if (i >= n || text[i] === '=') fail('an enum cannot end with "|"');
        word += readWord();
        continue;
      }
      break;
    }
    out.words.push(word);
  }
  return out;
}

/**
 * One schema string: `<type>[?] [modifiers...] [= default]`.
 *
 * - type: string text int float number bool boolean date json bytes uuid password file(bucket),
 *   an enum `a | b | c`, a model `User` (belongs to; adds userId), or a list `Post[]` (has many,
 *   or many-to-many when the other side is a list too), `Post[](by author)` to pick the relation
 *   on the other side. `?` after the type: may be empty (lists are always optional).
 * - modifiers: unique index search embed encrypted lookup min(n) max(n) email url regex(/.../)
 * - `= default`: last, up to the end of the string (`now` for dates, JSON for json fields,
 *   quotes optional for text).
 */
export function parseFieldString(model: string, name: string, text: string): Parsed {
  const where = `${model}.${name}`;
  if (text.length > MAX_SPEC_LENGTH) throw new OrmError('SCHEMA', `${where}: the schema string is longer than ${MAX_SPEC_LENGTH} characters`);
  const { words, regex, defaultText } = tokenize(where, text);
  const fail = (message: string): never => {
    throw new OrmError('SCHEMA', `${where}: ${message} in ${JSON.stringify(text)}`);
  };
  if (words.length === 0) fail('the type is missing (e.g. string, int, User)');
  let typeWord = words[0];
  let optional = false;
  if (typeWord.endsWith('?')) {
    optional = true;
    typeWord = typeWord.slice(0, -1);
  }
  const mods = words.slice(1);

  // ---- An enum
  let kind: FieldConfig['kind'];
  let values: string[] | undefined;
  let bucket: string | undefined;
  if (typeWord.includes('|')) {
    if (typeWord.includes('||')) fail('"||" in an enum');
    values = typeWord.split('|');
    for (const v of values) if (!ENUM_VALUE.test(v)) fail(`"${v}" is not a valid enum value (letters, digits, _ . -)`);
    if (new Set(values).size !== values.length) fail('an enum value is listed twice');
    kind = 'enum';
  } else {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\(([^()]*)\))?(\[\])?(?:\(([^()]*)\))?$/.exec(typeWord);
    if (!m) fail(`"${typeWord}" is not a type (string, int, ..., a model name, or Model[])`);
    const [, word, arg, list, after] = m!;
    if (!Object.prototype.hasOwnProperty.call(TYPE_WORDS, word)) {
      // ---- A relation
      if (arg !== undefined) fail(`"${typeWord}": write (by field) after the list brackets, as in ${word}[](by ${arg.replace(/^\s*by\s+/, '').trim() || 'field'})`);
      if (!list && after !== undefined) fail(`"${typeWord}" is not understood`);
      let by: string | undefined;
      if (after !== undefined) {
        const b = /^\s*by\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(after);
        if (!b) fail(`"(${after})" is not understood: write (by fieldName)`);
        by = b![1];
      }
      if (list && optional) fail('a list is always optional (it can be empty): remove the "?"');
      if (mods.length) fail(`"${mods[0]}" is not understood: relations take no modifiers`);
      if (regex) fail('relations take no regex');
      if (defaultText !== undefined) fail('relations cannot have a default');
      if (!MODEL_NAME.test(word)) fail(`"${word}" is not a model name`);
      return { relation: { target: word, list: !!list, optional, ...(by ? { by } : {}) } };
    }
    if (list || after !== undefined) fail(`"${typeWord}": only models can be lists (${word} is a type)`);
    kind = TYPE_WORDS[word];
    if (word === 'file') {
      if (arg === undefined) fail('file needs a storage bucket: file(bucketName)');
      bucket = arg!.trim();
      if (!BUCKET_NAME.test(bucket)) fail(`"${bucket}" is not a valid bucket name (1-63 letters, digits, ".", "_" or "-")`);
    } else if (arg !== undefined) fail(`"${word}" takes no "(${arg})"`);
  }

  // ---- The primary key
  if (name === 'id' || kind === 'id') {
    if (name !== 'id') fail(`"id" is only for the field named id`);
    if (kind !== 'id' && kind !== 'int' && kind !== 'uuid') fail(`id must be 'id' (auto-increment, the default) or 'uuid'`);
    if (optional || mods.length || regex || defaultText !== undefined) fail('the id takes no "?", modifiers or default');
    return { field: { ...t[kind === 'uuid' ? 'uuid' : 'id']().config } };
  }

  // ---- Modifiers
  const config: FieldConfig = { kind, optional, hasDefault: false, unique: false, index: false, updatedAt: false };
  if (values) config.values = values;
  if (bucket) config.bucket = bucket;
  const validate: FieldValidation = {};
  let encrypted = false;
  let lookup = false;
  let search = false;
  let embed = false;
  for (const mod of mods) {
    const minMax = /^(min|max)\(\s*(-?\d+(?:\.\d+)?)\s*\)$/.exec(mod);
    if (mod === 'unique') config.unique = true;
    else if (mod === 'index') config.index = true;
    else if (mod === 'search') search = true;
    else if (mod === 'embed') embed = true;
    else if (mod === 'encrypted') encrypted = true;
    else if (mod === 'lookup') lookup = true;
    else if (mod === 'email') validate.email = true;
    else if (mod === 'url') validate.url = true;
    else if (minMax) validate[minMax[1] as 'min' | 'max'] = Number(minMax[2]);
    else fail(`"${mod}" is not understood (expected ${MODIFIERS} or = default)`);
  }
  if (regex) validate.regex = regex;

  const textual = kind === 'string' || kind === 'text';
  if ((config.unique || config.index) && (kind === 'json' || kind === 'bytes' || kind === 'file' || kind === 'password')) fail(`a ${typeWord} field cannot be ${config.unique ? 'unique' : 'indexed'}`);
  if ((search || embed) && !textual && kind !== 'enum') fail(`only string and text fields can be ${embed ? 'embedded' : 'searched'}`);
  if (embed && kind === 'enum') fail('only string and text fields can be embedded');
  if (embed && encrypted) fail('an encrypted field cannot be embedded: its embedding would leak what the encryption hides');
  if (lookup && !encrypted) fail('"lookup" goes with "encrypted" (encrypted lookup)');
  if (encrypted && !textual && kind !== 'json') fail('only string, text and json fields can be encrypted');
  if ((validate.email || validate.url || validate.regex) && !textual) fail('email, url and regex are for string and text fields');
  if ((validate.min !== undefined || validate.max !== undefined) && !textual && kind !== 'password' && kind !== 'int' && kind !== 'float') fail('min and max are for text (length) and numbers (value)');
  if (validate.min !== undefined && validate.max !== undefined && validate.min > validate.max) fail(`min(${validate.min}) is above max(${validate.max})`);
  if (kind === 'uuid') {
    // A uuid field that is not the id: text, a random UUID unless one is given
    config.kind = 'string';
    config.hasDefault = true;
    config.default = () => crypto.randomUUID();
    validate.regex = UUID;
  }
  if (Object.keys(validate).length) config.validate = validate;
  if (search || embed) config.search = { type: 'text' };
  if (embed) config.embed = true;
  if (encrypted) config.encrypted = { lookup };

  if (defaultText !== undefined) {
    if (kind === 'uuid' || kind === 'bytes' || kind === 'file' || kind === 'password') fail(`a ${typeWord} field cannot have a default`);
    config.hasDefault = true;
    config.default = parseDefault(defaultText, config, typeWord, fail);
  }
  return { field: config };
}

function parseDefault(raw: string, f: FieldConfig, typeWord: string, fail: (message: string) => never): unknown {
  if (raw === 'null') {
    if (!f.optional) fail('"= null" needs an optional field (add "?" after the type)');
    return null;
  }
  const unquote = (s: string) => (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0] ? s.slice(1, -1) : s);
  let value: unknown;
  switch (f.kind) {
    case 'string':
    case 'text':
      value = unquote(raw);
      break;
    case 'enum':
      value = unquote(raw);
      if (!f.values!.includes(value as string)) fail(`the default "${value}" is not one of ${f.values!.join(', ')}`);
      break;
    case 'int':
      if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) fail(`the default "${raw}" is not a whole number`);
      value = Number(raw);
      break;
    case 'float':
      value = Number(raw);
      if (raw === '' || !Number.isFinite(value)) fail(`the default "${raw}" is not a number`);
      break;
    case 'boolean':
      if (raw !== 'true' && raw !== 'false') fail(`the default of a ${typeWord} field is true or false, not "${raw}"`);
      value = raw === 'true';
      break;
    case 'date': {
      if (raw === 'now') return 'now';
      const ms = Date.parse(unquote(raw));
      if (!Number.isFinite(ms)) fail(`the default "${raw}" is not a date (use now or an ISO date)`);
      value = new Date(ms);
      break;
    }
    case 'json':
      try {
        value = JSON.parse(raw);
      } catch {
        fail(`the default of a json field must be JSON, got ${raw}`);
      }
      break;
    default:
      fail(`a ${typeWord} field cannot have a default`);
  }
  // The default must pass the field's own checks
  if (f.validate && (typeof value === 'string' || typeof value === 'number')) {
    const v = f.validate;
    const size = typeof value === 'string' ? value.length : value;
    if ((v.min !== undefined && size < v.min) || (v.max !== undefined && size > v.max) || (typeof value === 'string' && v.regex && !v.regex.test(value))) {
      fail(`the default ${JSON.stringify(value)} does not pass the field's own checks`);
    }
  }
  return value;
}
