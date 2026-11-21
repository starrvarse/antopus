// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
export enum TokenType {
  KEYWORD,
  IDENTIFIER,
  NUMBER,
  STRING,
  SYMBOL,
  PARAMETER,
  EOF
}

export interface Token {
  type: TokenType;
  value: string;
  pos: number;
  /** For a parameter: its position among the statement's parameters, from 0 */
  index?: number;
  /** A "double-quoted" token: a name wherever a name is expected, a string anywhere else */
  quoted?: boolean;
}

export interface ColumnDef {
  name: string;
  type: string;
  isPrimaryKey?: boolean;
  isAutoIncrement?: boolean;
  isUnique?: boolean;
  isNotNull?: boolean;
}

export type ASTStatement =
  | CreateTableStatement
  | InsertStatement
  | SelectStatement
  | SelectQuery
  | UpdateStatement
  | DeleteStatement
  | CreateIndexStatement
  | DropTableStatement
  | TransactionStatement
  | ExplainStatement
  | CreateViewStatement
  | DropViewStatement
  | AlterTableStatement;

/** BEGIN [TRANSACTION] / START TRANSACTION, COMMIT / END, ROLLBACK */
export interface TransactionStatement {
  type: 'BEGIN' | 'COMMIT' | 'ROLLBACK';
}

export interface CreateTableStatement {
  type: 'CREATE_TABLE';
  tableName: string;
  ifNotExists: boolean;
  columns: ColumnDef[];
}

export interface InsertStatement {
  type: 'INSERT';
  tableName: string;
  columns?: string[];
  /** Rows of literals ('?' = next parameter). Empty when `rows` is set. */
  values: any[][];
  /** Rows of expressions: set instead of `values` when the statement uses anything beyond plain literals */
  rows?: Expr[][];
  onConflict?: OnConflictClause;
  returning?: QueryItem[];
}

/** INSERT ... ON CONFLICT [(column)] DO NOTHING | DO UPDATE SET ... [WHERE ...] */
export interface OnConflictClause {
  /** The primary key or a unique column; left out, any of them */
  target?: string;
  action: 'NOTHING' | 'UPDATE';
  /** DO UPDATE: the row being updated is named by the table, the row that was to be inserted is `excluded` */
  set?: Assignment[];
  where?: Expr;
}

export interface Assignment {
  column: string;
  expr: Expr;
}

export type BinaryOp = '=' | '!=' | '<' | '<=' | '>' | '>=' | 'LIKE' | 'IN';

/** Operators of a `binary` expression */
export type ExprOperator = '=' | '!=' | '<' | '<=' | '>' | '>=' | 'LIKE' | 'AND' | 'OR' | '+' | '-' | '*' | '/' | '%' | '||';

/**
 * A value computed per row. The first four kinds are all the simple statements use: a column, a
 * literal ('?' = next parameter), `*` (inside COUNT) or a function call. The others come with
 * the full expression syntax (OR, parentheses, arithmetic, IN, BETWEEN, CASE, subqueries);
 * there a parameter is a `param` with its position in the statement.
 */
export type Expr =
  | { kind: 'column'; name: string }
  | { kind: 'literal'; value: any }
  | { kind: 'star'; table?: string }
  | { kind: 'call'; name: string; args: Expr[]; distinct?: boolean }
  | { kind: 'param'; index: number }
  | { kind: 'unary'; op: 'NOT' | '-'; operand: Expr }
  | { kind: 'binary'; op: ExprOperator; left: Expr; right: Expr }
  | { kind: 'isnull'; operand: Expr; negated: boolean }
  | { kind: 'between'; operand: Expr; low: Expr; high: Expr; negated: boolean }
  | { kind: 'in'; operand: Expr; list?: Expr[]; query?: SelectQuery; negated: boolean }
  | { kind: 'exists'; query: SelectQuery; negated: boolean }
  | { kind: 'subquery'; query: SelectQuery }
  | { kind: 'case'; operand?: Expr; branches: { when: Expr; then: Expr }[]; otherwise?: Expr };

export const AGGREGATE_FUNCTIONS: ReadonlySet<string> = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'TOTAL', 'GROUP_CONCAT']);

export interface WhereClause {
  column: string;
  operator: BinaryOp;
  value: any;
  isJsonExtract?: boolean;
  jsonPath?: string;
  /** Left side when it is not a plain column, e.g. LOWER(name); `column` then holds its text */
  expr?: Expr;
  /** Right side when it is not a literal or parameter, e.g. LOWER(?) or another column */
  valueExpr?: Expr;
}

export interface SelectItem {
  expr: Expr;
  /** Name of the result column: the alias, else the expression as written */
  name: string;
  /** Canonical form, used to match ORDER BY terms */
  key: string;
}

/**
 * A simple SELECT: one table, conditions joined by AND, one ORDER BY term. Statements of this
 * shape keep this form (and the way they have always been run); everything else is a SelectQuery.
 */
export interface SelectStatement {
  type: 'SELECT';
  columns: string[]; // ['*'] or specific columns (result column names when `items` is set)
  /** Set when the projection has expressions, functions, aggregates or aliases */
  items?: SelectItem[];
  groupBy?: string[];
  tableName: string;
  where?: WhereClause[];
  /** `column` is a column name, alias, or canonical expression (see SelectItem.key) */
  orderBy?: { column: string; direction: 'ASC' | 'DESC' };
  limit?: number;
  offset?: number;
  /**
   * @internal The same statement in the general form (kept by the parser, not enumerable): used
   * when the name turns out to be a view, and by EXPLAIN
   */
  readonly query?: SelectQuery;
}

/** One entry of a select list or RETURNING list: an expression, `*` or `alias.*` */
export interface QueryItem {
  expr: Expr;
  alias?: string;
  /** The expression as written (names the result column when there is no alias) */
  text: string;
}

export type FromSource =
  | { kind: 'table'; name: string; alias?: string }
  | { kind: 'subquery'; query: SelectQuery; alias: string };

export interface JoinClause {
  type: 'INNER' | 'LEFT' | 'CROSS';
  source: FromSource;
  on?: Expr;
}

/** One SELECT ... FROM ... WHERE ... GROUP BY ... HAVING */
export interface SelectCore {
  kind: 'select';
  distinct: boolean;
  items: QueryItem[];
  from?: FromSource;
  joins: JoinClause[];
  where?: Expr;
  groupBy?: Expr[];
  having?: Expr;
}

export type QueryBody = SelectCore | { kind: 'compound'; all: boolean; left: QueryBody; right: QueryBody };

export interface OrderTerm {
  expr: Expr;
  direction: 'ASC' | 'DESC';
}

/** A table of a WITH clause */
export interface CommonTable {
  name: string;
  columns?: string[];
  query: SelectQuery;
}

/** The full SELECT: WITH, joins, subqueries, UNION, any expression */
export interface SelectQuery {
  type: 'QUERY';
  with?: { recursive: boolean; tables: CommonTable[] };
  body: QueryBody;
  orderBy?: OrderTerm[];
  limit?: Expr;
  offset?: Expr;
}

export interface ExplainStatement {
  type: 'EXPLAIN';
  statement: SelectStatement | SelectQuery;
}

export interface CreateViewStatement {
  type: 'CREATE_VIEW';
  viewName: string;
  ifNotExists: boolean;
  columns?: string[];
  query: SelectQuery;
  /** The SELECT as written; this text is what the catalog keeps */
  sql: string;
}

export interface DropViewStatement {
  type: 'DROP_VIEW';
  viewName: string;
  ifExists: boolean;
}

