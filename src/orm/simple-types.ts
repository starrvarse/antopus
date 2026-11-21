// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
/**
 * Types of the simple API, worked out from the schema strings themselves with template
 * literal types: `antopus(path, { User: { email: 'string unique', posts: 'Post[]' } })` gives
 * fully typed rows, inputs, filters and relation names with no code generation.
 *
 * Each schema string is parsed once per distinct string (type aliases are cached by their
 * arguments) and each model once, so big schemas stay quick to check. Only what matters for
 * types is parsed: the type word, `?`, `unique`, and whether there is a default. Everything
 * else (modifiers, the regex, the default itself) is checked at runtime when the database
 * opens; a string the types cannot read precisely falls back to the field's base type.
 */
import type { Field, Relation, RelationKind, FileRef, FileInput } from './schema.js';

/** Any JSON value (the type of a `json` field) */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

type AnyField = Field<any, boolean, boolean, boolean, boolean, boolean>;
type AnyRelation = Relation<string, RelationKind, boolean>;

/** One field of a simple schema: a schema string, or a t.* field or relation */
export type FieldSpec = string | AnyField | AnyRelation;
/** A model: fields, plus the options $softDelete, $history and $ttl */
export type ModelSpec = { [field: string]: FieldSpec | boolean };
/** A simple schema: models by name */
export type SimpleSchema = { [model: string]: ModelSpec };

type Simplify<T> = { [K in keyof T]: T[K] } & {};

// ---------- Parsing a schema string ----------

type Trim<S extends string> = S extends ` ${infer R}` ? Trim<R> : S extends `${infer R} ` ? Trim<R> : S;
/** Drop regex(/.../): its body may hold any character */
type NoRegex<S extends string> = S extends `${infer A}regex(${infer R}` ? (R extends `${string}) ${infer B}` ? `${A} ${B}` : A) : S;
/** Text before the default */
type BeforeDefault<S extends string> = S extends `${infer A}=${string}` ? A : S;
/** "a | b" -> "a|b" */
type Pipes<S extends string> = S extends `${infer A} |${infer B}` ? Pipes<`${A}|${B}`> : S extends `${infer A}| ${infer B}` ? Pipes<`${A}|${B}`> : S;
type FirstWord<S extends string> = S extends `${infer W} ${string}` ? W : S;

/** What the types need from a schema string */
interface Spec<Tok extends string, Opt extends boolean, Def extends boolean, Uniq extends boolean> {
  tok: Tok;
  opt: Opt;
  def: Def;
  uniq: Uniq;
}

type ParseSpec<V extends string> = NoRegex<V> extends infer C extends string
  ? Pipes<Trim<BeforeDefault<C>>> extends infer H extends string
    ? FirstWord<H> extends infer W extends string
      ? Spec<
          W extends `${infer T}?` ? T : W,
          W extends `${string}?` ? true : false,
          C extends `${string}=${string}` ? true : false,
          ` ${H} ` extends `${string} unique ${string}` ? true : false
        >
      : never
    : never
  : never;

type EnumValues<T extends string> = T extends `${infer A}|${infer B}` ? A | EnumValues<B> : T;

/** The type words of schema strings */
export type TypeWord = 'string' | 'text' | 'int' | 'float' | 'number' | 'bool' | 'boolean' | 'date' | 'json' | 'bytes' | 'uuid' | 'password' | 'id';

type ScalarOf<T extends string> = T extends 'string' | 'text' | 'uuid' | 'password'
  ? string
  : T extends 'int' | 'float' | 'number' | 'id'
    ? number
    : T extends 'bool' | 'boolean'
      ? boolean
      : T extends 'date'
        ? Date
        : T extends 'json'
          ? Json
          : T extends 'bytes'
            ? Uint8Array
            : T extends `file(${string})`
              ? FileRef
              : T extends `${string}|${string}`
                ? EnumValues<T>
                : never;

// ---------- Fields, normalised ----------

