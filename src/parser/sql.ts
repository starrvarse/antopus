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
  | UpdateStatement
  | DeleteStatement
  | CreateIndexStatement
  | DropTableStatement
  | TransactionStatement;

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
  values: any[][];
}

export type BinaryOp = '=' | '!=' | '<' | '<=' | '>' | '>=' | 'LIKE' | 'IN';

/** A value computed per row: a column, a literal ('?' = parameter), `*` (inside COUNT) or a function call */
export type Expr =
  | { kind: 'column'; name: string }
  | { kind: 'literal'; value: any }
  | { kind: 'star' }
  | { kind: 'call'; name: string; args: Expr[]; distinct?: boolean };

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
}

export interface UpdateStatement {
  type: 'UPDATE';
  tableName: string;
  set: Record<string, any>;
  where?: WhereClause[];
}

export interface DeleteStatement {
  type: 'DELETE';
  tableName: string;
  where?: WhereClause[];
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

      // Parameter ?
      if (ch === '?') {
        tokens.push({ type: TokenType.PARAMETER, value: '?', pos: this.pos++ });
        continue;
      }

      // Strings ('hello' or "hello")
      if (ch === "'" || ch === '"') {
        const quote = ch;
        const start = ++this.pos;
        let str = '';
        while (this.pos < len && this.input[this.pos] !== quote) {
          if (this.input[this.pos] === '\\') {
            this.pos++;
          }
          str += this.input[this.pos++];
        }
        this.pos++; // Skip closing quote
        tokens.push({ type: TokenType.STRING, value: str, pos: start });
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

      // Multi-char symbols (<=, >=, !=, <>)
      const two = this.input.substring(this.pos, this.pos + 2);
      if (two === '<=' || two === '>=' || two === '!=' || two === '<>') {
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
      return '*';
    case 'literal':
      return expr.value === '?' ? '?' : JSON.stringify(expr.value);
    case 'call':
      return `${expr.name}(${expr.distinct ? 'DISTINCT ' : ''}${expr.args.map(exprKey).join(',')})`;
  }
}

export function containsAggregate(expr: Expr): boolean {
  return expr.kind === 'call' && (AGGREGATE_FUNCTIONS.has(expr.name) || expr.args.some(containsAggregate));
}

const COMPARISON_OPS = new Set(['=', '!=', '<', '<=', '>', '>=']);

export class SQLParser {
  private tokens: Token[] = [];
  private current = 0;
  private sql = '';