export interface AlterTableStatement {
  type: 'ALTER_TABLE';
  tableName: string;
  action:
    | { kind: 'ADD_COLUMN'; column: ColumnDef }
    | { kind: 'RENAME_TABLE'; newName: string }
    | { kind: 'RENAME_COLUMN'; from: string; to: string };
}

export interface UpdateStatement {
  type: 'UPDATE';
  tableName: string;
  set: Record<string, any>;
  where?: WhereClause[];
  /** Set instead of `set` when a value is an expression (SET n = n + 1) */
  assignments?: Assignment[];
  /** Set instead of `where` when the condition is more than simple comparisons joined by AND */
  whereExpr?: Expr;
  returning?: QueryItem[];
}

export interface DeleteStatement {
  type: 'DELETE';
  tableName: string;
  where?: WhereClause[];
  whereExpr?: Expr;
  returning?: QueryItem[];
}

export interface CreateIndexStatement {
  type: 'CREATE_INDEX';
  indexName: string;
  tableName: string;
  column: string;
  isUnique?: boolean;
  ifNotExists?: boolean;
}

export interface DropTableStatement {
  type: 'DROP_TABLE';
  tableName: string;
  ifExists?: boolean;
}

/** Reserved SQL keywords. These cannot be used as table or column names. */
export const SQL_RESERVED_WORDS: ReadonlySet<string> = new Set([
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET',
  'DELETE', 'CREATE', 'TABLE', 'INDEX', 'DROP', 'PRIMARY', 'KEY', 'AUTOINCREMENT',
  'UNIQUE', 'NOT', 'NULL', 'ORDER', 'BY', 'ASC', 'DESC', 'LIMIT', 'OFFSET',
  'IF', 'EXISTS', 'ON', 'AND', 'OR', 'LIKE', 'IN'
]);

export class SQLLexer {
  private input: string;
  private pos = 0;

  constructor(input: string) {
    this.input = input.trim();
  }

  tokenize(): Token[] {
    const tokens: Token[] = [];
    const len = this.input.length;
    let params = 0;

    while (this.pos < len) {
      const ch = this.input[this.pos];

      // Whitespace
      if (/\s/.test(ch)) {
        this.pos++;
        continue;
      }

      // Single line comment --
      if (ch === '-' && this.input[this.pos + 1] === '-') {
        this.pos += 2;
        while (this.pos < len && this.input[this.pos] !== '\n') {
          this.pos++;
        }
        continue;
      }

      // Block comment /* ... */ (not nested, as in standard SQL); an unclosed one runs to the end
      if (ch === '/' && this.input[this.pos + 1] === '*') {
        const close = this.input.indexOf('*/', this.pos + 2);
        this.pos = close === -1 ? len : close + 2;
        continue;
      }

      // Parameter ?
      if (ch === '?') {
        tokens.push({ type: TokenType.PARAMETER, value: '?', pos: this.pos++, index: params++ });
        continue;
      }

      // Strings ('hello' or "hello")
      if (ch === "'" || ch === '"') {
        const quote = ch;
        const start = ++this.pos;
        let str = '';
        for (;;) {
          // A string that never ends is an error (it was read to the end of the text, so a
          // statement with a quote missing ran as something other than what was written)
          if (this.pos >= len) throw new Error(`Unterminated string: the ${quote === "'" ? 'quote' : 'double quote'} at position ${start - 1} is never closed`);
          const c = this.input[this.pos];
          if (c === quote) {
            // A doubled quote inside the string is one quote character (standard SQL: 'it''s')
            if (this.input[this.pos + 1] === quote) {
              str += quote;
              this.pos += 2;
              continue;
            }
            break;
          }
          if (c === '\\') {
            // The backslash escape stays as before: \' is a quote, \\ a backslash
            this.pos++;
            if (this.pos >= len) continue;
          }
          str += this.input[this.pos++];
        }
        this.pos++; // Skip closing quote
        tokens.push(quote === '"' ? { type: TokenType.STRING, value: str, pos: start, quoted: true } : { type: TokenType.STRING, value: str, pos: start });
        continue;
      }

      // Numbers
      if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(this.input[this.pos + 1]))) {
        const start = this.pos;
        let numStr = ch;
        this.pos++;
        while (this.pos < len && /[0-9.]/.test(this.input[this.pos])) {
          numStr += this.input[this.pos++];
        }
        tokens.push({ type: TokenType.NUMBER, value: numStr, pos: start });
        continue;
      }

      // Identifiers / Keywords
      if (/[a-zA-Z_]/.test(ch)) {
        const start = this.pos;
        let word = '';
        while (this.pos < len && /[a-zA-Z0-9_.]/.test(this.input[this.pos])) {
          word += this.input[this.pos++];
        }
        const upper = word.toUpperCase();
        if (SQL_RESERVED_WORDS.has(upper)) {
          tokens.push({ type: TokenType.KEYWORD, value: upper, pos: start });
        } else {
          tokens.push({ type: TokenType.IDENTIFIER, value: word, pos: start });
        }
        continue;
      }

      // Multi-char symbols (<=, >=, !=, <>, ||)
      const two = this.input.substring(this.pos, this.pos + 2);
      if (two === '<=' || two === '>=' || two === '!=' || two === '<>' || two === '||') {
        tokens.push({ type: TokenType.SYMBOL, value: two === '<>' ? '!=' : two, pos: this.pos });
        this.pos += 2;
        continue;
      }

      // Single-char symbols
      tokens.push({ type: TokenType.SYMBOL, value: ch, pos: this.pos++ });
    }

    tokens.push({ type: TokenType.EOF, value: '', pos: this.pos });
    return tokens;
  }
}


/** Canonical text of an expression: function names upper-cased, no whitespace */
export function exprKey(expr: Expr): string {
  switch (expr.kind) {
    case 'column':
      return expr.name;
    case 'star':
      return expr.table ? `${expr.table}.*` : '*';
    case 'literal':
      return expr.value === '?' ? '?' : JSON.stringify(expr.value);
    case 'call':
      return `${expr.name}(${expr.distinct ? 'DISTINCT ' : ''}${expr.args.map(exprKey).join(',')})`;
    case 'param':
      return `?${expr.index}`;
    case 'unary':
      return `(${expr.op === 'NOT' ? 'NOT ' : '-'}${exprKey(expr.operand)})`;
    case 'binary':
      return `(${exprKey(expr.left)} ${expr.op} ${exprKey(expr.right)})`;
    case 'isnull':
      return `(${exprKey(expr.operand)} IS ${expr.negated ? 'NOT ' : ''}NULL)`;
    case 'between':
      return `(${exprKey(expr.operand)} ${expr.negated ? 'NOT ' : ''}BETWEEN ${exprKey(expr.low)} AND ${exprKey(expr.high)})`;
    case 'in':
      return `(${exprKey(expr.operand)} ${expr.negated ? 'NOT ' : ''}IN (${expr.list ? expr.list.map(exprKey).join(',') : JSON.stringify(expr.query)}))`;
    case 'exists':
      return `(${expr.negated ? 'NOT ' : ''}EXISTS ${JSON.stringify(expr.query)})`;
    case 'subquery':
      return `(${JSON.stringify(expr.query)})`;
    case 'case':
      return `CASE ${expr.operand ? exprKey(expr.operand) + ' ' : ''}${expr.branches.map(b => `WHEN ${exprKey(b.when)} THEN ${exprKey(b.then)}`).join(' ')}${expr.otherwise ? ' ELSE ' + exprKey(expr.otherwise) : ''} END`;
  }
}

