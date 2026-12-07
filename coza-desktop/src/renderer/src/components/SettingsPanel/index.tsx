import { useEffect, useRef, useState } from 'react'
import {
  App as AntApp,
  Button,
  Input,
  InputNumber,
  Popconfirm,
  Switch,
  Tag
} from 'antd'
import type { AppInfo } from '@shared/api'
import type { RagDocMeta } from '@shared/types'
import { clearRagDocs, listRagDocs, removeRagDoc, uploadRagFiles } from '../../api/knowledge'
import { Icon } from '../Icon'
import { useAppStore } from '../../store/appStore'
import styles from './index.module.less'

export function SettingsPanel() {
  const { message } = AntApp.useApp()
  const settings = useAppStore((state) => state.settings)
  const setSettingsOpen = useAppStore((state) => state.setSettingsOpen)
  const patchSettings = useAppStore((state) => state.patchSettings)

  const [info, setInfo] = useState<AppInfo | null>(null)
  const [memory, setMemory] = useState('')
  const [memorySaved, setMemorySaved] = useState(false)
  const [ragDocs, setRagDocs] = useState<RagDocMeta[]>([])
  const [ragBusy, setRagBusy] = useState(false)
  const [ragMessage, setRagMessage] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    void window.coast.app.info().then(setInfo)
    void window.coast.memory.get().then(setMemory)
    void listRagDocs().then(setRagDocs).catch(() => setRagMessage('暂时无法加载知识库'))
  }, [])

  if (!settings) return null

  const saveMemoryText = async (): Promise<void> => {
    await window.coast.memory.save(memory)
    setMemorySaved(true)
    message.success('长期记忆已保存')
  }

  const importRag = async (files: File[]): Promise<void> => {
    if (!files.length) return
    setRagBusy(true)
    setRagMessage('')
    try {
      const count = await uploadRagFiles(files)
      setRagDocs(await listRagDocs())
      message.success(`已上传 ${count} 个文档`)
    } catch (error) {
      setRagMessage(error instanceof Error ? error.message : '文档导入失败')
      await listRagDocs().then(setRagDocs).catch(() => {})
    } finally {
      setRagBusy(false)
    }
  }

  const removeRag = async (id: string): Promise<void> => {
    try {
      setRagDocs(await removeRagDoc(id))
      message.success('文档已删除')
    } catch (error) {
      message.error(error instanceof Error ? error.message : '文档删除失败')
    }
  }

  const clearRag = async (): Promise<void> => {
    try {
      setRagDocs(await clearRagDocs())
      setRagMessage('知识库已清空')
      message.success('知识库已清空')
    } catch (error) {
      message.error(error instanceof Error ? error.message : '清空知识库失败')
    }
  }

  return (
    <div className={styles.mask} onClick={() => setSettingsOpen(false)}>
      <div className={styles.panel} onClick={(event) => event.stopPropagation()}>
        <div className={styles.head}>
          <span>设置</span>
          <button className={styles.closeBtn} onClick={() => setSettingsOpen(false)} title="关闭">
            <Icon name="close" size={15} />
          </button>
        </div>

        <div className={styles.body}>
          <section className={styles.section}>
            <div className={styles.sectionTitle}>对话</div>
            <div className={styles.field}>
              <span className={styles.label}>全局超时（秒，超时熔断本轮任务）</span>
              <InputNumber
                className={styles.numberInput}
                min={30}
                max={1800}
                value={Math.round(settings.runTimeoutMs / 1000)}
                onChange={(value) => {
                  if (typeof value === 'number') void patchSettings({ runTimeoutMs: value * 1000 })
                }}
              />
            </div>
            <div className={styles.field}>
              <span className={styles.label}>知识库与工具</span>
              <Switch
                size="small"
                checked={settings.useKnowledgeBase}
                onChange={(checked) => void patchSettings({ useKnowledgeBase: checked })}
              />
            </div>
            <span className={styles.hint}>
              关闭后服务端不检索企业知识库、不调用工具，模型直接根据对话回答。
              选择主工作区只用于本地文件浏览，不会把项目文件发送给模型。
            </span>
          </section>

          <section className={styles.section}>
            <div className={styles.sectionTitle}>长期记忆</div>
            <span className={styles.hint}>
              保存用户偏好与项目背景，每次对话由服务端读取并组装上下文（存储于 userData/data/memory.md）。
            </span>
            <Input.TextArea
              rows={5}
              value={memory}
              placeholder="例如：团队使用 pnpm + TypeScript；后端是 Go；本项目是 Electron 桌面端，回答尽量给可执行命令…"
              onChange={(event) => {
                setMemory(event.target.value)
                setMemorySaved(false)
              }}
            />
            <div className={styles.row}>
              <Button type="primary" size="small" onClick={() => void saveMemoryText()}>
                {memorySaved ? '已保存' : '保存记忆'}
              </Button>
            </div>
          </section>

          <section className={styles.section}>
            <div className={styles.cardHead}>
              <span className={styles.sectionTitle}>企业知识库（服务端 RAG）</span>
              <input
                ref={fileInput}
                type="file"
                hidden
                multiple
                accept=".md,.markdown,.txt,.json,.log,.csv,.ts,.tsx,.js,.py,.java,.go,.sql,.pdf"
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files ?? [])
                  event.currentTarget.value = ''
                  void importRag(files)
                }}
              />
              <Button size="small" loading={ragBusy} onClick={() => fileInput.current?.click()}>
                {ragBusy ? '上传中…' : '上传文档'}
              </Button>
            </div>
            <span className={styles.hint}>
              上传后由 coza-server 统一完成解析、切分与向量化，Agent 对话时由服务端检索并引用；
              客户端不保存任何向量索引。
            </span>
            {ragMessage && <span className={styles.hint}>{ragMessage}</span>}
            {!ragDocs.length && (
              <span className={styles.hint}>知识库为空。导入 .md / .txt / .json / 源码等文本文件即可。</span>
            )}
            {ragDocs.map((doc) => (
              <div key={doc.id} className={styles.documentRow}>
                <span>
                  {doc.name}
                  <Tag style={{ marginLeft: 8 }}>
                    {doc.chunks} 块 / {doc.chars} 字符
                  </Tag>
                </span>
                <Popconfirm
                  title="删除该文档？"
                  okText="删除"
                  cancelText="取消"
                  onConfirm={() => void removeRag(doc.id)}
                >
                  <Button size="small" type="text" danger>
                    删除
                  </Button>
                </Popconfirm>
              </div>
            ))}
            {ragDocs.length > 0 && (
              <div className={styles.row}>
                <Popconfirm
                  title="清空全部知识库文档？"
                  okText="清空"
                  cancelText="取消"
                  onConfirm={() => void clearRag()}
                >
                  <Button size="small">清空知识库</Button>
                </Popconfirm>
              </div>
            )}
          </section>


        </div>

        <div className={styles.footer}>
          <span>
            {info ? `Coast Desktop ${info.version} · Electron ${info.electron}` : 'Coast Desktop'}
          </span>
          <span>{info?.userData}</span>
        </div>
      </div>
    </div>
  )
}
