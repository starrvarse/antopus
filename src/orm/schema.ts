// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Schema builders for the ORM. A schema is plain TypeScript, so every query and result is fully
 * typed with no code generation:
 *
 * ```ts
 * const orm = db.orm({
 *   User: { id: t.id(), email: t.string().unique(), posts: t.hasMany('Post') },
 *   Post: { id: t.id(), title: t.string().search(), author: t.belongsTo('User') },
 * });
 * ```
 */
import type { AnalyzerSpec } from '../search/analyzer.js';

export type ScalarKind = 'id' | 'uuid' | 'string' | 'text' | 'int' | 'float' | 'boolean' | 'date' | 'json' | 'enum' | 'bytes' | 'file' | 'password';
export type RelationKind = 'belongsTo' | 'hasMany' | 'hasOne' | 'manyToMany';
export type OnDelete = 'cascade' | 'setNull' | 'restrict';

export interface FieldConfig {
  kind: ScalarKind;
  optional: boolean;
  hasDefault: boolean;
  /** A value, a function returning one, or 'now' (dates) */
  default?: unknown;
  unique: boolean;
  index: boolean;
  /** Set on every create and update (dates) */
  updatedAt: boolean;
  /** Full-text search on this field */
  search?: { type: 'text' | 'keyword'; analyzer?: AnalyzerSpec };
  /** enum: allowed values */
  values?: readonly string[];
  /** file: storage bucket */
  bucket?: string;
  /** The value is stored encrypted; `lookup` also stores a keyed fingerprint so equal values can be found */
  encrypted?: { lookup: boolean };
  /** Checked on every write (schema strings: min(n) max(n) email url regex(/.../)) */
  validate?: FieldValidation;
  /**
   * Text to embed for semantic search (schema keyword `embed`). Recorded now; the vectors are
   * made once an embedder is configured (the `ai` option).
   */
  embed?: boolean;
}

/** Checks a value must pass before it is written */
export interface FieldValidation {
  /** Strings: at least this many characters; numbers: at least this value */
  min?: number;
  /** Strings: at most this many characters; numbers: at most this value */
  max?: number;
  email?: boolean;
  url?: boolean;
  regex?: RegExp;
}

/** A stored file (the content lives in blob storage) */
export interface FileRef {
  bucket: string;
  key: string;
  size: number;
  contentType: string;
  etag: string;
}

/** What a file field accepts: bytes, text, a Blob, or bytes with a content type */
export type FileInput = Uint8Array | string | Blob | { data: Uint8Array | string | Blob; contentType?: string };

/**
 * A column. Type parameters: value type, optional, has a default, is the primary key, is unique,
 * is write-only (passwords: can be set, is never returned). They only exist for type inference.
 */
export class Field<T, Opt extends boolean = false, Def extends boolean = false, Pk extends boolean = false, Uniq extends boolean = false, WriteOnly extends boolean = false> {
  declare readonly __type: T;
  declare readonly __opt: Opt;
  declare readonly __def: Def;
  declare readonly __pk: Pk;
  declare readonly __uniq: Uniq;
  declare readonly __writeOnly: WriteOnly;

  constructor(readonly config: FieldConfig) {}

  private with<R>(changes: Partial<FieldConfig>): R {
    return new Field({ ...this.config, ...changes }) as R;
  }

  /** May be null (and can be left out on create) */
  optional(): Field<T, true, Def, Pk, Uniq, WriteOnly> {
    return this.with({ optional: true });
  }

  /** Used when create() leaves the field out: a value, a function, or 'now' for dates */
  default(value: T | (() => T) | (T extends Date ? 'now' : never)): Field<T, Opt, true, Pk, Uniq, WriteOnly> {
    return this.with({ hasDefault: true, default: value });
  }

  /** No two records may share a value (also indexed, and usable in findUnique) */
  unique(): Field<T, Opt, Def, Pk, true, WriteOnly> {
    return this.with({ unique: true });
  }

  /** Index the field for fast lookups */
  index(): Field<T, Opt, Def, Pk, Uniq, WriteOnly> {
    return this.with({ index: true });
  }

  /** Make the field full-text searchable with model.search() */
  search(options: { type?: 'text' | 'keyword'; analyzer?: AnalyzerSpec } = {}): Field<T, Opt, Def, Pk, Uniq, WriteOnly> {
    return this.with({ search: { type: options.type ?? 'text', analyzer: options.analyzer } });
  }

