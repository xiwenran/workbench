import type { BootstrapState } from '../shared/contracts.js';
import type { BusinessWorkspaceKey } from '@core/business-workspaces.js';

/** 业务页只收到自己的固定目录；主会话目录不会进入业务会话。 */
export function businessWorkspaceContext(bootstrap: BootstrapState | null, key: BusinessWorkspaceKey) {
  const project = bootstrap?.businessWorkspaces?.[key];
  return {
    projectId: project?.id ?? '',
    bootstrap: bootstrap ? {
      ...bootstrap,
      projects: project ? [project] : [],
      settings: { ...bootstrap.settings, projectRoot: project?.path ?? '' }
    } : null,
    workspaceDirectories: []
  };
}

export const keepBusinessWorkspace = (_id: string) => {};