/** The expressions directly inside an expression (not those of a subquery, which is its own query) */
export function exprChildren(expr: Expr): Expr[] {
  switch (expr.kind) {
    case 'call':
      return expr.args;
    case 'unary':
    case 'isnull':
      return [expr.operand];
    case 'binary':
      return [expr.left, expr.right];
    case 'between':
      return [expr.operand, expr.low, expr.high];
    case 'in':
      return [expr.operand, ...(expr.list ?? [])];
    case 'case':
      return [...(expr.operand ? [expr.operand] : []), ...expr.branches.flatMap(b => [b.when, b.then]), ...(expr.otherwise ? [expr.otherwise] : [])];
    default:
      return [];
  }
}

export function containsAggregate(expr: Expr): boolean {
  if (expr.kind === 'call') return AGGREGATE_FUNCTIONS.has(expr.name) || expr.args.some(containsAggregate);
  return exprChildren(expr).some(containsAggregate);
}

const COMPARISON_OPS = new Set(['=', '!=', '<', '<=', '>', '>=']);

/** Names that would reach an object's prototype if used as a key of a row */
const FORBIDDEN_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Keywords that can never be read as a column name inside an expression */
const STRUCTURAL_KEYWORDS: ReadonlySet<string> = new Set([
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'ORDER', 'BY',
  'LIMIT', 'OFFSET', 'ON', 'AND', 'OR', 'LIKE', 'IN', 'NOT', 'ASC', 'DESC',
]);

/** Words that follow a table in FROM and so are not its alias */
const SOURCE_STOP_WORDS: ReadonlySet<string> = new Set([
  'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'OUTER', 'NATURAL', 'USING', 'GROUP', 'HAVING',
  'UNION', 'EXCEPT', 'INTERSECT', 'RETURNING',
]);

/** Deeper nesting than this (parentheses, subqueries, CASE) is refused instead of risking the call stack */
const MAX_NESTING = 120;
/** Longest chain of one kind (a + b + c ..., SELECT ... UNION SELECT ...): they nest as deep as they are long */
const MAX_CHAIN = 1000;
/** Tables in one FROM */
const MAX_JOINS = 64;

/**
 * Split a script into its statements at the `;` that end them. The lexer finds them, so a `;`
 * inside a string ('a;b'), a quoted name ("a;b") or a comment (-- a;b, /* a;b *\/) does not
 * split anything. Statements that are empty or hold only comments are left out.
 */
export function splitStatements(sql: string): string[] {
  const text = sql.trim();
  const out: string[] = [];
  let start = 0;
  let tokens = 0;
  for (const token of new SQLLexer(text).tokenize()) {
    const end = token.type === TokenType.EOF;
    if (end || (token.type === TokenType.SYMBOL && token.value === ';')) {
      if (tokens > 0) out.push(text.slice(start, end ? text.length : token.pos).trim());
      start = token.pos + 1;
      tokens = 0;
    } else {
      tokens++;
    }
  }
  return out;
}

export class SQLParser {
  private tokens: Token[] = [];
  private current = 0;
  private sql = '';
  private depth = 0;

  parse(sql: string): ASTStatement {
    const lexer = new SQLLexer(sql);
    this.sql = sql.trim();
    this.tokens = lexer.tokenize();
    this.current = 0;
    this.depth = 0;

    const token = this.peek();
    // Transaction control. Not reserved words, so tables and columns may still use these names.
    if (token.type === TokenType.IDENTIFIER) {
      const word = token.value.toUpperCase();
      const control = word === 'BEGIN' || word === 'START' ? 'BEGIN' : word === 'COMMIT' || word === 'END' ? 'COMMIT' : word === 'ROLLBACK' ? 'ROLLBACK' : null;
      if (control) {
        const rest = this.tokens.slice(1, -1).map(t => t.value.toUpperCase());
        const allowed = word === 'START' ? [['TRANSACTION']] : [[], ['TRANSACTION'], ['WORK']];
        if (allowed.some(a => a.length === rest.length && a.every((w, i) => w === rest[i]))) {
          return { type: control };
        }
      }
      if (word === 'WITH') return this.parseSelectStatement();
      if (word === 'EXPLAIN') return this.parseExplain();
      if (word === 'ALTER') return this.parseAlter();
    }
    if (token.type === TokenType.KEYWORD) {
      switch (token.value) {
        case 'CREATE':
          return this.parseCreate();
        case 'INSERT':
          return this.parseInsert();
        case 'SELECT':
          return this.parseSelectStatement();
        case 'UPDATE':
          return this.parseUpdate();
        case 'DELETE':
          return this.parseDelete();
        case 'DROP':
          return this.parseDrop();
      }
    }

    throw new Error(`Unexpected SQL start token: ${token.value}`);
  }

  // ---------- Statements ----------

  private parseCreate(): CreateTableStatement | CreateIndexStatement | CreateViewStatement {
    this.consumeKeyword('CREATE');
    const next = this.peek();

    if (next.value === 'TABLE') {
      this.consumeKeyword('TABLE');
      let ifNotExists = false;
      if (this.matchKeyword('IF')) {
        this.consumeKeyword('NOT');
        this.consumeKeyword('EXISTS');
        ifNotExists = true;
      }

      const tableName = this.consumeName();
      this.consumeSymbol('(');

      const columns: ColumnDef[] = [];
      while (!this.checkSymbol(')')) {
        const colName = this.consumeName();
        const colType = this.consumeIdentifier().toUpperCase();
        const col: ColumnDef = { name: colName, type: colType };

        while (!this.checkSymbol(',') && !this.checkSymbol(')')) {
          if (this.matchKeyword('PRIMARY')) {
            this.consumeKeyword('KEY');
            col.isPrimaryKey = true;
          } else if (this.matchKeyword('AUTOINCREMENT')) {
            col.isAutoIncrement = true;
          } else if (this.matchKeyword('UNIQUE')) {
            col.isUnique = true;
          } else if (this.matchKeyword('NOT')) {
            this.consumeKeyword('NULL');
            col.isNotNull = true;
          } else {
            // Anything else in a column definition (DEFAULT, REFERENCES, ...) is skipped
            this.advance();
          }
        }

        columns.push(col);
        if (this.checkSymbol(',')) {
          this.consumeSymbol(',');
        }
      }

      this.consumeSymbol(')');
      this.matchSymbol(';');
      return { type: 'CREATE_TABLE', tableName, ifNotExists, columns };
    } else if (next.value === 'INDEX' || next.value === 'UNIQUE') {
      let isUnique = false;
      if (this.matchKeyword('UNIQUE')) {
        isUnique = true;
      }
      this.consumeKeyword('INDEX');
      let ifNotExists = false;
      if (this.matchKeyword('IF')) {
        this.consumeKeyword('NOT');
        this.consumeKeyword('EXISTS');
        ifNotExists = true;
      }
      const indexName = this.consumeIdentifier();
      this.consumeKeyword('ON');
      const tableName = this.consumeName();
      this.consumeSymbol('(');
      const column = this.consumeName();
      this.consumeSymbol(')');
      this.matchSymbol(';');
      return { type: 'CREATE_INDEX', indexName, tableName, column, isUnique, ifNotExists };
    } else if (this.isWord('VIEW')) {
      this.advance();
      let ifNotExists = false;
      if (this.matchKeyword('IF')) {
        this.consumeKeyword('NOT');
        this.consumeKeyword('EXISTS');
        ifNotExists = true;
      }
      const viewName = this.newName('view name');
      let columns: string[] | undefined;
      if (this.matchSymbol('(')) {
        columns = this.nameList('column name');
        this.consumeSymbol(')');
      }
      this.expectWord('AS');
      const start = this.peek().pos;
      const firstToken = this.current;
      const query = this.parseQuery();
      const sql = this.sql.slice(start, this.peek().pos).trim();
      if (this.tokens.slice(firstToken, this.current).some(t => t.type === TokenType.PARAMETER)) {
        throw new Error(`A view cannot contain parameters (?): the view "${viewName}" is stored as text and run later`);
      }
      this.end('CREATE VIEW');
      return { type: 'CREATE_VIEW', viewName, ifNotExists, columns, query, sql };
    }

    throw new Error(`Unsupported CREATE statement: ${next.value}`);
  }