/** A column: value type, optional, has a default, primary key, unique, write-only, set by the database only */
interface F<V, O extends boolean, D extends boolean, P extends boolean, U extends boolean, W extends boolean, RO extends boolean = false> {
  k: 'f';
  v: V;
  o: O;
  d: D;
  pk: P;
  u: U;
  w: W;
  ro: RO;
}
/** A relation: target model, a list, may be empty, belongs-to (has a foreign key) */
interface R<To extends string, Many extends boolean, O extends boolean, BT extends boolean> {
  k: 'r';
  to: To;
  many: Many;
  o: O;
  bt: BT;
}

type StringField<S, K, P> = P extends Spec<infer Tok, infer Opt, infer Def, infer Uniq>
  ? K extends 'id'
    ? Tok extends 'uuid' ? F<string, false, true, true, true, false> : F<number, false, true, true, true, false>
    : Tok extends `${infer M}[]${string}`
      ? R<M, true, true, false>
      : Tok extends keyof S & string
        ? R<Tok, false, Opt, true>
        : F<ScalarOf<Tok>, Opt, Tok extends 'uuid' ? true : Def, false, Uniq, Tok extends 'password' ? true : false>
  : never;

type Describe<S, K, V> = V extends string
  ? StringField<S, K, ParseSpec<V>>
  : V extends Field<infer T, infer O, infer D, infer P, infer U, infer W>
    ? F<T, O, D, P, U, W>
    : V extends Relation<infer M, infer Kind, infer O>
      ? Kind extends 'belongsTo' ? R<M, false, O, true> : Kind extends 'hasOne' ? R<M, false, true, false> : R<M, true, true, false>
      : never;

type HasPk<M> = 'id' extends keyof M ? true : true extends { [K in keyof M]: M[K] extends Field<any, any, any, true, any, any> ? true : never }[keyof M] ? true : false;

/** Fields the database adds to every model unless it defines them */
type AutoFields<M> = (HasPk<M> extends true ? {} : { id: F<number, false, true, true, true, false> }) &
  ('createdAt' extends keyof M ? {} : { createdAt: F<Date, false, true, false, false, false> }) &
  ('updatedAt' extends keyof M ? {} : { updatedAt: F<Date, false, true, false, false, false, true> }) &
  (M extends { $softDelete: true } ? ('deletedAt' extends keyof M ? {} : { deletedAt: F<Date, true, false, false, false, false, true> }) : {}) &
  (M extends { $ttl: infer T extends string } ? (T extends keyof M ? {} : { [P in T]: F<Date, true, false, false, false, false> }) : {});

/** @internal A model with every field described (computed once per model) */
export type ModelOf<S, N extends keyof S> = Simplify<
  { [K in keyof S[N] as K extends `$${string}` ? never : K]: Describe<S, K, S[N][K]> } & AutoFields<S[N]>
>;

/** M[K] for a key known to be one of M's (keys narrowed with & string lose that) */
type At<M, K> = K extends keyof M ? M[K] : never;

type AnyF = F<any, boolean, boolean, boolean, boolean, boolean, boolean>;
type AnyR = R<string, boolean, boolean, boolean>;

