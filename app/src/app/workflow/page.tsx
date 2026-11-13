import { redirect } from 'next/navigation';

/**
 * 画布编辑器已从业务界面下线。
 *
 * 保留：`workflows` 表里的图数据、manifest 导出与旧工作流接口；
 * 已有画布实例与运行记录仍在治理内核里可查。
 * 直接访问原路径不再进入编辑器，统一转到治理内核实例页，避免留下可编辑的空壳。
 */
export default function WorkflowPage(): never {
  redirect('/kernel');
}
