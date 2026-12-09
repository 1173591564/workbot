/**
 * 领域表结构。工作台的 components/data 仍是单元格里的 JSON
 * （那是文档，不是整库），会话树拆成 sessions + nodes 行。
 */

export const SCHEMA_VERSION = 7;

export const TABLES: Record<string, { pk: string; columns: Record<string, string>; indexes?: string[][] }> = {
  meta: {
    pk: 'key',
    columns: {
      key: 'text',
      value: 'text',
    },
  },
  sessions: {
    pk: 'id',
    columns: {
      id: 'text',
      title: 'text',
      model: 'text',
      createdAt: 'int',
      updatedAt: 'int',
      leafId: 'text',
      hermesId: 'text',
      hermesGen: 'int',
      deepSeedPending: 'bool',
    },
  },
  nodes: {
    pk: 'id',
    columns: {
      id: 'text',
      sessionId: 'text',
      parentId: 'text',
      role: 'text',
      content: 'text',
      reasoning: 'text',
      model: 'text',
      createdAt: 'int',
      deep: 'bool',
      artifactHtml: 'text',
      tools: 'json',
      files: 'json',
      annotations: 'json',
      serverCalls: 'json',
      usage: 'json',
    },
    indexes: [['sessionId'], ['parentId']],
  },
  surfaces: {
    pk: 'id',
    columns: {
      id: 'text',
      sessionId: 'text',
      anchorNodeId: 'text',
      hermesGen: 'int',
      title: 'text',
      revision: 'int',
      createdAt: 'text',
      updatedAt: 'text',
      status: 'text',
      archivedReason: 'text',
      archivedAt: 'text',
      components: 'json',
      data: 'json',
      computed: 'json',
      buildTrace: 'json',
      fieldRev: 'json',
    },
    indexes: [['sessionId'], ['anchorNodeId']],
  },
  actions: {
    pk: 'id',
    columns: {
      id: 'text',
      surfaceId: 'text',
      eventId: 'text',
      name: 'text',
      sourceComponentId: 'text',
      context: 'json',
      payloadPreview: 'text',
      drafts: 'json',
      baseRevision: 'int',
      state: 'text',
      createdAt: 'text',
      startedAt: 'text',
      finishedAt: 'text',
      error: 'text',
      userNodeId: 'text',
      assistantNodeId: 'text',
      resultingRevision: 'int',
      patchSummary: 'json',
    },
    indexes: [['surfaceId'], ['eventId']],
  },
  surfaceHistory: {
    pk: 'id',
    columns: {
      id: 'text',
      surfaceId: 'text',
      revision: 'int',
      at: 'text',
      origin: 'text',
    },
    indexes: [['surfaceId']],
  },
  usageLogs: {
    pk: 'id',
    columns: {
      id: 'text',
      sessionId: 'text',
      nodeId: 'text',
      source: 'text',
      model: 'text',
      promptTokens: 'int',
      completionTokens: 'int',
      reasoningTokens: 'int',
      cacheHitTokens: 'int',
      cacheMissTokens: 'int',
      totalTokens: 'int',
      createdAt: 'int',
    },
    indexes: [['sessionId'], ['createdAt']],
  },
  memoryCheckpoints: {
    pk: 'id',
    columns: {
      id: 'text',
      sessionId: 'text',
      watermarkNodeId: 'text',
      memory: 'json',
      trigger: 'text',
      beforeTokens: 'int',
      afterTokens: 'int',
      compactedCount: 'int',
      createdAt: 'int',
      updatedAt: 'int',
    },
    indexes: [['sessionId'], ['watermarkNodeId']],
  },
  searchChunks: {
    pk: 'id',
    columns: {
      id: 'text',
      sessionId: 'text',
      nodeId: 'text',
      blockId: 'text',
      turnIndex: 'int',
      sliceType: 'text',
      kind: 'text',
      role: 'text',
      title: 'text',
      section: 'text',
      chunkIndex: 'int',
      sourceCreatedAt: 'int',
      isActive: 'bool',
      content: 'text',
      tokens: 'text',
      contentHash: 'text',
      vecModel: 'text',
      vecDim: 'int',
      vecCodec: 'text',
      vecScale: 'real',
      vec: 'blob',
      updatedAt: 'int',
    },
    indexes: [['sessionId'], ['nodeId'], ['blockId'], ['kind'], ['isActive', 'sessionId'], ['vecModel']],
  },
  blocks: {
    pk: 'id',
    columns: {
      id: 'text',
      sessionId: 'text',
      userNodeId: 'text',
      assistantNodeId: 'text',
      turnIndex: 'int',
      isActive: 'bool',
      hasDetails: 'bool',
      detailSummary: 'text',
      utilityBias: 'real',
      utilityCount: 'int',
      hubNoiseCount: 'int',
      lastHelpfulAt: 'int',
      supersededByBlockId: 'text',
      createdAt: 'int',
      updatedAt: 'int',
    },
    indexes: [['sessionId'], ['userNodeId'], ['assistantNodeId'], ['isActive', 'sessionId']],
  },
  blockDetails: {
    pk: 'id',
    columns: {
      id: 'text',
      sessionId: 'text',
      blockId: 'text',
      nodeId: 'text',
      kind: 'text',
      toolName: 'text',
      title: 'text',
      filePath: 'text',
      bytes: 'int',
      sourceCreatedAt: 'int',
      createdAt: 'int',
    },
    indexes: [['sessionId'], ['blockId'], ['nodeId']],
  },
  userProfileFacts: {
    pk: 'id',
    columns: {
      id: 'text',
      category: 'text',
      fact: 'text',
      sourceSessionId: 'text',
      sourceBlockId: 'text',
      pinned: 'bool',
      confidence: 'real',
      status: 'text',
      supersededBy: 'text',
      historyJson: 'json',
      utilityBias: 'real',
      utilityCount: 'int',
      helpfulCount: 'int',
      lastHelpfulAt: 'int',
      vecModel: 'text',
      vecDim: 'int',
      vecCodec: 'text',
      vecScale: 'real',
      vec: 'blob',
      createdAt: 'int',
      updatedAt: 'int',
    },
    indexes: [['category'], ['pinned'], ['status'], ['sourceSessionId'], ['sourceBlockId'], ['updatedAt']],
  },
};