  /**
   * Store the value encrypted (string, text and json fields): it cannot be read from the
   * database file, from SQL, or by anyone without the field key (see the fieldKey option).
   * Reads through the ORM return the plain value.
   *
   * An encrypted field cannot be searched, indexed or sorted by, and cannot be filtered on,
   * with one exception: `{ lookup: true }` also stores a keyed fingerprint of the value, so
   * `where: { field: value }` (exact match) works, and .unique() can be enforced. The price:
   * someone who reads the stored fingerprints can tell which records hold the same value.
   */
  encrypted(options: { lookup?: boolean } = {}): Field<T, Opt, Def, Pk, Uniq, WriteOnly> {
    if (this.config.kind !== 'string' && this.config.kind !== 'text' && this.config.kind !== 'json') {
      throw new Error(`encrypted() is for string, text and json fields, not ${this.config.kind}`);
    }
    return this.with({ encrypted: { lookup: options.lookup === true } });
  }

  /** Dates: set to the current time on every create and update */
  updatedAt(): Field<T, Opt, true, Pk, Uniq> {
    if (this.config.kind !== 'date') throw new Error('updatedAt() is for date fields');
    return this.with({ updatedAt: true, hasDefault: true, default: 'now' });
  }
}

export interface RelationConfig {
  kind: RelationKind;
  target: string;
  optional: boolean;
  onDelete?: OnDelete;
  /** hasMany/hasOne/manyToMany: the relation field on the other model this one pairs with */
  by?: string;
}

/** A link to another model. Type parameters only exist for type inference. */
export class Relation<Target extends string, Kind extends RelationKind, Opt extends boolean = false> {
  declare readonly __target: Target;
  declare readonly __kind: Kind;
  declare readonly __opt: Opt;

  constructor(readonly config: RelationConfig) {}

  /** belongsTo: the link may be empty (the foreign key may be null) */
  optional(): Relation<Target, Kind, true> {
    return new Relation({ ...this.config, optional: true });
  }
}

const field = <T, Pk extends boolean = false, Def extends boolean = false, WriteOnly extends boolean = false>(kind: ScalarKind, extra: Partial<FieldConfig> = {}) =>
  new Field<T, false, Def, Pk, false, WriteOnly>({ kind, optional: false, hasDefault: false, unique: false, index: false, updatedAt: false, ...extra });

/** Field and relation builders */
export const t = {
  /** Auto-incrementing integer primary key */
  id: () => field<number, true, true>('id', { hasDefault: true }),
  /** Random UUID primary key */
  uuid: () => field<string, true, true>('uuid', { hasDefault: true }),
  string: () => field<string>('string'),
  /** Long text (same as string; a hint for tools) */
  text: () => field<string>('text'),
  int: () => field<number>('int'),
  float: () => field<number>('float'),
  boolean: () => field<boolean>('boolean'),
  /** Stored as milliseconds; read back as Date */
  date: () => field<Date>('date'),
  /** Any JSON value, typed as T */
  json: <T = unknown>() => field<T>('json'),
  enum: <const V extends readonly [string, ...string[]]>(values: V) => field<V[number]>('enum', { values }),
  bytes: () => field<Uint8Array>('bytes'),
  /** A file kept in blob storage (bucket created automatically) */
  file: (bucket: string) => field<FileRef>('file', { bucket }),
  /**
   * A password: give the plain password on create and update, only its hash (scrypt, random
   * salt) is stored. Write-only: it is never returned, cannot be selected or filtered on.
   * Check one with `orm.user.verifyPassword(where, password)`.
   */
  password: () => field<string, false, false, true>('password'),

  /** This model points at one `model` record (adds a `<name>Id` foreign key) */
  belongsTo: <T extends string>(model: T, options: { onDelete?: OnDelete } = {}) =>
    new Relation<T, 'belongsTo'>({ kind: 'belongsTo', target: model, optional: false, onDelete: options.onDelete }),
  /** Records of `model` that point back here with belongsTo */
  hasMany: <T extends string>(model: T, options: { by?: string } = {}) =>
    new Relation<T, 'hasMany'>({ kind: 'hasMany', target: model, optional: true, by: options.by }),
  /** The one record of `model` that points back here with belongsTo */
  hasOne: <T extends string>(model: T, options: { by?: string } = {}) =>
    new Relation<T, 'hasOne'>({ kind: 'hasOne', target: model, optional: true, by: options.by }),
  /** Many-to-many through an automatic link table */
  manyToMany: <T extends string>(model: T, options: { by?: string } = {}) =>
    new Relation<T, 'manyToMany'>({ kind: 'manyToMany', target: model, optional: true, by: options.by }),
};