type FieldKeys<M> = { [K in keyof M]: M[K] extends AnyF ? K : never }[keyof M] & string;
type ReadKeys<M> = { [K in keyof M]: M[K] extends F<any, any, any, any, any, false, any> ? K : never }[keyof M] & string;
type InputKeys<M> = { [K in keyof M]: M[K] extends F<any, any, any, any, any, any, false> ? K : never }[keyof M] & string;
type RequiredKeys<M> = { [K in keyof M]: M[K] extends F<any, false, false, any, any, any, false> ? K : never }[keyof M] & string;
type PkKeys<M> = { [K in keyof M]: M[K] extends F<any, any, any, true, any, any, any> ? K : never }[keyof M] & string;
type UniqueKeys<M> = { [K in keyof M]: M[K] extends F<any, any, any, any, true, false, any> ? K : never }[keyof M] & string;
type NumberKeys<M> = { [K in keyof M]: M[K] extends F<number, any, any, any, any, any, any> ? K : never }[keyof M] & string;
type RelKeys<M> = { [K in keyof M]: M[K] extends AnyR ? K : never }[keyof M] & string;
type OneKeys<M> = { [K in keyof M]: M[K] extends R<any, false, any, any> ? K : never }[keyof M] & string;
type ManyKeys<M> = { [K in keyof M]: M[K] extends R<any, true, any, any> ? K : never }[keyof M] & string;
type BtKeys<M> = { [K in keyof M]: M[K] extends R<any, any, any, true> ? K : never }[keyof M] & string;
type RequiredBtKeys<M> = { [K in keyof M]: M[K] extends R<any, false, false, true> ? K : never }[keyof M] & string;

type TargetOf<D> = D extends R<infer To, any, any, any> ? To : never;
type ValueOf<D> = D extends F<infer V, infer O, any, any, any, any, any> ? (O extends true ? V | null : V) : never;

/** The type of a model's primary key */
export type PkOf<S, N extends keyof S> = ModelOf<S, N>[PkKeys<ModelOf<S, N>> & keyof ModelOf<S, N>] extends F<infer V, any, any, any, any, any, any> ? V : never;

type FkValue<S, D> = D extends R<infer To, any, infer O, true> ? (To extends keyof S ? (O extends true ? PkOf<S, To> | null : PkOf<S, To>) : never) : never;

// ---------- Rows ----------

/** A record as reads return it: every field but passwords, plus `<relation>Id` foreign keys */
export type SimpleRow<S, N extends keyof S> = Simplify<
  { [K in ReadKeys<ModelOf<S, N>>]: ValueOf<At<ModelOf<S, N>, K>> } & { [K in BtKeys<ModelOf<S, N>> as `${K}Id`]: FkValue<S, At<ModelOf<S, N>, K>> }
>;

/** Names of a model's relations (what .with() takes), one level deep or two ("posts.tags") */
export type WithPath<S, N extends keyof S> =
  | RelKeys<ModelOf<S, N>>
  | { [K in RelKeys<ModelOf<S, N>>]: TargetOf<At<ModelOf<S, N>, K>> extends infer T extends keyof S ? `${K}.${RelKeys<ModelOf<S, T>>}` : never }[RelKeys<ModelOf<S, N>>];

type WHead<W extends string> = W extends `${infer H}.${string}` ? H : W;
type WTail<W extends string, K extends string> = W extends `${K}.${infer T}` ? T : never;

type SoftDeletes<S, T> = T extends keyof S ? (S[T] extends { $softDelete: true } ? true : false) : false;

/** What `.with(...)` adds to each record */
export type WithResult<S, N extends keyof S, W extends string> = {
  [K in RelKeys<ModelOf<S, N>> as K extends WHead<W> ? K : never]: At<ModelOf<S, N>, K> extends R<infer To, infer Many, infer O, any>
    ? To extends keyof S
      ? Many extends true
        ? Simplify<SimpleRow<S, To> & WithResult<S, To, WTail<W, K>>>[]
        : // A soft-deleted record is not loaded: the link reads as null
          O extends true
          ? Simplify<SimpleRow<S, To> & WithResult<S, To, WTail<W, K>>> | null
          : SoftDeletes<S, To> extends true
            ? Simplify<SimpleRow<S, To> & WithResult<S, To, WTail<W, K>>> | null
            : Simplify<SimpleRow<S, To> & WithResult<S, To, WTail<W, K>>>
      : never
    : never;
};

