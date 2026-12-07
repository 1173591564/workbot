/**
 * ORM 引擎的公共形状：SQLite 引擎和同构文件引擎都实现它，
 * 上层（sessions / surfaces / rows / migrate）只认这一个接口。
 *
 * 表名是字符串、行是普通对象——两套引擎的差异全在引擎内部，
 * 这里刻意不泛型化：领域对象在内存里改，写穿透按行来。
 */
export interface Where {
  [column: string]: unknown;
}

export interface Db {
  readonly kind: string;
  /** 建表语句；文件引擎是空实现（表由 TABLES 决定） */
  exec(sql: string): void;
  /** 同一事务内的嵌套调用合并到最外层；fn 必须同步 */
  transaction<T>(fn: () => T): T;
  insert(table: string, row: Record<string, unknown>): void;
  upsert(table: string, row: Record<string, unknown>): void;
  update(table: string, where: Where, patch: Record<string, unknown>): void;
  delete(table: string, where: Where): void;
  deleteAll(table: string): void;
  get(table: string, where: Where): any;
  all(table: string, where?: Where): any[];
  /** SQLite 专用原语（FTS5 检索与同步）；文件引擎不提供，调用方按需降级 */
  queryRaw?(sql: string, ...params: unknown[]): any[];
  runRaw?(sql: string, ...params: unknown[]): void;
  close(): void;
}