// ---------- Type inference ----------

type AnyField = Field<any, boolean, boolean, boolean, boolean, boolean>;
type AnyRelation = Relation<string, RelationKind, boolean>;
export type ModelDef = Record<string, AnyField | AnyRelation>;
export type SchemaDef = Record<string, ModelDef>;

type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** Every column of a model */
type InputScalarKeys<M> = { [K in keyof M]: M[K] extends AnyField ? K : never }[keyof M] & string;
/** Columns that can be set but are never returned (passwords) */
type WriteOnlyKeys<M> = { [K in keyof M]: M[K] extends Field<any, any, any, any, any, true> ? K : never }[keyof M] & string;
/** Columns that are read back: everything except the write-only ones */
type ScalarKeys<M> = Exclude<InputScalarKeys<M>, WriteOnlyKeys<M>>;
type RelationKeys<M> = { [K in keyof M]: M[K] extends AnyRelation ? K : never }[keyof M] & string;
type BelongsToKeys<M> = { [K in keyof M]: M[K] extends Relation<any, 'belongsTo', any> ? K : never }[keyof M] & string;
type ToManyKeys<M> = { [K in keyof M]: M[K] extends Relation<any, 'hasMany' | 'manyToMany', any> ? K : never }[keyof M] & string;
type PkKey<M> = { [K in keyof M]: M[K] extends Field<any, any, any, true, any, any> ? K : never }[keyof M] & string;
type UniqueKeys<M> = { [K in keyof M]: M[K] extends Field<any, any, any, any, true, any> ? K : never }[keyof M] & string;
type NumberKeys<M> = { [K in keyof M]: M[K] extends Field<number, any, any, any, any, any> ? K : never }[keyof M] & string;

type ValueOf<F> = F extends Field<infer T, infer O, any, any, any, any> ? (O extends true ? T | null : T) : never;
type TargetOf<R> = R extends Relation<infer T, any, any> ? T : never;
type PkType<S, N> = N extends keyof S ? (S[N][PkKey<S[N]>] extends Field<infer T, any, any, any, any, any> ? T : never) : never;
type FkValue<S, R> = R extends Relation<infer T, 'belongsTo', infer O> ? (O extends true ? PkType<S, T> | null : PkType<S, T>) : never;

/** A record's own columns (scalars and foreign keys) */
export type Row<S extends SchemaDef, N extends keyof S> = Simplify<
  { [K in ScalarKeys<S[N]>]: ValueOf<S[N][K]> } & { [K in BelongsToKeys<S[N]> as `${K}Id`]: FkValue<S, S[N][K]> }
>;

type RelationResult<R, P> = R extends Relation<any, 'hasMany' | 'manyToMany', any>
  ? P[]
  : R extends Relation<any, 'belongsTo', infer O>
    ? O extends true ? P | null : P
    : P | null;

type Truthy<V> = V extends false | undefined | null ? never : V;
type NestedArgs<V> = V extends object ? V : {};

/** The shape a query returns for its select/include arguments */
export type Payload<S extends SchemaDef, N extends keyof S, A> = A extends { select: infer Sel }
  ? Sel extends object
    ? Simplify<{
        [K in keyof Sel as K extends keyof Row<S, N> | RelationKeys<S[N]> | '_count' ? (Sel[K] extends Truthy<Sel[K]> ? K : never) : never]: K extends RelationKeys<S[N]>
          ? RelationResult<S[N][K], Payload<S, TargetOf<S[N][K]>, NestedArgs<Sel[K]>>>
          : K extends '_count'
            ? Record<string, number>
            : K extends keyof Row<S, N> ? Row<S, N>[K] : never;
      }>
    : Row<S, N>
  : A extends { include: infer Inc }
    ? Inc extends object
      ? Simplify<
          Row<S, N> & {
            [K in keyof Inc as K extends RelationKeys<S[N]> | '_count' ? (Inc[K] extends Truthy<Inc[K]> ? K : never) : never]: K extends RelationKeys<S[N]>
              ? RelationResult<S[N][K], Payload<S, TargetOf<S[N][K]>, NestedArgs<Inc[K]>>>
              : Record<string, number>;
          }
        >
      : Row<S, N>
    : Row<S, N>;