/** A row after .select(...) and .with(...) */
export type Selected<S, N extends keyof S, Sel extends string, W extends string> = [Sel] extends [never]
  ? [W] extends [never]
    ? SimpleRow<S, N>
    : Simplify<SimpleRow<S, N> & WithResult<S, N, W>>
  : Simplify<{ [K in keyof SimpleRow<S, N> as K extends Sel ? K : never]: SimpleRow<S, N>[K] } & WithResult<S, N, W>>;

// ---------- Inputs ----------

type InputValue<D> = D extends F<infer V, infer O, any, any, any, any, any>
  ? (V extends Date ? Date | string | number : V extends FileRef ? FileInput : V) | (O extends true ? null : never)
  : never;

/** One related record: its id, its unique value, an object with a unique field (link) or a new record (create) */
export type LinkInput<S, T> = T extends keyof S ? PkOf<S, T> | string | UniqueRef<S, T> | AddInput<S, T> : never;
/**
 * An element of a list relation of model `From`: like LinkInput, but a new record made through
 * the list need not give its link back to `From` (it is set to the record being written)
 */
export type ListInput<S, T, From> = T extends keyof S ? PkOf<S, T> | string | UniqueRef<S, T> | AddInputFrom<S, T, From> : never;
/** An existing record only: its id, its unique value or an object with a unique field */
export type LinkRef<S, T> = T extends keyof S ? PkOf<S, T> | string | UniqueRef<S, T> : never;
/** A record named by one of its unique fields */
export type UniqueRef<S, T extends keyof S> = { [K in UniqueKeys<ModelOf<S, T>>]?: InputValue<At<ModelOf<S, T>, K>> };

/** Required belongs-to links of M, except those pointing back at From */
type RequiredLinks<M, From> = { [K in keyof M]: M[K] extends R<infer To, false, false, true> ? (To extends From ? never : K) : never }[keyof M] & string;

/** What add() takes: required fields must be there, optional and defaulted ones may be */
export type AddInput<S, N extends keyof S> = AddInputFrom<S, N, never>;

type AddInputFrom<S, N extends keyof S, From> = Simplify<
  { [K in RequiredKeys<ModelOf<S, N>>]: InputValue<At<ModelOf<S, N>, K>> } & {
    [K in Exclude<InputKeys<ModelOf<S, N>>, RequiredKeys<ModelOf<S, N>>>]?: InputValue<At<ModelOf<S, N>, K>>;
  } & { [K in RequiredLinks<ModelOf<S, N>, From>]: LinkInput<S, TargetOf<At<ModelOf<S, N>, K>>> } & {
    [K in Exclude<OneKeys<ModelOf<S, N>>, RequiredLinks<ModelOf<S, N>, From>>]?: LinkInput<S, TargetOf<At<ModelOf<S, N>, K>>> | null;
  } & { [K in ManyKeys<ModelOf<S, N>>]?: ListInput<S, TargetOf<At<ModelOf<S, N>, K>>, N>[] }
>;

/** Number fields in set(): a value or an operation */
export type NumberOp = { increment?: number; decrement?: number; multiply?: number; divide?: number };

/** What set() takes: any field; a list relation is replaced by a list, or changed with { add, remove } */
export type SetInput<S, N extends keyof S> = Simplify<
  {
    [K in Exclude<InputKeys<ModelOf<S, N>>, PkKeys<ModelOf<S, N>>>]?: InputValue<At<ModelOf<S, N>, K>> | (K extends NumberKeys<ModelOf<S, N>> ? NumberOp : never);
  } & { [K in RequiredBtKeys<ModelOf<S, N>>]?: LinkInput<S, TargetOf<At<ModelOf<S, N>, K>>> } & {
    [K in Exclude<OneKeys<ModelOf<S, N>>, RequiredBtKeys<ModelOf<S, N>>>]?: LinkInput<S, TargetOf<At<ModelOf<S, N>, K>>> | null;
  } & {
    [K in ManyKeys<ModelOf<S, N>>]?:
      | ListInput<S, TargetOf<At<ModelOf<S, N>, K>>, N>[]
      | { add?: ListInput<S, TargetOf<At<ModelOf<S, N>, K>>, N>[]; remove?: LinkRef<S, TargetOf<At<ModelOf<S, N>, K>>>[] };
  }
