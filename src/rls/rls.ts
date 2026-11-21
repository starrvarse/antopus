// Antopus · © 2026 Arif Hussain · BigSur Corp. · All rights reserved
export type SecurityAction = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

/**
 * @internal Context for the database's own integrity work (foreign key checks, cascading
 * deletes): sees and changes every row, like constraints in other databases. Never exposed to
 * user code paths that take a caller's context.
 */
export const SYSTEM_CONTEXT: unique symbol = Symbol('antopus.system');

export type PolicyPredicate<C = any, R = any> = (context: C, row: R) => boolean;

export interface TablePolicy<C = any, R = any> {
  name: string;
  actions: SecurityAction[];
  predicate: PolicyPredicate<C, R>;
}

/**
 * Row-Level Security (RLS) Engine.
 * Enforces fine-grained multi-tenancy and data authorization at the storage and query level.
 */
export class RLSEngine {
  private policies: Map<string, TablePolicy[]> = new Map();

  /**
   * Register an RLS policy for a table
   */
  definePolicy<C = any, R = any>(
    table: string,
    policyName: string,
    actions: SecurityAction[],
    predicate: PolicyPredicate<C, R>
  ): void {
    const list = this.policies.get(table) ?? [];
    list.push({
      name: policyName,
      actions,
      predicate,
    });
    this.policies.set(table, list);
  }

  /**
   * Check if an action is permitted on a specific row given security context
   */
  authorize<C = any, R = any>(
    table: string,
    action: SecurityAction,
    context: C | undefined,
    row: R
  ): boolean {
    if ((context as unknown) === SYSTEM_CONTEXT) return true;
    const tablePolicies = this.policies.get(table);
    if (!tablePolicies || tablePolicies.length === 0) {
      // No policies defined on this table: allow by default
      return true;
    }

    // Filter relevant policies for this action
    const matching = tablePolicies.filter(p => p.actions.includes(action));
    if (matching.length === 0) {
      return true;
    }

    // Must satisfy all active policies for this action
    for (const p of matching) {
      if (!p.predicate(context, row)) {
        return false;
      }
    }

    return true;
  }

  /**
   * Filter an array/iterable of rows through RLS in a fast loop
   */
  filterRows<C = any, R = any>(
    table: string,
    action: SecurityAction,
    context: C | undefined,
    rows: R[]
  ): R[] {
    if ((context as unknown) === SYSTEM_CONTEXT) return rows;
    const tablePolicies = this.policies.get(table);
    if (!tablePolicies || tablePolicies.length === 0) {
      return rows;
    }

    const matching = tablePolicies.filter(p => p.actions.includes(action));
    if (matching.length === 0) {
      return rows;
    }

    return rows.filter(row => {
      for (const p of matching) {
        if (!p.predicate(context, row)) return false;
      }
      return true;
    });
  }

  /**
   * A table was renamed: its policies apply under the new name too. Without this a rename
   * would silently leave the table unprotected (policies are looked up by table name). They
   * also stay under the old name: if the rename is rolled back the table is still protected,
   * and a new table created under the old name starts out restricted rather than open.
   */
  renameTable(from: string, to: string): void {
    const list = this.policies.get(from);
    if (!list) return;
    const target = this.policies.get(to) ?? [];
    for (const policy of list) if (!target.includes(policy)) target.push(policy);
    this.policies.set(to, target);
  }

  /** Whether any policy applies to this action on the table (then every row has to be checked) */
  restricts(table: string, action: SecurityAction, context: unknown): boolean {
    if (context === SYSTEM_CONTEXT) return false;
    return (this.policies.get(table) ?? []).some(p => p.actions.includes(action));
  }

  hasPolicies(table: string): boolean {
    const list = this.policies.get(table);
    return !!list && list.length > 0;
  }

  listPolicies(table?: string): { table: string; policies: TablePolicy[] }[] {
    const result: { table: string; policies: TablePolicy[] }[] = [];
    if (table) {
      const p = this.policies.get(table);
      if (p) result.push({ table, policies: [...p] });
    } else {
      for (const [t, p] of this.policies.entries()) {
        result.push({ table: t, policies: [...p] });
      }
    }
    return result;
  }
}