  private parseInsert(): InsertStatement {
    this.consumeKeyword('INSERT');
    this.consumeKeyword('INTO');
    const tableName = this.consumeName();

    let columns: string[] | undefined;
    if (this.matchSymbol('(')) {
      columns = [];
      if (!this.checkSymbol(')')) {
        do {
          columns.push(this.consumeName());
        } while (this.matchSymbol(','));
      }
      this.consumeSymbol(')');
    }

    this.consumeKeyword('VALUES');
    // One or more rows: VALUES (...), (...)
    const rows: Expr[][] = [];
    do {
      this.consumeSymbol('(');
      const row: Expr[] = [];
      if (!this.checkSymbol(')')) {
        do {
          row.push(this.parseExpr());
        } while (this.matchSymbol(','));
      }
      this.consumeSymbol(')');
      if (columns && row.length !== columns.length) {
        throw new Error(`INSERT has ${columns.length} columns but ${row.length} values`);
      }
      rows.push(row);
    } while (this.matchSymbol(','));

    let onConflict: OnConflictClause | undefined;
    if (this.checkKeyword('ON') && this.isWord('CONFLICT', 1)) {
      this.advance();
      this.advance();
      onConflict = { action: 'NOTHING' };
      if (this.matchSymbol('(')) {
        onConflict.target = this.consumeName();
        if (this.checkSymbol(',')) throw new Error('ON CONFLICT takes one column (the primary key or a unique column)');
        this.consumeSymbol(')');
      }
      this.expectWord('DO');
      if (this.matchWord('NOTHING')) {
        onConflict.action = 'NOTHING';
      } else if (this.matchKeyword('UPDATE')) {
        onConflict.action = 'UPDATE';
        this.consumeKeyword('SET');
        onConflict.set = this.parseAssignments();
        if (this.matchKeyword('WHERE')) onConflict.where = this.parseExpr();
      } else {
        throw new Error(`Expected NOTHING or UPDATE after ON CONFLICT ... DO, got ${this.describe(this.peek())}`);
      }
    }
    const returning = this.parseReturning();
    this.end('INSERT');

    // Rows of plain literals keep the simple form
    const plain = !onConflict && !returning ? rows.map(row => row.map(v => this.lowerLiteral(v))) : null;
    if (plain && plain.every(row => row.every(v => v !== undefined))) {
      return { type: 'INSERT', tableName, columns, values: plain.map(row => row.map(v => v!.value)) };
    }
    const stmt: InsertStatement = { type: 'INSERT', tableName, columns, values: [], rows };
    if (onConflict) stmt.onConflict = onConflict;
    if (returning) stmt.returning = returning;
    return stmt;
  }

  private parseSelectStatement(): SelectStatement | SelectQuery {
    const query = this.parseQuery();
    this.end('SELECT');
    return this.lowerSelect(query) ?? query;
  }

  private parseExplain(): ExplainStatement {
    this.advance();
    if (this.isWord('QUERY') && this.isWord('PLAN', 1)) {
      this.advance();
      this.advance();
    }
    if (!this.startsQuery()) throw new Error(`EXPLAIN works on SELECT statements, got ${this.describe(this.peek())}`);
    return { type: 'EXPLAIN', statement: this.parseSelectStatement() };
  }

  private parseUpdate(): UpdateStatement {
    this.consumeKeyword('UPDATE');
    const tableName = this.consumeName();
    this.consumeKeyword('SET');
    const assignments = this.parseAssignments();
    const whereExpr = this.matchKeyword('WHERE') ? this.parseExpr() : undefined;
    const returning = this.parseReturning();
    this.end('UPDATE');

    // Literal values and simple conditions keep the simple form
    const literals = assignments.map(a => this.lowerLiteral(a.expr));
    const where = whereExpr ? this.lowerWhere(whereExpr) : undefined;
    if (!returning && literals.every(v => v !== undefined) && (!whereExpr || where)) {
      const set: Record<string, any> = {};
      assignments.forEach((a, i) => (set[a.column] = literals[i]!.value));
      const stmt: UpdateStatement = { type: 'UPDATE', tableName, set };
      if (where) stmt.where = where;
      return stmt;
    }
    const stmt: UpdateStatement = { type: 'UPDATE', tableName, set: {}, assignments };
    if (whereExpr) stmt.whereExpr = whereExpr;
    if (returning) stmt.returning = returning;
    return stmt;
  }

  private parseDelete(): DeleteStatement {
    this.consumeKeyword('DELETE');
    this.consumeKeyword('FROM');
    const tableName = this.consumeName();
    const whereExpr = this.matchKeyword('WHERE') ? this.parseExpr() : undefined;
    const returning = this.parseReturning();
    this.end('DELETE');

    const stmt: DeleteStatement = { type: 'DELETE', tableName };
    const where = whereExpr ? this.lowerWhere(whereExpr) : undefined;
    if (!returning && (!whereExpr || where)) {
      if (where) stmt.where = where;
      return stmt;
    }
    // Marked as the general form even without a condition
    stmt.whereExpr = whereExpr ?? { kind: 'literal', value: true };
    if (returning) stmt.returning = returning;
    return stmt;
  }

  private parseDrop(): DropTableStatement | DropViewStatement {
    this.consumeKeyword('DROP');
    const view = this.matchWord('VIEW');
    if (!view) this.consumeKeyword('TABLE');
    let ifExists = false;
    if (this.matchKeyword('IF')) {
      this.consumeKeyword('EXISTS');
      ifExists = true;
    }
    const name = this.consumeName();
    this.end(view ? 'DROP VIEW' : 'DROP TABLE');
    return view ? { type: 'DROP_VIEW', viewName: name, ifExists } : { type: 'DROP_TABLE', tableName: name, ifExists };
  }

  private parseAlter(): AlterTableStatement {
    this.advance();
    this.consumeKeyword('TABLE');
    const tableName = this.consumeName();
    let action: AlterTableStatement['action'];
    if (this.matchWord('ADD')) {
      this.matchWord('COLUMN');
      const name = this.newName('column name');
      const type = this.consumeIdentifier().toUpperCase();
      const column: ColumnDef = { name, type };
      while (!this.checkSymbol(';') && this.peek().type !== TokenType.EOF) {
        if (this.matchKeyword('UNIQUE')) {
          column.isUnique = true;
        } else if (this.matchKeyword('NOT')) {
          this.consumeKeyword('NULL');
          column.isNotNull = true;
        } else if (this.matchKeyword('NULL')) {
          // "NULL" (values may be missing) is how every column starts
        } else if (this.checkKeyword('PRIMARY') || this.checkKeyword('AUTOINCREMENT')) {
          throw new Error(`ALTER TABLE cannot add a ${this.peek().value === 'PRIMARY' ? 'PRIMARY KEY' : 'AUTOINCREMENT'} column: the key of a table is fixed when it is created`);
        } else if (this.isWord('DEFAULT')) {
          throw new Error('ALTER TABLE ... ADD COLUMN does not take DEFAULT (columns have no default values): add the column, then fill it with UPDATE');
        } else {
          throw new Error(`Unexpected "${this.peek().value}" in ALTER TABLE ... ADD COLUMN`);
        }
      }
      action = { kind: 'ADD_COLUMN', column };
    } else if (this.matchWord('RENAME')) {
      if (this.matchWord('TO')) {
        action = { kind: 'RENAME_TABLE', newName: this.newName('table name') };
      } else {
        this.matchWord('COLUMN');
        const from = this.consumeName();
        this.expectWord('TO');
        action = { kind: 'RENAME_COLUMN', from, to: this.newName('column name') };
      }
    } else {
      throw new Error(`ALTER TABLE supports ADD COLUMN, RENAME TO and RENAME COLUMN, got ${this.describe(this.peek())}`);
    }
    this.end('ALTER TABLE');
    return { type: 'ALTER_TABLE', tableName, action };
  }