// ---------- Arguments ----------

type Comparable<T> = T extends Date ? Date | string | number : T;

export type ScalarFilter<T> =
  | Comparable<T>
  | null
  | {
      equals?: Comparable<T> | null;
      not?: Comparable<T> | null | ScalarFilter<T>;
      in?: Comparable<T>[];
      notIn?: Comparable<T>[];
      lt?: Comparable<T>;
      lte?: Comparable<T>;
      gt?: Comparable<T>;
      gte?: Comparable<T>;
      contains?: string;
      startsWith?: string;
      endsWith?: string;
      /** String filters ignore case */
      mode?: 'default' | 'insensitive';
      /** json arrays: contains this element */
      has?: unknown;
    };

type RelationFilter<S extends SchemaDef, R> = R extends Relation<infer T, 'hasMany' | 'manyToMany', any>
  ? { some?: Where<S, T>; every?: Where<S, T>; none?: Where<S, T> }
  : R extends Relation<infer T, any, any>
    ? { is?: Where<S, T> | null; isNot?: Where<S, T> | null } | Where<S, T> | null
    : never;

export type Where<S extends SchemaDef, N extends keyof S> = {
  [K in keyof Row<S, N>]?: ScalarFilter<NonNullable<Row<S, N>[K]>>;
} & {
  [K in RelationKeys<S[N]>]?: RelationFilter<S, S[N][K]>;
} & {
  AND?: Where<S, N> | Where<S, N>[];
  OR?: Where<S, N>[];
  NOT?: Where<S, N> | Where<S, N>[];
};

/** Identifies one record: by primary key or a unique field */
export type WhereUnique<S extends SchemaDef, N extends keyof S> = {
  [K in PkKey<S[N]> | UniqueKeys<S[N]>]?: Comparable<NonNullable<Row<S, N>[K & keyof Row<S, N>]>>;
} & Where<S, N>;

export type OrderBy<S extends SchemaDef, N extends keyof S> =
  | { [K in keyof Row<S, N>]?: 'asc' | 'desc' }
  | { [K in keyof Row<S, N>]?: 'asc' | 'desc' }[];

type ScalarInput<F> = F extends Field<infer T, infer O, any, any, any, any>
  ? (T extends Date ? Date | string | number : T extends FileRef ? FileInput : T) | (O extends true ? null : never)
  : never;

type RequiredScalarKeys<M> = { [K in InputScalarKeys<M>]: M[K] extends Field<any, false, false, any, any, any> ? K : never }[InputScalarKeys<M>];
type OptionalScalarKeys<M> = Exclude<InputScalarKeys<M>, RequiredScalarKeys<M>>;

type ToOneCreate<S extends SchemaDef, T extends keyof S> = { connect?: WhereUnique<S, T>; create?: CreateData<S, T>; connectOrCreate?: { where: WhereUnique<S, T>; create: CreateData<S, T> } };
type ToManyCreate<S extends SchemaDef, T extends keyof S> = {
  connect?: WhereUnique<S, T> | WhereUnique<S, T>[];
  create?: CreateData<S, T> | CreateData<S, T>[];
};

export type CreateData<S extends SchemaDef, N extends keyof S> = Simplify<
  { [K in RequiredScalarKeys<S[N]>]: ScalarInput<S[N][K]> } & { [K in OptionalScalarKeys<S[N]>]?: ScalarInput<S[N][K]> } & {
    [K in BelongsToKeys<S[N]> as `${K}Id`]?: FkValue<S, S[N][K]>;
  } & {
    [K in RelationKeys<S[N]>]?: S[N][K] extends Relation<infer T, infer Kind, any>
      ? Kind extends 'hasMany' | 'manyToMany' ? ToManyCreate<S, T> : ToOneCreate<S, T>
      : never;
  }
>;

type NumberUpdate = number | { set?: number; increment?: number; decrement?: number; multiply?: number; divide?: number };

