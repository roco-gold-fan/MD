// 文档仓库：网页版外壳与「文档存在哪里」之间的那层抽象。
//
// 为什么要有这一层：外壳（标签栏、文件面板、冲突弹窗）完全不关心文档是在本地磁盘
// 还是在服务器上。有了这个接口，将来桌面端也能实现同一套接口，
// 「桌面端 + 云同步」就能直接复用外壳。
//
// 网页版的实现是 `RemoteDocumentStore`：所有读写走 REST，所有外部变更走 WebSocket。

import type { DocumentRecord, TrashEntry } from '../shared/types'
import { ApiError, type ApiClient } from './api'
import type { DocumentChange } from './realtime'

export interface SaveResult {
  ok: boolean
  document?: DocumentRecord
  conflict?: {
    baseVersion: number
    currentVersion: number
    content: string
  }
}

export interface DocumentStore {
  /** 读文档。 */
  read(docId: string): Promise<DocumentRecord>
  /** 新建文档。 */
  create(path: string, content: string): Promise<DocumentRecord>
  /**
   * 上传文件。撞名不覆盖，服务端改成新名字，返回值里是最终路径。
   */
  upload(path: string, content: string): Promise<{ document: DocumentRecord; path: string }>
  /** 保存文档。版本号对不上时返回 conflict，不抛异常。 */
  save(docId: string, content: string, baseVersion: number): Promise<SaveResult>
  /** 删除文档。 */
  remove(docId: string): Promise<void>
  /** 重命名。 */
  rename(docId: string, path: string): Promise<DocumentRecord>
  /**
   * 列出全部文档（id + 路径 + 标题）。
   *
   * 文件搜索与「路径 → id」映射靠它：面板手里只有路径，
   * 而重命名、删除的接口要的是 id。
   */
  listAll(): Promise<{ id: string; path: string; title: string }[]>
  /** 回收站列表。只给摘要不给正文。 */
  listTrash(): Promise<TrashEntry[]>
  /** 从回收站恢复。原路径已被占用时抛 ApiError(409)。 */
  restore(docId: string): Promise<DocumentRecord>
  /** 彻底删除。不可逆。 */
  purge(docId: string): Promise<void>
  /** 批量恢复。撞车的不恢复，回在 conflicts 里。 */
  restoreMany(docIds: string[]): Promise<{
    restored: string[]
    conflicts: { id: string; path: string; reason: string }[]
  }>
  /** 批量彻底删除。只删回收站条目。 */
  purgeMany(docIds: string[]): Promise<{ purged: string[]; missing: string[] }>
  /** 清空回收站：彻底删除当前用户全部回收站条目。 */
  purgeAllTrash(): Promise<{ ok: boolean; count: number }>
}

/** 服务端实现。 */
export class RemoteDocumentStore implements DocumentStore {
  constructor(
    private readonly api: ApiClient,
    /** 实时连接 id。带上它，服务端才能把回声标出来。 */
    private readonly connectionId: () => string | null
  ) {}

  read(docId: string): Promise<DocumentRecord> {
    return this.api.readDocument(docId)
  }

  async create(path: string, content: string): Promise<DocumentRecord> {
    return this.api.createDocument(path, content)
  }

  upload(path: string, content: string): Promise<{ document: DocumentRecord; path: string }> {
    return this.api.uploadDocument(path, content)
  }

  async save(docId: string, content: string, baseVersion: number): Promise<SaveResult> {
    try {
      const document = await this.api.saveDocument(docId, content, baseVersion, this.connectionId() ?? undefined)
      return { ok: true, document }
    } catch (error) {
      // 409 是版本冲突，属于正常业务结果，不是异常。
      if (error instanceof ApiError && error.status === 409 && error.conflict) {
        return { ok: false, conflict: error.conflict }
      }
      throw error
    }
  }

  remove(docId: string): Promise<void> {
    return this.api.deleteDocument(docId)
  }

  rename(docId: string, path: string): Promise<DocumentRecord> {
    return this.api.renameDocument(docId, path)
  }

  listAll(): Promise<{ id: string; path: string; title: string }[]> {
    return this.api.listAll()
  }

  listTrash(): Promise<TrashEntry[]> {
    return this.api.listTrash()
  }

  restore(docId: string): Promise<DocumentRecord> {
    return this.api.restoreDocument(docId)
  }

  purge(docId: string): Promise<void> {
    return this.api.purgeDocument(docId)
  }

  restoreMany(docIds: string[]): Promise<{
    restored: string[]
    conflicts: { id: string; path: string; reason: string }[]
  }> {
    return this.api.restoreDocuments(docIds)
  }

  purgeMany(docIds: string[]): Promise<{ purged: string[]; missing: string[] }> {
    return this.api.purgeDocuments(docIds)
  }

  purgeAllTrash(): Promise<{ ok: boolean; count: number }> {
    return this.api.purgeAllTrash()
  }
}

/**
 * 外部变更的订阅。
 *
 * 与 `DocumentStore` 分开，是因为「读」和「被推」是两条不同的路：
 * 读是主动的请求，推是服务端在某个时刻单方面送来的。
 */
export type ExternalChangeListener = (change: DocumentChange) => void
export type DeletionListener = (docId: string, path: string) => void
export type TreeChangeListener = (path: string) => void

export class ChangeBus {
  private readonly changeListeners = new Set<ExternalChangeListener>()
  private readonly deleteListeners = new Set<DeletionListener>()
  private readonly treeListeners = new Set<TreeChangeListener>()

  onChange(listener: ExternalChangeListener): () => void {
    this.changeListeners.add(listener)
    return () => this.changeListeners.delete(listener)
  }

  onDeleted(listener: DeletionListener): () => void {
    this.deleteListeners.add(listener)
    return () => this.deleteListeners.delete(listener)
  }

  onTreeChanged(listener: TreeChangeListener): () => void {
    this.treeListeners.add(listener)
    return () => this.treeListeners.delete(listener)
  }

  emitChange(change: DocumentChange): void {
    for (const listener of this.changeListeners) listener(change)
  }

  emitDeleted(docId: string, path: string): void {
    for (const listener of this.deleteListeners) listener(docId, path)
  }

  emitTreeChanged(path: string): void {
    for (const listener of this.treeListeners) listener(path)
  }
}