  private parseAssignments(): Assignment[] {
    const out: Assignment[] = [];
    do {
      const column = this.consumeName();
      this.consumeSymbol('=');
      out.push({ column, expr: this.parseExpr() });
    } while (this.matchSymbol(','));
    return out;
  }

  private parseReturning(): QueryItem[] | undefined {
    if (!this.matchWord('RETURNING')) return undefined;
    return this.parseItems();
  }

  /** Optional `;`, then nothing: leftovers are a mistake (or an injection), never silently ignored */
  private end(what: string): void {
    this.matchSymbol(';');
    if (this.peek().type !== TokenType.EOF) throw new Error(`Unexpected "${this.peek().value}" after ${what}`);
  }

  // ---------- SELECT ----------

  /** Whether a query starts here: SELECT, or WITH followed by a name */
  private startsQuery(): boolean {
    if (this.checkKeyword('SELECT')) return true;
    return this.isWord('WITH') && this.peekAt(1).type === TokenType.IDENTIFIER;
  }

  private parseQuery(): SelectQuery {
    this.enter();
    const query: SelectQuery = { type: 'QUERY', body: null as unknown as QueryBody };
    if (this.matchWord('WITH')) {
      const recursive = this.matchWord('RECURSIVE');
      const tables: CommonTable[] = [];
      do {
        const name = this.newName('table name in WITH');
        if (tables.some(t => t.name.toLowerCase() === name.toLowerCase())) throw new Error(`WITH names "${name}" twice`);
        const table: CommonTable = { name, query: null as unknown as SelectQuery };
        if (this.matchSymbol('(')) {
          table.columns = this.nameList('column name');
          this.consumeSymbol(')');
        }
        this.expectWord('AS');
        this.consumeSymbol('(');
        table.query = this.parseQuery();
        this.consumeSymbol(')');
        tables.push(table);
      } while (this.matchSymbol(','));
      query.with = { recursive, tables };
    }

    let body: QueryBody = this.parseCore();
    for (let n = 1; this.isWord('UNION') || this.isWord('EXCEPT') || this.isWord('INTERSECT'); n++) {
      if (n >= MAX_CHAIN) throw new Error(`Too many SELECTs joined by UNION (more than ${MAX_CHAIN})`);
      const word = this.advance().value.toUpperCase();
      if (word !== 'UNION') throw new Error(`${word} is not supported (UNION and UNION ALL are)`);
      const all = this.matchWord('ALL');
      body = { kind: 'compound', all, left: body, right: this.parseCore() };
    }
    query.body = body;

    if (this.matchKeyword('ORDER')) {
      this.consumeKeyword('BY');
      query.orderBy = [];
      do {
        const expr = this.parseExpr();
        const direction: 'ASC' | 'DESC' = this.matchKeyword('DESC') ? 'DESC' : (this.matchKeyword('ASC'), 'ASC');
        query.orderBy.push({ expr, direction });
      } while (this.matchSymbol(','));
    }
    if (this.matchKeyword('LIMIT')) {
      query.limit = this.parseAdditive();
      if (this.matchKeyword('OFFSET')) query.offset = this.parseAdditive();
    }
    this.leave();
    return query;
  }

  private parseCore(): SelectCore {
    this.consumeKeyword('SELECT');
    const core: SelectCore = { kind: 'select', distinct: false, items: [], joins: [] };
    // DISTINCT, unless it is a column of that name (SELECT distinct FROM t)
    if (this.isWord('DISTINCT')) {
      const after = this.peekAt(1);
      const isColumn = after.type === TokenType.EOF || (after.type === TokenType.KEYWORD && after.value === 'FROM') || (after.type === TokenType.SYMBOL && after.value === ',');
      if (!isColumn) {
        this.advance();
        core.distinct = true;
      }
    }
    core.items = this.parseItems();

    if (this.matchKeyword('FROM')) {
      core.from = this.parseSource();
      while (true) {
        if (core.joins.length >= MAX_JOINS) throw new Error(`Too many tables in FROM (more than ${MAX_JOINS + 1})`);
        if (this.matchSymbol(',')) {
          core.joins.push({ type: 'CROSS', source: this.parseSource() });
          continue;
        }
        let type: JoinClause['type'];
        if (this.isWord('JOIN')) {
          this.advance();
          type = 'INNER';
        } else if (this.isWord('INNER') && this.isWord('JOIN', 1)) {
          this.current += 2;
          type = 'INNER';
        } else if (this.isWord('CROSS') && this.isWord('JOIN', 1)) {
          this.current += 2;
          type = 'CROSS';
        } else if (this.isWord('LEFT') && this.isWord('JOIN', 1)) {
          this.current += 2;
          type = 'LEFT';
        } else if (this.isWord('LEFT') && this.isWord('OUTER', 1) && this.isWord('JOIN', 2)) {
          this.current += 3;
          type = 'LEFT';
        } else if ((this.isWord('RIGHT') || this.isWord('FULL') || this.isWord('NATURAL')) && (this.isWord('JOIN', 1) || this.isWord('OUTER', 1))) {
          throw new Error(`${this.peek().value.toUpperCase()} JOIN is not supported (INNER JOIN and LEFT JOIN are)`);
        } else {
          break;
        }
        const join: JoinClause = { type, source: this.parseSource() };
        if (this.matchKeyword('ON')) {
          if (type === 'CROSS') throw new Error('CROSS JOIN takes no ON condition');
          join.on = this.parseExpr();
        } else if (this.isWord('USING')) {
          throw new Error('JOIN ... USING is not supported: write the condition with ON');
        } else if (type === 'LEFT') {
          throw new Error('LEFT JOIN needs an ON condition');
        }
        core.joins.push(join);
      }
    }

    if (this.matchKeyword('WHERE')) core.where = this.parseExpr();
    if (this.isWord('GROUP') && this.peekAt(1).type === TokenType.KEYWORD && this.peekAt(1).value === 'BY') {
      this.current += 2;
      core.groupBy = [];
      do {
        core.groupBy.push(this.parseExpr());
      } while (this.matchSymbol(','));
    }
    if (this.isWord('HAVING')) {
      this.advance();
      core.having = this.parseExpr();
    }
    return core;
  }

  private parseItems(): QueryItem[] {
    const items: QueryItem[] = [];
    do {
      const first = this.peek();
      const start = first.pos;
      let expr: Expr;
      if (this.matchSymbol('*')) {
        expr = { kind: 'star' };
      } else if (first.type === TokenType.IDENTIFIER && first.value.endsWith('.') && this.peekAt(1).type === TokenType.SYMBOL && this.peekAt(1).value === '*') {
        this.current += 2;
        expr = { kind: 'star', table: this.checkName(first.value.slice(0, -1)) };
      } else {
        expr = this.parseExpr();
      }
      const item: QueryItem = { expr, text: this.sql.slice(start, this.peek().pos).trim() };
      if (this.matchWord('AS')) {
        item.alias = this.newName('alias');
      } else if (this.peek().type === TokenType.IDENTIFIER && !this.endsItems()) {
        item.alias = this.newName('alias');
      }
      if (item.alias !== undefined && expr.kind === 'star') throw new Error('* cannot have an alias');
      items.push(item);
    } while (this.matchSymbol(','));
    return items;
  }

