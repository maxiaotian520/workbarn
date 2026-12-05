/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Workbarn 基础组件库统一导出 / Workbarn base components unified exports
 *
 * 提供所有基础组件和类型的统一导出入口
 * Provides unified export entry for all base components and types
 */

// ==================== 组件导出 / Component Exports ====================

export { default as WorkbarnModal } from './WorkbarnModal';
export { default as WorkbarnCollapse } from './WorkbarnCollapse';
export { default as WorkbarnSelect } from './WorkbarnSelect';
export { default as WorkbarnScrollArea } from './WorkbarnScrollArea';
export { default as WorkbarnSteps } from './WorkbarnSteps';
export { default as WorkbarnSearchInput } from './WorkbarnSearchInput';
export { default as WorkbarnInlineSearchInput } from './WorkbarnInlineSearchInput';

// ==================== 类型导出 / Type Exports ====================

// WorkbarnModal 类型 / WorkbarnModal types
export type {
  ModalSize,
  ModalHeaderConfig,
  ModalFooterConfig,
  ModalContentStyleConfig,
  WorkbarnModalProps,
} from './WorkbarnModal';
export { MODAL_SIZES } from './WorkbarnModal';

// WorkbarnCollapse 类型 / WorkbarnCollapse types
export type { WorkbarnCollapseProps, WorkbarnCollapseItemProps } from './WorkbarnCollapse';

// WorkbarnSelect 类型 / WorkbarnSelect types
export type { WorkbarnSelectProps } from './WorkbarnSelect';

// WorkbarnSteps 类型 / WorkbarnSteps types
export type { WorkbarnStepsProps } from './WorkbarnSteps';

// WorkbarnSearchInput 类型 / WorkbarnSearchInput types
export type { WorkbarnSearchInputProps } from './WorkbarnSearchInput';

// WorkbarnInlineSearchInput 类型 / WorkbarnInlineSearchInput types
export type { WorkbarnInlineSearchInputProps } from './WorkbarnInlineSearchInput';
