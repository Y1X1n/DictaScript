/**
 * CLI `--交互` 的终端内对话框逻辑（输入 / 确认 / 选择 / 表单 / 文件路径）。
 *
 * 纯逻辑、不依赖 React 或 Tauri：通过注入的 TerminalIo 读取一行输入、输出提示文字，
 * Node 测试壳可直接用假输入序列验证。实际 I/O 由 Rust `cli_prompt` / `cli_print` 完成。
 */

export interface TerminalPromptOptions {
  secret?: boolean;
}

export interface TerminalIo {
  /** 写出提示并等待用户输入一行（去掉行尾换行）；输入结束/失败时抛错 */
  prompt: (text: string, opts?: TerminalPromptOptions) => Promise<string>;
  /** 输出一行说明文字（不等待输入） */
  print: (text: string) => void;
}

export interface TerminalFormField {
  label: string;
  type: 'text' | 'password' | 'number' | 'textarea' | 'select' | 'checkbox';
  defaultValue: string;
  options: string[];
  required: boolean;
}

const TRUTHY = /^(是|true|1|y|yes|✓)$/i;
const FALSY = /^(否|false|0|n|no)$/i;

async function ask(io: TerminalIo, text: string, opts?: TerminalPromptOptions): Promise<string | null> {
  try {
    return await io.prompt(text, opts);
  } catch {
    return null;
  }
}

function withHeader(parts: Array<string | undefined | null>, tail: string): string {
  const head = parts.map((p) => String(p ?? '').trim()).filter(Boolean);
  return `${head.length ? head.join('\n') + '\n' : ''}${tail}`;
}

export async function terminalConfirm(
  io: TerminalIo,
  opts: { title?: string; message?: string },
): Promise<{ confirmed: boolean; canceled: boolean }> {
  const title = opts.title && opts.title.trim() ? opts.title.trim() : '请确认';
  const head = [title, opts.message || ''].filter((s) => s.trim()).join('\n');
  for (;;) {
    const raw = await ask(io, `${head}\n确认执行？[y/N]: `);
    if (raw === null) return { confirmed: false, canceled: true };
    const t = raw.trim().toLowerCase();
    if (t === '' || t === 'n' || FALSY.test(t)) return { confirmed: false, canceled: false };
    if (t === 'y' || TRUTHY.test(t)) return { confirmed: true, canceled: false };
    io.print('请输入 y 或 n');
  }
}

export async function terminalMessage(
  io: TerminalIo,
  opts: { title?: string; message?: string },
): Promise<void> {
  const title = opts.title && opts.title.trim() ? opts.title.trim() : '提示';
  const body = String(opts.message ?? '');
  io.print(body ? `[${title}] ${body}` : `[${title}]`);
  // GUI 的消息对话框是模态框，必须点「确定」才继续；终端里等价于按回车确认
  await ask(io, '按回车继续... ');
}

export async function terminalInput(
  io: TerminalIo,
  opts: {
    title: string;
    message?: string;
    inputType?: 'text' | 'password' | 'textarea';
    defaultValue?: string;
    required?: boolean;
  },
): Promise<{ ok: boolean; value: string; canceled: boolean }> {
  const label = opts.title && opts.title.trim() ? opts.title.trim() : '请输入';
  const secret = opts.inputType === 'password';
  const def = opts.defaultValue ? String(opts.defaultValue) : '';
  // 密码字段的默认值绝不拼进提示文字（会进入终端日志/stderr）
  const defHint = def && !secret ? ` [${def}]` : '';
  const text = withHeader([opts.message], `${label}${defHint}: `);
  for (;;) {
    const raw = await ask(io, text, { secret });
    if (raw === null) return { ok: false, value: '', canceled: true };
    let value = raw;
    if (value === '' && def) value = def;
    if (opts.required && value.trim() === '') {
      io.print('该项为必填，不能为空');
      continue;
    }
    return { ok: true, value, canceled: false };
  }
}

