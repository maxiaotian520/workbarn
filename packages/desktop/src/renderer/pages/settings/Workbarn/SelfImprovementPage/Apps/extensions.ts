import type React from 'react';

export type ApplicationExtension = { id: string; name: string; Component: React.ComponentType };

/** Reviewed, compiled modules can be added here by the existing self-improvement build workflow. */
export const extensionApps: ApplicationExtension[] = [];