  /** The word here continues the statement rather than naming the item before it */
  private endsItems(): boolean {
    if (!(this.isWord('UNION') || this.isWord('EXCEPT') || this.isWord('INTERSECT'))) return false;
    const after = this.peekAt(1);
    return (after.type === TokenType.KEYWORD && after.value === 'SELECT') || (after.type === TokenType.IDENTIFIER && after.value.toUpperCase() === 'ALL');
  }

  private parseSource(): FromSource {
    if (this.matchSymbol('(')) {
      if (!this.startsQuery()) throw new Error(`Expected a SELECT inside the parentheses after FROM, got ${this.describe(this.peek())}`);
      const query = this.parseQuery();
      this.consumeSymbol(')');
      this.matchWord('AS');
      if (this.peek().type !== TokenType.IDENTIFIER) throw new Error('A subquery in FROM needs a name: FROM (SELECT ...) AS name');
      return { kind: 'subquery', query, alias: this.newName('alias') };
    }
    const source: FromSource = { kind: 'table', name: this.consumeName() };
    if (this.matchWord('AS')) {
      source.alias = this.newName('alias');
    } else if (this.peek().type === TokenType.IDENTIFIER && !SOURCE_STOP_WORDS.has(this.peek().value.toUpperCase())) {
      source.alias = this.newName('alias');
    }
    return source;
  }

  // ---------- Expressions ----------

  /** Any expression: OR, AND, NOT, comparisons, arithmetic, functions, CASE, subqueries */
  private parseExpr(): Expr {
    this.enter();
    const parts = [this.parseAnd()];
    while (this.matchKeyword('OR')) parts.push(this.parseAnd());
    this.leave();
    return this.balanced('OR', parts);
  }

  private parseAnd(): Expr {
    const parts = [this.parseNot()];
    while (this.matchKeyword('AND')) parts.push(this.parseNot());
    return this.balanced('AND', parts);
  }

  /**
   * a AND b AND c ... as a tree that is only as deep as it must be. (The order in which AND and
   * OR are grouped does not change their result, and a condition with thousands of terms must
   * not nest thousands deep.)
   */
  private balanced(op: 'AND' | 'OR', parts: Expr[]): Expr {
    if (parts.length === 1) return parts[0];
    if (parts.length === 2) return { kind: 'binary', op, left: parts[0], right: parts[1] };
    const half = parts.length >> 1;
    return { kind: 'binary', op, left: this.balanced(op, parts.slice(0, half)), right: this.balanced(op, parts.slice(half)) };
  }

  private chain(length: number): void {
    if (length > MAX_CHAIN) throw new Error(`The expression is too long: more than ${MAX_CHAIN} operations in a row`);
  }

  private parseNot(): Expr {
    if (this.matchKeyword('NOT')) {
      this.enter();
      const operand = this.parseNot();
      this.leave();
      return { kind: 'unary', op: 'NOT', operand };
    }
    return this.parsePredicate();
  }

  /** Comparisons, [NOT] LIKE, [NOT] IN, [NOT] BETWEEN, IS [NOT] NULL */
  private parsePredicate(): Expr {
    let left = this.parseAdditive();
    for (let n = 1; ; n++) {
      this.chain(n);
      const t = this.peek();
      if (t.type === TokenType.SYMBOL && COMPARISON_OPS.has(t.value)) {
        this.advance();
        left = { kind: 'binary', op: t.value as ExprOperator, left, right: this.parseAdditive() };
        continue;
      }
      let negated = false;
      if (this.checkKeyword('NOT')) {
        const after = this.peekAt(1);
        const follows = (after.type === TokenType.KEYWORD && (after.value === 'LIKE' || after.value === 'IN')) || (after.type === TokenType.IDENTIFIER && after.value.toUpperCase() === 'BETWEEN');
        if (!follows) break;
        this.advance();
        negated = true;
      }
      if (this.matchKeyword('LIKE')) {
        const like: Expr = { kind: 'binary', op: 'LIKE', left, right: this.parseAdditive() };
        left = negated ? { kind: 'unary', op: 'NOT', operand: like } : like;
        continue;
      }
      if (this.matchKeyword('IN')) {
        this.consumeSymbol('(');
        if (this.startsQuery()) {
          left = { kind: 'in', operand: left, query: this.parseQuery(), negated };
        } else {
          const list: Expr[] = [];
          if (!this.checkSymbol(')')) {
            do {
              list.push(this.parseExpr());
            } while (this.matchSymbol(','));
          }
          left = { kind: 'in', operand: left, list, negated };
        }
        this.consumeSymbol(')');
        continue;
      }
      if (this.isWord('BETWEEN') && (negated || this.startsValue(this.peekAt(1)))) {
        this.advance();
        const low = this.parseAdditive();
        this.consumeKeyword('AND');
        left = { kind: 'between', operand: left, low, high: this.parseAdditive(), negated };
        continue;
      }
      if (this.isWord('IS')) {
        const a = this.peekAt(1);
        const b = this.peekAt(2);
        const isNull = a.type === TokenType.KEYWORD && a.value === 'NULL';
        const isNotNull = a.type === TokenType.KEYWORD && a.value === 'NOT' && b.type === TokenType.KEYWORD && b.value === 'NULL';
        if (isNull || isNotNull) {
          this.current += isNull ? 2 : 3;
          left = { kind: 'isnull', operand: left, negated: isNotNull };
          continue;
        }
      }
      break;
    }
    return left;
  }

  /** Whether a token can begin a value (used to tell the operator BETWEEN from an alias of that name) */
  private startsValue(t: Token): boolean {
    if (t.type === TokenType.NUMBER || t.type === TokenType.STRING || t.type === TokenType.PARAMETER || t.type === TokenType.IDENTIFIER) return true;
    if (t.type === TokenType.SYMBOL) return t.value === '(' || t.value === '-';
    return t.type === TokenType.KEYWORD && (t.value === 'NULL' || !STRUCTURAL_KEYWORDS.has(t.value));
  }

  private parseAdditive(): Expr {
    let left = this.parseMultiplicative();
    for (let n = 1; ; n++) {
      this.chain(n);
      const t = this.peek();
      // The lexer reads "-5" as one number; after a value it is a subtraction
      if (t.type === TokenType.NUMBER && t.value.startsWith('-')) {
        this.tokens.splice(this.current, 1, { type: TokenType.SYMBOL, value: '-', pos: t.pos }, { type: TokenType.NUMBER, value: t.value.slice(1), pos: t.pos + 1 });
        continue;
      }
      if (t.type !== TokenType.SYMBOL || (t.value !== '+' && t.value !== '-' && t.value !== '||')) break;
      this.advance();
      left = { kind: 'binary', op: t.value as ExprOperator, left, right: this.parseMultiplicative() };
    }
    return left;
  }