export async function terminalSelect(
  io: TerminalIo,
  opts: { title: string; message?: string; options: string[]; multiple?: boolean },
): Promise<{ ok: boolean; value: any; canceled: boolean }> {
  const options = opts.options || [];
  const empty = opts.multiple ? [] : '';
  const title = opts.title && opts.title.trim() ? opts.title.trim() : '请选择';
  const lines = [title];
  if (opts.message && String(opts.message).trim()) lines.push(String(opts.message).trim());
  options.forEach((o, i) => lines.push(`  ${i + 1}) ${o}`));
  const hint = opts.multiple
    ? '请输入序号（可多个，用逗号分隔；留空取消）: '
    : '请输入序号（留空取消）: ';
  const text = `${lines.join('\n')}\n${hint}`;
  for (;;) {
    const raw = await ask(io, text);
    if (raw === null || raw.trim() === '') return { ok: false, value: empty, canceled: true };
    if (opts.multiple) {
      const parts = raw.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
      const picked: string[] = [];
      let bad = false;
      for (const part of parts) {
        const n = Number(part);
        if (!Number.isInteger(n) || n < 1 || n > options.length) {
          bad = true;
          break;
        }
        const value = options[n - 1];
        if (!picked.includes(value)) picked.push(value);
      }
      if (bad || picked.length === 0) {
        io.print(`请输入 1-${options.length} 之间的序号`);
        continue;
      }
      return { ok: true, value: picked, canceled: false };
    }
    const n = Number(raw.trim());
    if (!Number.isInteger(n) || n < 1 || n > options.length) {
      io.print(`请输入 1-${options.length} 之间的序号`);
      continue;
    }
    return { ok: true, value: options[n - 1], canceled: false };
  }
}

export async function terminalForm(
  io: TerminalIo,
  opts: { title: string; fields: TerminalFormField[] },
): Promise<{ ok: boolean; values: Record<string, any> | null; canceled: boolean }> {
  const values: Record<string, any> = {};
  for (const field of opts.fields) {
    const req = field.required ? ' *' : '';
    for (;;) {
      if (field.type === 'select') {
        const def = field.defaultValue || field.options[0] || '';
        const lines = [`${field.label}${def ? ` [${def}]` : ''}${req}`];
        field.options.forEach((o, i) => lines.push(`  ${i + 1}) ${o}`));
        const raw = await ask(io, `${lines.join('\n')}\n请选择序号: `);
        if (raw === null) return { ok: false, values: null, canceled: true };
        const trimmed = raw.trim();
        if (trimmed === '') {
          if (!def) return { ok: false, values: null, canceled: true };
          values[field.label] = def;
          break;
        }
        const n = Number(trimmed);
        if (!Number.isInteger(n) || n < 1 || n > field.options.length) {
          io.print(`请输入 1-${field.options.length} 之间的序号`);
          continue;
        }
        values[field.label] = field.options[n - 1];
        break;
      }
      if (field.type === 'checkbox') {
        const defOn = TRUTHY.test(field.defaultValue);
        const hint = defOn ? 'Y/n' : 'y/N';
        const raw = await ask(io, `${field.label}${req} [${hint}]: `);
        if (raw === null) return { ok: false, values: null, canceled: true };
        const t = raw.trim().toLowerCase();
        if (t === '') values[field.label] = defOn;
        else if (TRUTHY.test(t)) values[field.label] = true;
        else if (FALSY.test(t)) values[field.label] = false;
        else {
          io.print('请输入 y 或 n');
          continue;
        }
        if (field.required && values[field.label] !== true) {
          io.print('该项为必填项，请输入 y');
          continue;
        }
        break;
      }
      const def = field.defaultValue || '';
      const defHint = def && field.type !== 'password' ? ` [${def}]` : '';
      const raw = await ask(
        io,
        `${field.label}${defHint}${req}: `,
        { secret: field.type === 'password' },
      );
      if (raw === null) return { ok: false, values: null, canceled: true };
      let value = raw;
      if (value === '' && def) value = def;
      if (field.required && value.trim() === '') {
        io.print('该项为必填，不能为空');
        continue;
      }
      if (field.type === 'number') {
        if (value.trim() === '') {
          values[field.label] = null;
        } else {
          const n = Number(value);
          if (!Number.isFinite(n)) {
            io.print('请输入数字');
            continue;
          }
          values[field.label] = n;
        }
      } else {
        values[field.label] = value;
      }
      break;
    }
  }
  return { ok: true, values, canceled: false };
}

export async function terminalPath(
  io: TerminalIo,
  opts: { mode?: string; title?: string; defaultPath?: string },
): Promise<{ canceled: boolean; path: string; paths: string[] }> {
  const mode = opts.mode || 'openFile';
  const label = opts.title && opts.title.trim()
    ? opts.title.trim()
    : mode === 'saveFile'
      ? '保存到'
      : mode === 'openFolder'
        ? '选择目录'
        : '选择文件';
  const def = opts.defaultPath ? String(opts.defaultPath) : '';
  const raw = await ask(io, `${label}${def ? ` [${def}]` : ''}\n请输入路径（留空取消）: `);
  if (raw === null) return { canceled: true, path: '', paths: [] };
  let value = raw.trim();
  if (!value && def) value = def;
  if (!value) return { canceled: true, path: '', paths: [] };
  if (mode === 'openFiles') {
    const paths = value.split(/[;\n]/).map((s) => s.trim()).filter(Boolean);
    return { canceled: paths.length === 0, path: paths[0] || '', paths };
  }
  return { canceled: false, path: value, paths: [value] };
}
