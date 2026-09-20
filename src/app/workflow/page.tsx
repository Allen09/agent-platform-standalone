'use client';

import { WorkflowCanvas } from './workflow-canvas';
import { WorkflowProvider } from './workflow-store';

export default function WorkflowPage() {
  return (
    <WorkflowProvider>
      <div className="h-full">
        <WorkflowCanvas />
      </div>
    </WorkflowProvider>
  );
}
