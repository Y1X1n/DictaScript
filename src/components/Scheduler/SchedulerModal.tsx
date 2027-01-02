import React, { useEffect, useState } from 'react';
import { Modal, Button, Input, Select, InputNumber, Switch, DatePicker, TimePicker, message, Tooltip, Empty, Popconfirm } from 'antd';
import { PlusOutlined, DeleteOutlined, EditOutlined, CaretRightOutlined, FolderOpenOutlined, FileTextOutlined } from '@ant-design/icons';
import dayjs, { Dayjs } from 'dayjs';
import { ScheduleTask, ScheduleRunRecord, SchedulerRunOutcome } from '../../types';

const typeLabels: Record<string, string> = {
  daily: '每天', weekly: '每周', interval: '每隔N分钟', once: '仅一次', cron: 'Cron表达式',
};
const weekOptions = [
  { label: '周一', value: 1 }, { label: '周二', value: 2 }, { label: '周三', value: 3 },
  { label: '周四', value: 4 }, { label: '周五', value: 5 }, { label: '周六', value: 6 }, { label: '周日', value: 0 },
];

/** Cron 保存前的可读校验：5 段、允许的名字/通配符，以及常见数字越界。 */
const CRON_TOKEN_RE = /^(?:[0-9*/,?LW#-]|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|SUN|MON|TUE|WED|THU|FRI|SAT)+$/i;
function isValidCronExpression(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5 || !fields.every(f => CRON_TOKEN_RE.test(f))) return false;
  const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  for (let i = 0; i < 5; i++) {
    for (const token of fields[i].split(',')) {
      const m = /^(\d+)(?:-(\d+))?$/.exec(token);
      if (!m) continue;
      const lo = Number(m[1]);
      const hi = m[2] === undefined ? lo : Number(m[2]);
      if (lo < ranges[i][0] || hi > ranges[i][1] || lo > hi) return false;
    }
  }
  return true;
}

function describeTask(t: ScheduleTask): string {
  switch (t.type) {
    case 'daily': return `每天 ${t.time || '09:00'}`;
    case 'weekly': return `每周${weekOptions.find(w => w.value === t.weekday)?.label || '一'} ${t.time || '09:00'}`;
    case 'interval': return `每 ${t.minutes || 30} 分钟`;
    case 'once': return `仅一次 @ ${t.fireAt ? new Date(t.fireAt).toLocaleString('zh-CN') : '-'}`;
    case 'cron': return `Cron: ${t.cron || ''}`;
    default: return '-';
  }
}

const fmtTime = (iso?: string) => (iso ? new Date(iso).toLocaleString('zh-CN') : '-');
const runSeconds = (r: ScheduleRunRecord) => {
  const end = Date.parse(r.endedAt || r.startedAt);
  const start = Date.parse(r.startedAt);
  if (Number.isNaN(end) || Number.isNaN(start)) return '';
  return `${Math.max(0, Math.round((end - start) / 1000))}s`;
};
const errorText = (err: any, fallback = '未知错误'): string => {
  const msg = err && typeof err.message === 'string' ? err.message.trim() : '';
  if (msg) return msg;
  const code = err && typeof err.code === 'string' ? err.code.trim() : '';
  return code || fallback;
};
const runOutcomeOf = (run?: { success?: boolean; outcome?: SchedulerRunOutcome }): SchedulerRunOutcome | 'running' => {
  if (run?.outcome) return run.outcome;
  if (run?.success === undefined) return 'running';
  return run.success ? 'success' : 'failed';
};
const runOutcomeColor = (outcome: SchedulerRunOutcome | 'running') => {
  if (outcome === 'success') return '#52c41a';
  if (outcome === 'partial' || outcome === 'cancelled' || outcome === 'running') return '#faad14';
  return '#ff4d4f';
};
const runOutcomeIcon = (outcome: SchedulerRunOutcome | 'running') => {
  if (outcome === 'running') return '●';
  if (outcome === 'success') return '✓';
  if (outcome === 'partial') return '⚠';
  return '✗';
};

interface SchedulerModalProps {
  open: boolean;
  onClose: () => void;
}

const SchedulerModal: React.FC<SchedulerModalProps> = ({ open, onClose }) => {
  const [tasks, setTasks] = useState<ScheduleTask[]>([]);
  const [editing, setEditing] = useState<Partial<ScheduleTask> | null>(null);
  // 运行日志查看器：logsFor 非空就是打开状态
  const [logsFor, setLogsFor] = useState<ScheduleTask | null>(null);
  const [runs, setRuns] = useState<ScheduleRunRecord[]>([]);
  const [logDir, setLogDir] = useState('');
  const [logLoading, setLogLoading] = useState(false);
  const [viewRun, setViewRun] = useState<{ name: string; content: string; error?: string } | null>(null);

  const electronAPI = (window as any).electronAPI;
  const api = electronAPI?.scheduler;

  const refresh = async () => {
    if (!api?.list) return;
    try { setTasks(await api.list() || []); } catch { /* ignore */ }
  };

  useEffect(() => {
    if (!open) { setEditing(null); setLogsFor(null); return; }
    refresh();
    const off = api?.onUpdated?.((list: ScheduleTask[]) => setTasks(list || []));
    return () => { off?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!api) {
    return (
      <Modal title="⏰ 定时任务" open={open} onCancel={onClose} footer={null} width={680}>
        <div className="p-4 text-sm" style={{ color: 'var(--text-3)' }}>
          定时任务需要在桌面版中使用（请从 DictaScript 桌面版打开）。
        </div>
      </Modal>
    );
  }

  const handlePickFile = async () => {
    try {
      const result = await electronAPI.openFile();
      const filePath = result?.filePaths?.[0];
      if (!filePath) return;
      setEditing((prev: any) => ({
        ...prev,
        workflowPath: filePath,
        name: prev?.name || filePath.split(/[\\/]/).pop()?.replace(/\.rpa\.json$/i, '').replace(/\.json$/i, '') || '定时任务',
      }));
    } catch { /* canceled */ }
  };

  const handleSave = async () => {
    if (!editing) return;
    const name = (editing.name || '').trim();
    if (!name) { message.warning('请填写任务名称'); return; }
    if (!editing.workflowPath) { message.warning('请选择流程文件（.rpa.json）'); return; }
    if ((editing.type === 'daily' || editing.type === 'weekly') && !editing.time) {
      message.warning('请选择触发时间'); return;
    }
    if (editing.type === 'interval' && (!editing.minutes || editing.minutes < 1)) {
      message.warning('请填写间隔分钟数（≥1）'); return;
    }
    if (editing.type === 'once' && !editing.fireAt) { message.warning('请选择触发时间'); return; }
    if (editing.type === 'cron') {
      const cron = String(editing.cron || '').trim();
      if (!cron) { message.warning('请填写 Cron 表达式'); return; }
      if (!isValidCronExpression(cron)) {
        message.warning('Cron 表达式格式不对：需 5 段「分 时 日 月 周」，例如 0 9 * * 1-5');
        return;
      }
    }

    const payload: any = {
      name,
      workflowPath: editing.workflowPath,
      type: editing.type || 'daily',
      time: editing.time,
      weekday: editing.weekday,
      minutes: editing.minutes,
      cron: editing.cron,
      fireAt: editing.fireAt,
      enabled: editing.enabled ?? true,
      retryTimes: editing.retryTimes || 0,
      retryIntervalSeconds: editing.retryIntervalSeconds || 30,
      disableAfterFailures: editing.disableAfterFailures || 0,
    };
    try {
      if (editing.id) {
        const updated = await api.update(editing.id, payload);
        if (!updated) {
          message.error('保存失败: 任务不存在或已被删除');
          await refresh();
          return;
        }
        message.success('定时任务已更新');
      } else {
        const created = await api.create(payload);
        if (!created) {
          message.error('保存失败: 任务创建未返回结果');
          await refresh();
          return;
        }
        message.success('定时任务已创建');
      }
      setEditing(null);
      await refresh();
    } catch (err: any) {
      message.error(`保存失败: ${errorText(err)}`);
      await refresh();
    }
  };

  const handleToggle = async (id: string, enabled: boolean) => {
    try {
      const updated = await api.toggle(id, enabled);
      if (!updated) {
        message.error('切换失败: 任务不存在或已被删除');
        await refresh();
        return;
      }
      await refresh();
    } catch (err: any) {
      message.error(`切换失败: ${errorText(err)}`);
      await refresh();
    }
  };

  const handleRunNow = async (id: string) => {
    const res = await api.runNow(id);
    if (res?.success) message.success('已触发运行，可在运行日志里查看');
    else message.warning(res?.message || '触发失败');
    refresh();
  };

  const handleDelete = async (id: string) => {
    try {
      const res = await api.remove(id);
      if (!res?.success) {
        message.error(`删除失败: ${res?.error || '任务不存在或已被删除'}`);
        await refresh();
        return;
      }
      message.success('已删除（连运行日志一起清掉了）');
      await refresh();
    } catch (err: any) {
      message.error(`删除失败: ${errorText(err)}`);
      await refresh();
    }
  };

  // ==================== 运行日志 ====================

  const loadLogs = async (taskId: string) => {
    if (!api?.logs) return;
    setLogLoading(true);
    try {
      const res = await api.logs(taskId);
      setRuns(Array.isArray(res?.runs) ? res.runs : []);
      setLogDir(res?.dir || '');
    } catch { /* ignore */ } finally {
      setLogLoading(false);
    }
  };

  const openLogs = async (t: ScheduleTask) => {
    setLogsFor(t);
    setViewRun(null);
    setRuns([]);
    await loadLogs(t.id);
  };

  const openRunFile = async (fileName: string) => {
    if (!api?.readLog) return;
    const res = await api.readLog(`${logDir}/${fileName}`);
    setViewRun({ name: fileName, content: res?.content || '', error: res?.ok ? undefined : (res?.error || '读取失败') });
  };

  const handleClearLogs = async () => {
    if (!logsFor || !api?.clearLogs) return;
    const res = await api.clearLogs(logsFor.id);
    if (res?.ok) { message.success(`已清空 ${res.removed} 份日志`); setViewRun(null); await loadLogs(logsFor.id); }
    else message.warning(res?.error || '清空失败');
  };

  const setField = (key: string, value: any) => setEditing(prev => ({ ...prev, [key]: value }));

  return (
    <Modal
      title={<span style={{ color: 'var(--text-1)' }}>⏰ 定时任务</span>}
      open={open}
      onCancel={onClose}
      footer={null}
      width={760}
      styles={{ body: { maxHeight: '70vh', overflowY: 'auto' } }}
    >
      {!editing ? (
        <div>
          <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => setEditing({ type: 'daily', time: '09:00', weekday: 1, minutes: 30, enabled: true, retryTimes: 0, retryIntervalSeconds: 30, disableAfterFailures: 0 })} className="mb-3">
            新建定时任务
          </Button>
          {tasks.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={<span style={{ color: 'var(--text-4)', fontSize: 12 }}>暂无定时任务。先在画布保存流程（.rpa.json），再新建定时任务指向该文件。</span>} />
          ) : (
            <div className="flex flex-col gap-2">
              {tasks.map(t => (
                <div key={t.id} className="flex items-center gap-3 p-2" style={{ background: 'var(--bg-elevated)', border: '1px solid var(--border-strong)', borderRadius: 4 }}>
                  <Switch size="small" checked={t.enabled} onChange={(v) => handleToggle(t.id, v)} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm" style={{ color: 'var(--text-1)' }}>{t.name}</span>
                      <span className="text-xs px-1.5 rounded" style={{ background: '#1677ff22', color: '#1677ff' }}>{describeTask(t)}</span>
                      {(t.retryTimes || 0) > 0 && (
                        <span className="text-xs px-1.5 rounded" style={{ background: '#faad1422', color: '#faad14' }}>失败重试 {t.retryTimes} 次</span>
                      )}
                      {(t.consecutiveFailures || 0) >= 2 && (
                        <span className="text-xs px-1.5 rounded" style={{ background: '#ff4d4f22', color: '#ff4d4f' }}>
                          连续失败 {t.consecutiveFailures} 次{(t.disableAfterFailures || 0) > 0 ? ` / 阈值 ${t.disableAfterFailures}` : ''}
                        </span>
                      )}
                    </div>
                    <div className="text-xs truncate" style={{ color: 'var(--text-4)' }} title={t.workflowPath}>
                      📄 {t.workflowPath.split(/[\\/]/).pop()}
                      {t.lastRun && (() => {
                        const outcome = runOutcomeOf(t.lastRun);
                        return (
                          <span style={{ color: runOutcomeColor(outcome) }} title={t.lastRun.message}>
                            {'  '}· 上次: {fmtTime(t.lastRun.at)} {outcome === 'success' ? '✓' : `${runOutcomeIcon(outcome)} ${t.lastRun.message}`}
                            {(t.lastRun.totalAttempts || 1) > 1 ? `（第 ${t.lastRun.attempt}/${t.lastRun.totalAttempts} 次尝试）` : ''}
                          </span>
                        );
                      })()}
                    </div>
                  </div>
                  <Tooltip title="运行日志"><Button type="text" size="small" icon={<FileTextOutlined />} style={{ color: '#faad14' }} onClick={() => openLogs(t)} /></Tooltip>
                  <Tooltip title="立即运行"><Button type="text" size="small" icon={<CaretRightOutlined />} style={{ color: '#52c41a' }} onClick={() => handleRunNow(t.id)} /></Tooltip>
                  <Tooltip title="编辑"><Button type="text" size="small" icon={<EditOutlined />} style={{ color: '#1677ff' }} onClick={() => setEditing({ ...t })} /></Tooltip>
                  <Tooltip title="删除"><Button type="text" size="small" icon={<DeleteOutlined />} style={{ color: '#ff4d4f' }} onClick={() => handleDelete(t.id)} /></Tooltip>
                </div>
              ))}
            </div>
          )}

          <Modal
            title={<span style={{ color: 'var(--text-1)' }}>运行日志 · {logsFor?.name}</span>}
            open={!!logsFor}
            onCancel={() => setLogsFor(null)}
            footer={null}
            width={820}
            styles={{ body: { maxHeight: '72vh', overflowY: 'auto' } }}
          >
            <div className="flex items-center gap-2 mb-2">
              <span className="text-xs truncate" style={{ color: 'var(--text-4)' }} title={logDir}>日志目录: {logDir}</span>
              <div className="flex-1" />
              <Button size="small" loading={logLoading} onClick={() => logsFor && loadLogs(logsFor.id)}>刷新</Button>
              <Button size="small" onClick={() => logsFor && api.revealLogs(logsFor.id)}>打开文件夹</Button>
              <Popconfirm title="清空这个任务的全部运行日志？" onConfirm={handleClearLogs} okText="清空" cancelText="取消">
                <Button size="small" danger disabled={!runs.length}>清空</Button>
              </Popconfirm>
            </div>
            {runs.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={<span style={{ color: 'var(--text-4)', fontSize: 12 }}>还没有运行记录。跑一次（定时触发或点「立即运行」）就会在这里留档。</span>} />
            ) : (
              <div className="flex flex-col gap-1">
                {runs.map(r => {
                  const outcome = runOutcomeOf(r);
                  return (
                  <div
                    key={r.file}
                    className="flex items-center gap-2 px-2 py-1 cursor-pointer"
                    style={{ background: viewRun?.name === r.file ? 'var(--accent-soft)' : 'var(--bg-elevated)', border: '1px solid var(--border-strong)', borderRadius: 4 }}
                    onClick={() => openRunFile(r.file)}
                    title={r.file}
                  >
                    <span style={{ color: runOutcomeColor(outcome) }}>
                      {runOutcomeIcon(outcome)}
                    </span>
                    <span className="text-xs" style={{ color: 'var(--text-1)' }}>{fmtTime(r.startedAt)}</span>
                    {r.totalAttempts > 1 && (
                      <span className="text-xs" style={{ color: '#1677ff' }}>第 {r.attempt}/{r.totalAttempts} 次</span>
                    )}
                    <span className="text-xs flex-1 truncate" style={{ color: 'var(--text-3)' }}>
                      {r.message || (r.endedAt ? '' : '运行中…')}
                    </span>
                    <span className="text-xs" style={{ color: 'var(--text-4)' }}>{runSeconds(r)}</span>
                  </div>
                  );
                })}
              </div>
            )}
            {viewRun && (
              <div className="mt-3">
                <div className="text-xs mb-1" style={{ color: 'var(--text-3)' }}>{viewRun.name}</div>
                <pre style={{ background: 'var(--bg-panel)', color: 'var(--text-1)', border: '1px solid var(--border-strong)', borderRadius: 4, padding: 8, maxHeight: '40vh', overflow: 'auto', fontSize: 11, whiteSpace: 'pre-wrap', margin: 0 }}>
                  {viewRun.error ? `读取失败: ${viewRun.error}` : (viewRun.content || '（空）')}
                </pre>
              </div>
            )}
          </Modal>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <div>
            <div className="text-xs mb-1" style={{ color: 'var(--text-3)' }}>任务名称</div>
            <Input size="small" value={editing.name || ''} onChange={e => setField('name', e.target.value)}
              style={{ background: 'var(--bg-hover)', borderColor: 'var(--text-4)', color: 'var(--text-1)' }} />
          </div>

          <div>
            <div className="text-xs mb-1" style={{ color: 'var(--text-3)' }}>流程文件（.rpa.json）</div>
            <div className="flex gap-2">
              <Input size="small" readOnly value={editing.workflowPath || ''} placeholder="点击右侧按钮选择流程文件"
                style={{ flex: 1, background: 'var(--bg-hover)', borderColor: 'var(--text-4)', color: 'var(--text-3)', fontSize: 11 }} />
              <Button size="small" icon={<FolderOpenOutlined />} onClick={handlePickFile}>选择文件</Button>
            </div>
          </div>

          <div>
            <div className="text-xs mb-1" style={{ color: 'var(--text-3)' }}>触发方式</div>
            <Select size="small" style={{ width: '100%' }} value={editing.type || 'daily'}
              onChange={v => setField('type', v)}
              options={Object.entries(typeLabels).map(([value, label]) => ({ value, label }))} />
          </div>

          {(editing.type === 'daily' || editing.type === 'weekly') && (
            <div className="flex gap-2">
              {editing.type === 'weekly' && (
                <div className="flex-1">
                  <div className="text-xs mb-1" style={{ color: 'var(--text-3)' }}>星期</div>
                  <Select size="small" style={{ width: '100%' }} value={editing.weekday ?? 1} onChange={v => setField('weekday', v)} options={weekOptions} />
                </div>
              )}
              <div className="flex-1">
                <div className="text-xs mb-1" style={{ color: 'var(--text-3)' }}>触发时间</div>
                <TimePicker size="small" style={{ width: '100%' }} format="HH:mm"
                  value={editing.time ? dayjs(editing.time, 'HH:mm') : dayjs('09:00', 'HH:mm')}
                  onChange={(t: Dayjs | null) => setField('time', t ? t.format('HH:mm') : undefined)} />
              </div>
            </div>
          )}

          {editing.type === 'interval' && (
            <div>
              <div className="text-xs mb-1" style={{ color: 'var(--text-3)' }}>间隔（分钟，应用保持运行时生效）</div>
              <InputNumber size="small" min={1} max={10080} style={{ width: '100%' }} value={editing.minutes ?? 30} onChange={v => setField('minutes', v)} />
            </div>
          )}

          {editing.type === 'once' && (
            <div>
              <div className="text-xs mb-1" style={{ color: 'var(--text-3)' }}>触发时间</div>
              <DatePicker size="small" showTime={{ format: 'HH:mm' }} format="YYYY-MM-DD HH:mm" style={{ width: '100%' }}
                value={editing.fireAt ? dayjs(editing.fireAt) : undefined}
                onChange={(d: Dayjs | null) => setField('fireAt', d ? d.toISOString() : undefined)} />
            </div>
          )}

          {editing.type === 'cron' && (
            <div>
              <div className="text-xs mb-1" style={{ color: 'var(--text-3)' }}>Cron 表达式（分 时 日 月 周，如 0 9 * * 1-5）</div>
              <Input size="small" value={editing.cron || ''} onChange={e => setField('cron', e.target.value)} placeholder="0 9 * * 1-5"
                style={{ background: 'var(--bg-hover)', borderColor: 'var(--text-4)', color: 'var(--text-1)', fontFamily: 'monospace' }} />
            </div>
          )}

          <div style={{ borderTop: '1px solid var(--border-strong)', paddingTop: 10 }} className="flex flex-col gap-3">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs" style={{ color: 'var(--text-3)' }}>失败后自动重试</span>
              <Switch size="small" checked={(editing.retryTimes || 0) > 0}
                onChange={v => setField('retryTimes', v ? (editing.retryTimes || 1) : 0)} />
              {(editing.retryTimes || 0) > 0 && (
                <>
                  <InputNumber size="small" min={1} max={10} value={editing.retryTimes || 1}
                    onChange={v => setField('retryTimes', Number(v) || 1)} addonAfter="次" style={{ width: 110 }} />
                  <span className="text-xs" style={{ color: 'var(--text-3)' }}>间隔</span>
                  <InputNumber size="small" min={1} max={3600} value={editing.retryIntervalSeconds ?? 30}
                    onChange={v => setField('retryIntervalSeconds', Number(v) || 30)} addonAfter="秒" style={{ width: 120 }} />
                </>
              )}
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs" style={{ color: 'var(--text-3)' }}>连续失败后自动停用</span>
              <Switch size="small" checked={(editing.disableAfterFailures || 0) > 0}
                onChange={v => setField('disableAfterFailures', v ? (editing.disableAfterFailures || 3) : 0)} />
              {(editing.disableAfterFailures || 0) > 0 && (
                <>
                  <span className="text-xs" style={{ color: 'var(--text-3)' }}>阈值</span>
                  <InputNumber size="small" min={1} max={999} value={editing.disableAfterFailures || 3}
                    onChange={v => setField('disableAfterFailures', Number(v) || 3)} addonAfter="次" style={{ width: 110 }} />
                </>
              )}
            </div>
            <div className="text-xs" style={{ color: 'var(--text-4)' }}>
              每次运行（含每次重试）都会归档到该任务的运行日志目录，运行器窗口关掉也能查。
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-xs" style={{ color: 'var(--text-3)' }}>启用</span>
            <Switch size="small" checked={editing.enabled ?? true} onChange={v => setField('enabled', v)} />
          </div>

          <div className="flex gap-2 justify-end">
            <Button size="small" onClick={() => setEditing(null)}>取消</Button>
            <Button size="small" type="primary" onClick={handleSave}>保存</Button>
          </div>
        </div>
      )}
    </Modal>
  );
};

export default SchedulerModal;