export type UpdateData<S extends SchemaDef, N extends keyof S> = Simplify<
  { [K in Exclude<InputScalarKeys<S[N]>, PkKey<S[N]>>]?: K extends NumberKeys<S[N]> ? NumberUpdate | ScalarInput<S[N][K]> : ScalarInput<S[N][K]> } & {
    [K in BelongsToKeys<S[N]> as `${K}Id`]?: FkValue<S, S[N][K]>;
  } & {
    [K in RelationKeys<S[N]>]?: S[N][K] extends Relation<infer T, infer Kind, any>
      ? Kind extends 'hasMany' | 'manyToMany'
        ? ToManyCreate<S, T> & { disconnect?: WhereUnique<S, T> | WhereUnique<S, T>[]; set?: WhereUnique<S, T>[]; delete?: WhereUnique<S, T> | WhereUnique<S, T>[] }
        : ToOneCreate<S, T> & { disconnect?: boolean; delete?: boolean }
      : never;
  }
>;

type RelationArgs<S extends SchemaDef, R> = R extends Relation<infer T, infer Kind, any>
  ? Kind extends 'hasMany' | 'manyToMany'
    ? boolean | FindManyArgs<S, T>
    : boolean | { select?: Select<S, T>; include?: Include<S, T> }
  : never;

export type Select<S extends SchemaDef, N extends keyof S> = { [K in keyof Row<S, N>]?: boolean } & {
  [K in RelationKeys<S[N]>]?: RelationArgs<S, S[N][K]>;
} & { _count?: boolean | { select: { [K in ToManyKeys<S[N]>]?: boolean } } };

export type Include<S extends SchemaDef, N extends keyof S> = {
  [K in RelationKeys<S[N]>]?: RelationArgs<S, S[N][K]>;
} & { _count?: boolean | { select: { [K in ToManyKeys<S[N]>]?: boolean } } };

export interface FindManyArgs<S extends SchemaDef, N extends keyof S> {
  where?: Where<S, N>;
  orderBy?: OrderBy<S, N>;
  /** Number of records (negative: from the end) */
  take?: number;
  skip?: number;
  /** Start at this record (combine with skip: 1 to start after it) */
  cursor?: WhereUnique<S, N>;
  select?: Select<S, N>;
  include?: Include<S, N>;
  /** Only the first record for each combination of these fields */
  distinct?: (keyof Row<S, N>)[];
}

export interface FindUniqueArgs<S extends SchemaDef, N extends keyof S> {
  where: WhereUnique<S, N>;
  select?: Select<S, N>;
  include?: Include<S, N>;
}

type AggregateSpec<S extends SchemaDef, N extends keyof S> = { [K in NumberKeys<S[N]>]?: true };
type MinMaxSpec<S extends SchemaDef, N extends keyof S> = { [K in keyof Row<S, N>]?: true };

export interface AggregateArgs<S extends SchemaDef, N extends keyof S> {
  where?: Where<S, N>;
  _count?: true | { [K in keyof Row<S, N> | '_all']?: true };
  _sum?: AggregateSpec<S, N>;
  _avg?: AggregateSpec<S, N>;
  _min?: MinMaxSpec<S, N>;
  _max?: MinMaxSpec<S, N>;
}

export type AggregateResult<S extends SchemaDef, N extends keyof S, A> = Simplify<
  (A extends { _count: true } ? { _count: number } : A extends { _count: infer C } ? { _count: { [K in keyof C]: number } } : {}) &
    (A extends { _sum: infer X } ? { _sum: { [K in keyof X]: number | null } } : {}) &
    (A extends { _avg: infer X } ? { _avg: { [K in keyof X]: number | null } } : {}) &
    (A extends { _min: infer X } ? { _min: { [K in keyof X]: K extends keyof Row<S, N> ? Row<S, N>[K] | null : never } } : {}) &
    (A extends { _max: infer X } ? { _max: { [K in keyof X]: K extends keyof Row<S, N> ? Row<S, N>[K] | null : never } } : {})
>;

export interface GroupByArgs<S extends SchemaDef, N extends keyof S> extends AggregateArgs<S, N> {
  by: (keyof Row<S, N>)[];
  orderBy?: OrderBy<S, N>;
}

export type GroupByResult<S extends SchemaDef, N extends keyof S, A> = Simplify<
  (A extends { by: (infer K)[] } ? { [P in K & keyof Row<S, N>]: Row<S, N>[P] } : {}) & AggregateResult<S, N, A>
>;