  private parseMultiplicative(): Expr {
    let left = this.parseUnary();
    for (let n = 1; ; n++) {
      this.chain(n);
      const t = this.peek();
      if (t.type !== TokenType.SYMBOL || (t.value !== '*' && t.value !== '/' && t.value !== '%')) break;
      this.advance();
      left = { kind: 'binary', op: t.value as ExprOperator, left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): Expr {
    const t = this.peek();
    if (t.type === TokenType.SYMBOL && (t.value === '-' || t.value === '+')) {
      this.advance();
      this.enter();
      const operand = this.parseUnary();
      this.leave();
      if (t.value === '+') return operand;
      if (operand.kind === 'literal' && typeof operand.value === 'number') return { kind: 'literal', value: -operand.value };
      return { kind: 'unary', op: '-', operand };
    }
    return this.parsePrimary();
  }

  /** Literal, parameter, column, function call, CASE, EXISTS, parenthesised expression or subquery */
  private parsePrimary(): Expr {
    const t = this.peek();
    switch (t.type) {
      case TokenType.PARAMETER:
        this.advance();
        return { kind: 'param', index: t.index ?? 0 };
      case TokenType.NUMBER:
      case TokenType.STRING:
        return { kind: 'literal', value: this.parseLiteral() };
      case TokenType.SYMBOL: {
        if (t.value !== '(') throw new Error(`Expected a value, got "${t.value}"`);
        this.advance();
        this.enter();
        let inner: Expr;
        if (this.startsQuery()) inner = { kind: 'subquery', query: this.parseQuery() };
        else inner = this.parseExpr();
        this.leave();
        this.consumeSymbol(')');
        return inner;
      }
      case TokenType.EOF:
        throw new Error('Expected a value, got end of query');
      case TokenType.KEYWORD:
        if (t.value === 'NULL') {
          this.advance();
          return { kind: 'literal', value: null };
        }
        if (t.value === 'EXISTS') {
          this.advance();
          this.consumeSymbol('(');
          if (!this.startsQuery()) throw new Error(`EXISTS needs a SELECT, got ${this.describe(this.peek())}`);
          this.enter();
          const query = this.parseQuery();
          this.leave();
          this.consumeSymbol(')');
          return { kind: 'exists', query, negated: false };
        }
        if (STRUCTURAL_KEYWORDS.has(t.value)) throw new Error(`Expected a value, got ${t.value}`);
        break;
    }

    if (t.type === TokenType.IDENTIFIER) {
      if (t.value === 'true' || t.value === 'false' || t.value === 'TRUE' || t.value === 'FALSE') {
        this.advance();
        return { kind: 'literal', value: t.value.toLowerCase() === 'true' };
      }
      // CASE ... WHEN, unless it is a column of that name (no WHEN follows anywhere)
      if (t.value.toUpperCase() === 'CASE' && this.wordAhead('WHEN')) return this.parseCase();
    }

    const name = this.consumeIdentifier();
    if (!this.matchSymbol('(')) return { kind: 'column', name: this.checkName(name) };
    const call: Expr & { kind: 'call' } = { kind: 'call', name: name.toUpperCase(), args: [] };
    if (this.matchWord('DISTINCT')) call.distinct = true;
    this.enter();
    if (!this.checkSymbol(')')) {
      do {
        if (this.checkSymbol('*') && this.peekAt(1).type === TokenType.SYMBOL && this.peekAt(1).value === ')') {
          this.advance();
          call.args.push({ kind: 'star' });
        } else {
          call.args.push(this.parseExpr());
        }
      } while (this.matchSymbol(','));
    }
    this.leave();
    this.consumeSymbol(')');
    if (call.args.some(a => a.kind === 'star') && !(call.name === 'COUNT' && call.args.length === 1)) {
      throw new Error(`* is only allowed in COUNT(*)`);
    }
    return call;
  }

  private parseCase(): Expr {
    this.advance();
    this.enter();
    const expr: Expr & { kind: 'case' } = { kind: 'case', branches: [] };
    if (!this.isWord('WHEN')) expr.operand = this.parseExpr();
    while (this.matchWord('WHEN')) {
      const when = this.parseExpr();
      this.expectWord('THEN');
      expr.branches.push({ when, then: this.parseExpr() });
    }
    if (expr.branches.length === 0) throw new Error(`CASE needs at least one WHEN ... THEN, got ${this.describe(this.peek())}`);
    if (this.matchWord('ELSE')) expr.otherwise = this.parseExpr();
    this.expectWord('END');
    this.leave();
    return expr;
  }

  // ---------- The simple forms ----------

  /** A literal or parameter as the simple statements hold it ('?' = next parameter); undefined for anything else */
  private lowerLiteral(expr: Expr): { value: any } | undefined {
    if (expr.kind === 'param') return { value: '?' };
    // A text literal '?' would be taken for a parameter in the simple form
    if (expr.kind === 'literal' && expr.value !== '?') return { value: expr.value };
    return undefined;
  }

  /** An expression of the simple statements (column, literal, parameter, function call), or null */
  private lowerExpr(expr: Expr): Expr | null {
    switch (expr.kind) {
      case 'column':
        return expr.name.includes('.') ? null : expr;
      case 'literal':
        return expr.value === '?' ? null : expr;
      case 'param':
        return { kind: 'literal', value: '?' };
      case 'star':
        return expr.table ? null : expr;
      case 'call': {
        const args: Expr[] = [];
        for (const arg of expr.args) {
          const lowered = this.lowerExpr(arg);
          if (!lowered) return null;
          args.push(lowered);
        }
        const call: Expr = { kind: 'call', name: expr.name, args };
        if (expr.distinct) call.distinct = true;
        return call;
      }
      default:
        return null;
    }
  }

  /** Comparisons joined by AND, as a list of clauses; null when the condition is anything more */
  private lowerWhere(expr: Expr): WhereClause[] | null {
    const clauses: WhereClause[] = [];
    const visit = (e: Expr): boolean => {
      if (e.kind === 'binary' && e.op === 'AND') return visit(e.left) && visit(e.right);
      let leftExpr: Expr;
      if (e.kind === 'isnull') leftExpr = e.operand;
      else if (e.kind === 'binary' && (COMPARISON_OPS.has(e.op) || e.op === 'LIKE')) leftExpr = e.left;
      else return false;

      let left: Pick<WhereClause, 'column' | 'isJsonExtract' | 'jsonPath' | 'expr'>;
      if (leftExpr.kind === 'column') {
        if (leftExpr.name.includes('.')) return false;
        left = { column: leftExpr.name, isJsonExtract: false, jsonPath: undefined };
      } else if (leftExpr.kind === 'call') {
        const [doc, path] = leftExpr.args;
        if (leftExpr.name === 'JSON_EXTRACT' && leftExpr.args.length === 2 && doc.kind === 'column' && path.kind === 'literal' && typeof path.value === 'string') {
          // json_extract(col, '$.path') reads the stored value directly
          left = { column: doc.name, isJsonExtract: true, jsonPath: path.value };
        } else {
          const lowered = this.lowerExpr(leftExpr);
          if (!lowered) return false;
          left = { column: exprKey(lowered), isJsonExtract: false, jsonPath: undefined, expr: lowered };
        }
      } else {
        return false;
      }

      const clause: WhereClause = { ...left, operator: '=', value: null };
      if (e.kind === 'isnull') {
        clause.operator = e.negated ? '!=' : '=';
      } else {
        clause.operator = e.op as BinaryOp;
        const literal = this.lowerLiteral(e.right);
        if (literal) {
          clause.value = literal.value;
        } else {
          const right = this.lowerExpr(e.right);
          if (!right || right.kind === 'star') return false;
          clause.valueExpr = right;
        }
      }
      clauses.push(clause);
      return true;
    };
    return visit(expr) ? clauses : null;
  }

  /**
   * The simple form of a SELECT when it has that shape: one table without alias, conditions
   * joined by AND, at most one ORDER BY term. Such statements run exactly as they always have.
   */
  private lowerSelect(query: SelectQuery): SelectStatement | null {
    const core = query.body;
    if (query.with || core.kind !== 'select') return null;
    if (core.distinct || core.joins.length > 0 || core.having || !core.from || core.from.kind !== 'table' || core.from.alias !== undefined) return null;

    const columns: string[] = [];
    let items: SelectItem[] | undefined;
    const first = core.items[0];
    if (core.items.length === 1 && first.expr.kind === 'star' && !first.expr.table) {
      columns.push('*');
    } else {
      const parsed: SelectItem[] = [];
      let plain = true;
      for (const item of core.items) {
        const expr = this.lowerExpr(item.expr);
        if (!expr || expr.kind === 'star') return null;
        if (expr.kind !== 'column' || item.alias !== undefined) plain = false;
        parsed.push({ expr, name: item.alias ?? (expr.kind === 'column' ? expr.name : item.text), key: exprKey(expr) });
      }
      columns.push(...parsed.map(i => i.name));
      if (!plain) items = parsed;
    }

    const stmt: SelectStatement = { type: 'SELECT', columns, tableName: core.from.name };
    if (items) stmt.items = items;
    if (core.where) {
      const where = this.lowerWhere(core.where);
      if (!where) return null;
      stmt.where = where;
    }
    if (core.groupBy) {
      stmt.groupBy = [];
      for (const expr of core.groupBy) {
        if (expr.kind !== 'column' || expr.name.includes('.')) return null;
        stmt.groupBy.push(expr.name);
      }
    }
    if (query.orderBy) {
      if (query.orderBy.length !== 1) return null;
      const expr = this.lowerExpr(query.orderBy[0].expr);
      // A number in ORDER BY is a position in the select list, which only the general form knows
      if (!expr || expr.kind === 'literal' || expr.kind === 'star') return null;
      stmt.orderBy = { column: exprKey(expr), direction: query.orderBy[0].direction };
    }
    const count = (expr: Expr | undefined): number | undefined | null => {
      if (!expr) return undefined;
      return expr.kind === 'literal' && typeof expr.value === 'number' && expr.value >= 0 ? Math.trunc(expr.value) : null;
    };
    const limit = count(query.limit);
    const offset = count(query.offset);
    if (limit === null || offset === null || (offset !== undefined && limit === undefined)) return null;
    if (limit !== undefined) stmt.limit = limit;
    if (offset !== undefined) stmt.offset = offset;
    Object.defineProperty(stmt, 'query', { value: query, enumerable: false });
    return stmt;
  }

  // ---------- Tokens ----------

  private enter(): void {
    if (++this.depth > MAX_NESTING) throw new Error(`SQL is nested too deeply (more than ${MAX_NESTING} levels)`);
  }

  private leave(): void {
    this.depth--;
  }

  private describe(t: Token): string {
    return t.type === TokenType.EOF ? 'end of query' : `"${t.value}"`;
  }

  /** Whether the token `offset` ahead is the given non-reserved word (AS, IS, GROUP, JOIN, ...) */
  private isWord(word: string, offset = 0): boolean {
    const t = this.peekAt(offset);
    return t.type === TokenType.IDENTIFIER && t.value.toUpperCase() === word;
  }

  /** Whether the word appears anywhere after the current token */
  private wordAhead(word: string): boolean {
    for (let i = this.current + 1; i < this.tokens.length; i++) {
      const t = this.tokens[i];
      if (t.type === TokenType.IDENTIFIER && t.value.toUpperCase() === word) return true;
    }
    return false;
  }

  /** Match a non-reserved word such as AS, IS, GROUP or DISTINCT */
  private matchWord(word: string): boolean {
    if (this.isWord(word)) {
      this.advance();
      return true;
    }
    return false;
  }

  private expectWord(word: string): void {
    if (!this.matchWord(word)) throw new Error(`Expected ${word}, got ${this.describe(this.peek())}`);
  }

  /** A name that is safe as a key of a row object */
  private checkName(name: string): string {
    for (const part of name.split('.')) {
      if (FORBIDDEN_NAMES.has(part)) throw new Error(`"${part}" is not allowed as a name`);
    }
    return name;
  }

  /** An existing table or column name */
  private consumeName(): string {
    return this.checkName(this.consumeIdentifier());
  }

  /** A name being given to something new (view, column, alias): a plain word, not a reserved one */
  private newName(what: string): string {
    const t = this.peek();
    if (t.type !== TokenType.IDENTIFIER) throw new Error(`Expected ${what}, got ${this.describe(t)}${t.type === TokenType.KEYWORD ? ' (a reserved word)' : ''}`);
    if (t.value.includes('.')) throw new Error(`"${t.value}" cannot be used as ${what}: names cannot contain a dot`);
    this.advance();
    return this.checkName(t.value);
  }

  private nameList(what: string): string[] {
    const names: string[] = [];
    do {
      const name = this.newName(what);
      if (names.includes(name)) throw new Error(`${what} "${name}" is given twice`);
      names.push(name);
    } while (this.matchSymbol(','));
    return names;
  }

  private parseLiteral(): any {
    const token = this.peek();
    if (token.type === TokenType.PARAMETER) {
      this.advance();
      return '?';
    } else if (token.type === TokenType.NUMBER) {
      this.advance();
      return token.value.includes('.') ? parseFloat(token.value) : parseInt(token.value, 10);
    } else if (token.type === TokenType.STRING) {
      this.advance();
      return token.value;
    } else if (token.type === TokenType.KEYWORD && token.value === 'NULL') {
      this.advance();
      return null;
    } else if (token.type === TokenType.IDENTIFIER && (token.value === 'true' || token.value === 'false')) {
      this.advance();
      return token.value === 'true';
    }
    throw new Error(`Expected literal value, got ${token.value}`);
  }

  private matchKeyword(kw: string): boolean {
    if (this.checkKeyword(kw)) {
      this.advance();
      return true;
    }
    return false;
  }

  private checkKeyword(kw: string): boolean {
    const t = this.peek();
    return t.type === TokenType.KEYWORD && t.value === kw;
  }

  private consumeKeyword(kw: string): Token {
    if (this.checkKeyword(kw)) return this.advance();
    throw new Error(`Expected keyword ${kw}, got ${this.peek().value}`);
  }

  private consumeIdentifier(): string {
    const t = this.peek();
    if (t.type === TokenType.IDENTIFIER || t.type === TokenType.KEYWORD) {
      return this.advance().value;
    }
    // "Order": double quotes let a reserved word name a table or column (a model called Order).
    // Only plain words are accepted this way; quotes never let other characters into a name.
    if (t.type === TokenType.STRING && t.quoted && /^[A-Za-z_][A-Za-z0-9_]*$/.test(t.value)) return this.advance().value;
    throw new Error(`Expected identifier, got ${t.value}`);
  }

  private checkSymbol(sym: string): boolean {
    const t = this.peek();
    return t.type === TokenType.SYMBOL && t.value === sym;
  }

  private matchSymbol(sym: string): boolean {
    if (this.checkSymbol(sym)) {
      this.advance();
      return true;
    }
    return false;
  }

  private consumeSymbol(sym: string): Token {
    if (this.checkSymbol(sym)) return this.advance();
    throw new Error(`Expected symbol ${sym}, got ${this.peek().value}`);
  }

  private peek(): Token {
    return this.tokens[this.current] || { type: TokenType.EOF, value: '', pos: this.sql.length };
  }

  private peekAt(offset: number): Token {
    return this.tokens[this.current + offset] || { type: TokenType.EOF, value: '', pos: this.sql.length };
  }

  private advance(): Token {
    const t = this.tokens[this.current];
    // Never step past the end: a loop waiting for a closing token would spin forever
    if (!t || t.type === TokenType.EOF) throw new Error('Unexpected end of SQL');
    this.current++;
    return t;
  }
}
