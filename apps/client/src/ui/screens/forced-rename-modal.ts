/**
 * S2 违规强制免费改名卡片（对齐 S2.jpg）。
 *
 * - 不可关闭：没有关闭按钮，点外部遮罩不做任何事；
 * - 支持 `target === 'city'`（城市名要改一下）与 `target === 'nickname'`（昵称要改一下）；
 * - 沿用 A2 羊皮纸输入卡片、骰子随机起名、12 字素计数与红框拒审提示。
 */

import { createNameInputModal, type NameInputModalHandle } from './name-input-card';
import type { CustomTextInputRequest, UiLayoutMetrics } from './types';

export interface ForcedRenameModalOptions {
  readonly metrics: UiLayoutMetrics;
  readonly target: 'city' | 'nickname';
  readonly initialText?: string;
  readonly initialErrorText?: string | null;
  readonly onRequestTextInput?: (request: CustomTextInputRequest) => void;
  readonly onDismissTextInput?: () => void;
  readonly onSubmit: (
    normalizedName: string,
  ) => Promise<{ readonly ok: boolean; readonly errorText?: string }>;
}

/** 创建 S2 强制免费改名浮层。 */
export function createForcedRenameModal(options: ForcedRenameModalOptions): NameInputModalHandle {
  const isCity = options.target === 'city';
  const handle = createNameInputModal({
    metrics: options.metrics,
    labelPrefix: 'forced-rename',
    title: isCity ? '城市名要改一下' : '昵称要改一下',
    subtitle: '原来的名字没通过检查，换一个吧',
    placeholder: '输入新名字',
    initialText: options.initialText ?? '',
    submitLabel: '免费改名',
    showDice: true,
    dismissible: false,
    initialErrorText: options.initialErrorText ?? null,
    onRequestTextInput: options.onRequestTextInput,
    onDismissTextInput: options.onDismissTextInput,
    onSubmit: options.onSubmit,
  });
  handle.view.label = `forced-rename-modal-${options.target}`;
  return handle;
}