  parse(sql: string): ASTStatement {
    const lexer = new SQLLexer(sql);
    this.sql = sql.trim();
    this.tokens = lexer.tokenize();
    this.current = 0;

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
    }
    if (token.type === TokenType.KEYWORD) {
      switch (token.value) {
        case 'CREATE':
          return this.parseCreate();
        case 'INSERT':
          return this.parseInsert();
        case 'SELECT':
          return this.parseSelect();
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

  private parseCreate(): CreateTableStatement | CreateIndexStatement {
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

      const tableName = this.consumeIdentifier();
      this.consumeSymbol('(');

      const columns: ColumnDef[] = [];
      while (!this.checkSymbol(')')) {
        const colName = this.consumeIdentifier();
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
      const tableName = this.consumeIdentifier();
      this.consumeSymbol('(');
      const column = this.consumeIdentifier();
      this.consumeSymbol(')');
      this.matchSymbol(';');
      return { type: 'CREATE_INDEX', indexName, tableName, column, isUnique, ifNotExists };
    }

    throw new Error(`Unsupported CREATE statement: ${next.value}`);
  }

  private parseInsert(): InsertStatement {
    this.consumeKeyword('INSERT');
    this.consumeKeyword('INTO');
    const tableName = this.consumeIdentifier();

    let columns: string[] | undefined;
    if (this.checkSymbol('(')) {
      this.consumeSymbol('(');
      columns = [];
      while (!this.checkSymbol(')')) {
        columns.push(this.consumeIdentifier());
        if (this.checkSymbol(',')) this.consumeSymbol(',');
      }
      this.consumeSymbol(')');
    }

    this.consumeKeyword('VALUES');
    // One or more rows: VALUES (...), (...)
    const values: any[][] = [];
    do {
      this.consumeSymbol('(');
      const rowValues: any[] = [];
      while (!this.checkSymbol(')')) {
        rowValues.push(this.parseLiteral());
        if (this.checkSymbol(',')) this.consumeSymbol(',');
      }
      this.consumeSymbol(')');
      if (columns && rowValues.length !== columns.length) {
        throw new Error(`INSERT has ${columns.length} columns but ${rowValues.length} values`);
      }
      values.push(rowValues);
    } while (this.matchSymbol(','));
    this.matchSymbol(';');
    if (this.peek().type !== TokenType.EOF) throw new Error(`Unexpected "${this.peek().value}" after INSERT`);

    return { type: 'INSERT', tableName, columns, values };
  }

  private parseSelect(): SelectStatement {
    this.consumeKeyword('SELECT');
    const columns: string[] = [];

    let items: SelectItem[] | undefined;
    if (this.checkSymbol('*')) {
      this.consumeSymbol('*');
      columns.push('*');
    } else {
      const parsed: SelectItem[] = [];
      let plain = true;
      while (!this.checkKeyword('FROM')) {
        const start = this.peek().pos;
        const expr = this.parseExpr();
        const text = this.sql.slice(start, this.peek().pos).trim();
        let alias: string | undefined;
        if (this.matchWord('AS')) alias = this.consumeIdentifier();
        else if (this.peek().type === TokenType.IDENTIFIER) alias = this.advance().value;
        if (expr.kind !== 'column' || alias !== undefined) plain = false;
        parsed.push({ expr, name: alias ?? (expr.kind === 'column' ? expr.name : text), key: exprKey(expr) });
        if (!this.matchSymbol(',')) break;
      }
      if (parsed.length === 0) throw new Error(`Expected columns after SELECT, got ${this.peek().value}`);
      columns.push(...parsed.map(i => i.name));
      if (!plain) items = parsed;
    }

    this.consumeKeyword('FROM');
    const tableName = this.consumeIdentifier();

    const stmt: SelectStatement = { type: 'SELECT', columns, tableName };
    if (items) stmt.items = items;

    if (this.matchKeyword('WHERE')) {
      stmt.where = this.parseWhere();
    }

    if (this.matchWord('GROUP')) {
      this.consumeKeyword('BY');
      stmt.groupBy = [];
      do {
        stmt.groupBy.push(this.consumeIdentifier());
      } while (this.matchSymbol(','));
    }

    if (this.matchKeyword('ORDER')) {
      this.consumeKeyword('BY');
      const col = exprKey(this.parseExpr());
      let direction: 'ASC' | 'DESC' = 'ASC';
      if (this.matchKeyword('DESC')) {
        direction = 'DESC';
      } else if (this.matchKeyword('ASC')) {
        direction = 'ASC';
      }
      stmt.orderBy = { column: col, direction };
    }

    if (this.matchKeyword('LIMIT')) {
      stmt.limit = parseInt(this.consume(TokenType.NUMBER).value, 10);
      if (this.matchKeyword('OFFSET')) {
        stmt.offset = parseInt(this.consume(TokenType.NUMBER).value, 10);
      }
    }

    this.matchSymbol(';');
    return stmt;
  }

  private parseUpdate(): UpdateStatement {
    this.consumeKeyword('UPDATE');
    const tableName = this.consumeIdentifier();
    this.consumeKeyword('SET');

    const set: Record<string, any> = {};
    while (true) {
      const col = this.consumeIdentifier();
      this.consumeSymbol('=');
      const val = this.parseLiteral();
      set[col] = val;
      if (this.checkSymbol(',')) {
        this.consumeSymbol(',');
      } else {
        break;
      }
    }

    const stmt: UpdateStatement = { type: 'UPDATE', tableName, set };
    if (this.matchKeyword('WHERE')) {
      stmt.where = this.parseWhere();
    }
    this.matchSymbol(';');
    return stmt;
  }

  private parseDelete(): DeleteStatement {
    this.consumeKeyword('DELETE');
    this.consumeKeyword('FROM');
    const tableName = this.consumeIdentifier();

    const stmt: DeleteStatement = { type: 'DELETE', tableName };
    if (this.matchKeyword('WHERE')) {
      stmt.where = this.parseWhere();
    }
    this.matchSymbol(';');
    return stmt;
  }

  private parseDrop(): DropTableStatement {
    this.consumeKeyword('DROP');
    this.consumeKeyword('TABLE');
    let ifExists = false;
    if (this.matchKeyword('IF')) {
      this.consumeKeyword('EXISTS');
      ifExists = true;
    }
    const tableName = this.consumeIdentifier();
    this.matchSymbol(';');
    return { type: 'DROP_TABLE', tableName, ifExists };
  }

  private parseWhere(): WhereClause[] {
    const clauses: WhereClause[] = [];

    while (true) {
      let isJsonExtract = false;
      let jsonPath: string | undefined;
      let column: string;

      // Support json_extract(col, '$.path')
      const token = this.peek();
      if (token.value.toLowerCase() === 'json_extract') {
        this.advance();
        this.consumeSymbol('(');
        column = this.consumeIdentifier();
        this.consumeSymbol(',');
        jsonPath = this.consume(TokenType.STRING).value;
        this.consumeSymbol(')');
        isJsonExtract = true;
        clauses.push(this.parseComparison({ column, isJsonExtract, jsonPath }));
      } else {
        const expr = this.parseExpr();
        if (expr.kind === 'column') clauses.push(this.parseComparison({ column: expr.name, isJsonExtract, jsonPath }));
        else if (expr.kind === 'call') clauses.push(this.parseComparison({ column: exprKey(expr), isJsonExtract, jsonPath, expr }));
        else throw new Error(`Expected a column or function in WHERE, got ${exprKey(expr)}`);
      }

      if (this.matchKeyword('AND')) {
        continue;
      } else {
        break;
      }
    }

    return clauses;
  }

  /** `<left> <op> <right>`, `<left> LIKE <right>`, `<left> IS [NOT] NULL` */
  private parseComparison(left: Pick<WhereClause, 'column' | 'isJsonExtract' | 'jsonPath' | 'expr'>): WhereClause {
    const clause: WhereClause = { ...left, operator: '=', value: null };
    if (this.matchWord('IS')) {
      clause.operator = this.matchKeyword('NOT') ? '!=' : '=';
      this.consumeKeyword('NULL');
      return clause;
    }
    const op = this.peek();
    if (op.type === TokenType.KEYWORD && op.value === 'LIKE') {
      clause.operator = 'LIKE';
    } else if (op.type === TokenType.SYMBOL && COMPARISON_OPS.has(op.value)) {
      clause.operator = op.value as BinaryOp;
    } else {
      throw new Error(`Expected comparison operator, got ${op.value || 'end of query'}`);
    }
    this.advance();
    if (this.isLiteralStart()) {
      clause.value = this.parseLiteral();
    } else {
      const right = this.parseExpr();
      if (right.kind === 'star') throw new Error('Unexpected * in WHERE');
      clause.valueExpr = right;
    }
    return clause;
  }

  private isLiteralStart(): boolean {
    const t = this.peek();
    return t.type === TokenType.PARAMETER || t.type === TokenType.NUMBER || t.type === TokenType.STRING ||
      (t.type === TokenType.KEYWORD && t.value === 'NULL') ||
      (t.type === TokenType.IDENTIFIER && (t.value === 'true' || t.value === 'false'));
  }

  /** Column, literal, parameter or function call such as LOWER(name), COUNT(*), COUNT(DISTINCT x) */
  private parseExpr(): Expr {
    if (this.matchSymbol('*')) return { kind: 'star' };
    if (this.isLiteralStart()) return { kind: 'literal', value: this.parseLiteral() };
    const name = this.consumeIdentifier();
    if (!this.matchSymbol('(')) return { kind: 'column', name };
    const call: Expr & { kind: 'call' } = { kind: 'call', name: name.toUpperCase(), args: [] };
    if (this.matchWord('DISTINCT')) call.distinct = true;
    while (!this.checkSymbol(')')) {
      call.args.push(this.parseExpr());
      if (!this.matchSymbol(',')) break;
    }
    this.consumeSymbol(')');
    if (call.args.some(a => a.kind === 'star') && !(call.name === 'COUNT' && call.args.length === 1)) {
      throw new Error(`* is only allowed in COUNT(*)`);
    }
    return call;
  }

  /** Match a non-reserved word such as AS, IS, GROUP or DISTINCT */
  private matchWord(word: string): boolean {
    const t = this.peek();
    if (t.type === TokenType.IDENTIFIER && t.value.toUpperCase() === word) {
      this.advance();
      return true;
    }
    return false;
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
    return this.tokens[this.current] || { type: TokenType.EOF, value: '', pos: 0 };
  }

  private advance(): Token {
    return this.tokens[this.current++];
  }

  private consume(type: TokenType): Token {
    const t = this.peek();
    if (t.type === type) return this.advance();
    throw new Error(`Expected token type ${type}, got ${t.type} (${t.value})`);
  }
}