export function sqlType(type: string): string {
  if (type === 'int' || type === 'bool') return 'INTEGER';
  if (type === 'real') return 'REAL';
  if (type === 'blob') return 'BLOB';
  return 'TEXT';
}

export function columnNames(table: string): string[] {
  return Object.keys(TABLES[table].columns);
}

export function encodeCell(type: string, value: unknown): string | number | Uint8Array | null {
  if (value === undefined || value === null) return null;
  if (type === 'blob') {
    if (value instanceof Uint8Array) return value;
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (typeof value === 'string') return Buffer.from(value, 'base64');
    return null;
  }
  if (type === 'json') return typeof value === 'string' ? value : JSON.stringify(value);
  if (type === 'bool') return value ? 1 : 0;
  if (type === 'int' || type === 'real') return Number(value);
  return String(value);
}

export function decodeCell(type: string, value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (type === 'blob') {
    if (value instanceof Uint8Array) return value;
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (typeof value === 'string') return new Uint8Array(Buffer.from(value, 'base64'));
    if (typeof value === 'object' && value !== null && '__b64' in value && typeof (value as { __b64?: unknown }).__b64 === 'string') {
      return new Uint8Array(Buffer.from((value as { __b64: string }).__b64, 'base64'));
    }
    return null;
  }
  if (type === 'json') {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return null; }
  }
  if (type === 'bool') return value === 1 || value === true || value === '1';
  if (type === 'int' || type === 'real') return Number(value);
  return String(value);
}

export function encodeRow(table: string, row: Record<string, unknown>): Record<string, unknown> {
  const cols = TABLES[table].columns;
  const out: Record<string, unknown> = {};
  for (const [k, type] of Object.entries(cols)) {
    if (row[k] === undefined) out[k] = null;
    else out[k] = encodeCell(type, row[k]);
  }
  return out;
}

export function decodeRow(table: string, row: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!row) return null;
  const cols = TABLES[table].columns;
  const out: Record<string, unknown> = {};
  for (const [k, type] of Object.entries(cols)) {
    if (!(k in row)) continue;
    const v = decodeCell(type, row[k]);
    if (v !== null) out[k] = v;
  }
  return out;
}