>;

// ---------- Filters ----------

type Cmp<V> = V extends Date ? Date | string | number : V;

/** Operators on one field */
export interface FilterOps<V> {
  equals?: Cmp<V> | null;
  not?: Cmp<V> | null | readonly Cmp<V>[] | FilterOps<V>;
  in?: readonly Cmp<V>[];
  notIn?: readonly Cmp<V>[];
  gt?: Cmp<V>;
  gte?: Cmp<V>;
  lt?: Cmp<V>;
  lte?: Cmp<V>;
  startsWith?: string;
  endsWith?: string;
  contains?: string;
  /** json arrays: holds this element */
  has?: unknown;
}

/** A field in a filter: a value (equals), a list (one of), null (is empty) or operators */
export type FieldFilter<V> = Cmp<V> | readonly Cmp<V>[] | null | FilterOps<V>;

/**
 * A filter: fields with values or operators, relations with a nested filter (a list relation
 * matches when some related record does, or say some / every / none), or / and / not.
 */
export type Filter<S, N extends keyof S> = {
  [K in ReadKeys<ModelOf<S, N>>]?: FieldFilter<NonNullable<ValueOf<At<ModelOf<S, N>, K>>>>;
} & {
  [K in BtKeys<ModelOf<S, N>> as `${K}Id`]?: FieldFilter<NonNullable<FkValue<S, At<ModelOf<S, N>, K>>>>;
} & {
  [K in OneKeys<ModelOf<S, N>>]?: TargetOf<At<ModelOf<S, N>, K>> extends infer T extends keyof S ? Filter<S, T> | PkOf<S, T> | null : never;
} & {
  [K in ManyKeys<ModelOf<S, N>>]?: TargetOf<At<ModelOf<S, N>, K>> extends infer T extends keyof S
    ? Filter<S, T> | { some?: Filter<S, T>; every?: Filter<S, T>; none?: Filter<S, T> }
    : never;
} & {
  or?: Filter<S, N>[];
  and?: Filter<S, N>[];
  not?: Filter<S, N> | Filter<S, N>[];
};

/** A sort key: a field name, `-name` for descending */
export type SortKey<S, N extends keyof S> = (keyof SimpleRow<S, N> & string) | `-${keyof SimpleRow<S, N> & string}`;
/** A field that can be picked with .select() */
export type SelectKey<S, N extends keyof S> = keyof SimpleRow<S, N> & string;

/** The way get(), set() and remove() name one record: its id, its unique text value, or an object with a unique field */
export type IdOrUnique<S, N extends keyof S> = PkOf<S, N> | string | UniqueRef<S, N>;

/** One change of a record ($history) */
export interface HistoryEntry<Row> {
  id: number;
  action: 'add' | 'set' | 'remove' | 'restore';
  at: Date;
  /** Fields the change named */
  changed: string[];
  /** The record after the change (for a removal: as it was) */
  data: Row;
}

// ---------- Checking a schema ----------

type KnownType<S, T extends string> = T extends TypeWord | `file(${string})` | `${string}|${string}`
  ? true
  : T extends keyof S
    ? true
    : T extends `${infer M}[]${string}`
      ? M extends keyof S ? true : false
      : false;

type CheckField<S, V> = V extends string
  ? ParseSpec<V> extends Spec<infer Tok, any, any, any>
    ? KnownType<S, Tok> extends true ? V : { error: `"${Tok}" is not a type or a model of this schema` }
    : V
  : V;

/** The schema, with every string whose type word is neither a type nor a model turned into { error: message } (so the type error says why) */
export type CheckSchema<S> = { [N in keyof S]: { [K in keyof S[N]]: K extends `$${string}` ? S[N][K] : CheckField<S, S[N][K]> } };
